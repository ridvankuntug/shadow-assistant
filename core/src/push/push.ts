/**
 * Push notifications to the phone while its app is in the background or closed (T60, docs/02 "Push
 * notifications"). Two things are sent: every new inbox item, to every registered phone, and an answer
 * that was finished after the user had left the app, to the device that asked.
 *
 * No duplicates: the phone knows each thing by `item` and `raise`, whether it comes as a push or through
 * the app's page, and takes it once. Only the phone decides that: the Core cannot tell a dead socket.
 *
 * T97.2: an item resolved or deleted leaves the phones again (`clear()`): a silent message names it, and the
 * phone removes its notification and does not show a push of it that arrives later. Collected for a moment, so
 * clearing the inbox is a few messages; tried again when Google could not be reached, as a notification that
 * stays is wrong for longer than one that is missing. Kept in memory only: what a Core restart loses, the
 * app's page puts right when it next gets the inbox (`catchUp` in ui controller.ts).
 */
import type { Logger, NotificationCenterOptions } from "../session.js";
import type { SendResult, FcmMessage } from "./fcm.js";
import { parseRegistration, type PushRegistrations, type Registration } from "./registrations.js";
import { type ClearedItem, MAX_CLEAR_ITEMS, sealClear, sealPush } from "./seal.js";
import type { FirebaseClientValues } from "./settings.js";

/** FCM keeps a message this long for a phone that is off; the phone refuses older ones (PushMessage.kt). */
export const PUSH_TTL_MS = 12 * 60 * 60_000;
/** Messages on their way at once; a flood beyond it is dropped (the inbox has them all). */
const MAX_IN_FLIGHT = 40;
/** Answers remembered as sent, so the inbox item of a lost connection does not send one again. */
const MAX_SENT_ANSWERS = 200;
/** Shutdown waits this long for messages on their way. */
const CLOSE_WAIT_MS = 2_000;
/** Items to clear are collected this long. */
export const CLEAR_DELAY_MS = 2_000;
/** After a clearing message that could not be sent; given up when older than PUSH_TTL_MS. */
export const CLEAR_RETRY_MS = 30 * 60_000;
/** Most items waiting to be cleared per device; the oldest go first. */
const MAX_CLEARS = 1_000;

export const ANSWER_PUSH_TITLE = "Yanıt hazır";

export interface PushNotice {
  /** What a tap opens: an inbox item's id, or `turn:<turn id>`. */
  item: string;
  /** Which raise of `item` this is (`NotificationItem.raised`; 1 for something sent once). A higher one alerts again. */
  raise: number;
  title: string;
  body: string;
  urgent: boolean;
}

export interface PushOptions {
  registrations: PushRegistrations;
  client: { send(deviceToken: string, msg: FcmMessage, noRetry: AbortSignal, signal: AbortSignal): Promise<SendResult> };
  /** What the phone needs to receive (`GET /device/push`). */
  firebase: FirebaseClientValues;
  logger: Logger;
  now?: () => number;
  /** Timer of the clearing messages (tests: fired by hand). Returns a cancel function. Default: setTimeout, unref'd. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const unrefTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** `NotificationCenter.onRaised`: an item goes out when it is new or raised again to be noticed, not for a changed text. */
export function inboxItemPush(push: Pick<PushNotifier, "notify" | "answerItem">): NonNullable<NotificationCenterOptions["onRaised"]> {
  return (item, how) => {
    if (!how.created && !how.renotify) return;
    const { title, body } = how.shown;
    if (item.turnId !== undefined) push.answerItem(item.turnId, title, body);
    else push.notify({ item: item.id, raise: item.raised, title, body, urgent: item.urgency === "urgent" });
  };
}

/** `NotificationCenter.onRemoved`: under both names it may have been shown with. */
export function inboxItemClear(push: Pick<PushNotifier, "clear">): NonNullable<NotificationCenterOptions["onRemoved"]> {
  return (item) =>
    push.clear([{ item: item.id, raise: item.raised }, ...(item.turnId !== undefined ? [{ item: `turn:${item.turnId}`, raise: 1 }] : [])]);
}

export class PushNotifier {
  private readonly inFlight = new Set<Promise<unknown>>();
  /** `<device> <turn id>` of answers sent or on their way. */
  private readonly answers = new Set<string>();
  /** Per device: item → what to clear, and since when (`clear()`). */
  private readonly clears = new Map<string, Map<string, ClearedItem & { at: number }>>();
  /** Runs of `sendClears()` not finished yet. */
  private readonly clearRuns = new Set<Promise<void>>();
  private clearTimer: { cancel: () => void; due: number } | undefined;
  private readonly closing = new AbortController();
  private readonly cut = new AbortController();

  constructor(private readonly o: PushOptions) {}

  /** Sends `notice` to `devices` (default: every registered phone). Returns at once; never throws. */
  notify(notice: PushNotice, devices: readonly string[] = this.o.registrations.names()): void {
    for (const d of devices) void this.show(d, notice);
  }

  /** The inbox item that says a turn's answer is ready, to every phone that did not get that answer itself (`answer()`). */
  answerItem(turnId: string, title: string, body: string): void {
    for (const d of this.o.registrations.names()) this.answerOnce(d, turnId, title, body);
  }

  /** An answer the user is not there to see. Once per turn. */
  answer(device: string, turnId: string, text: string): void {
    this.answerOnce(device, turnId, ANSWER_PUSH_TITLE, text.trim());
  }

  /** Takes the notifications of these items off every phone, soon. Returns at once; never throws. */
  clear(items: readonly ClearedItem[]): void {
    const at = this.now();
    for (const d of this.o.registrations.names()) this.queueClears(d, items.map((i) => ({ ...i, at })), CLEAR_DELAY_MS);
  }

  private queueClears(device: string, items: ReadonlyArray<ClearedItem & { at: number }>, delayMs: number): void {
    if (this.closing.signal.aborted || items.length === 0) return;
    const queue = this.clears.get(device) ?? new Map<string, ClearedItem & { at: number }>();
    this.clears.set(device, queue);
    for (const i of items) if ((queue.get(i.item)?.raise ?? 0) < i.raise) queue.set(i.item, i);
    for (const oldest of queue.keys()) {
      if (queue.size <= MAX_CLEARS) break;
      queue.delete(oldest);
    }
    const due = this.now() + delayMs;
    if (this.clearTimer && this.clearTimer.due <= due) return;
    this.clearTimer?.cancel();
    this.clearTimer = { due, cancel: (this.o.setTimer ?? unrefTimer)(() => this.startClears(), delayMs) };
  }

  /** Sends what waits to be cleared. */
  private startClears(): void {
    this.clearTimer?.cancel();
    this.clearTimer = undefined;
    const run = this.sendClears();
    this.clearRuns.add(run);
    void run.finally(() => this.clearRuns.delete(run));
  }

  /** Never rejects. One message at a time per device, so many of them do not crowd out new notifications. */
  private async sendClears(): Promise<void> {
    const queued = [...this.clears];
    this.clears.clear();
    await Promise.all(
      queued.map(async ([device, queue]) => {
        const items = [...queue.values()].filter((i) => i.at > this.now() - PUSH_TTL_MS);
        for (let n = 0; n < items.length; n += MAX_CLEAR_ITEMS) {
          const part = items.slice(n, n + MAX_CLEAR_ITEMS);
          const message = (r: Registration, key: Buffer): FcmMessage => ({ data: sealClear(key, r.keyId, part), ttlMs: PUSH_TTL_MS, priority: "NORMAL" });
          if (await this.toDevice(device, message, ` (${part.length} to clear)`)) continue;
          if (this.o.registrations.get(device)) this.queueClears(device, items.slice(n), CLEAR_RETRY_MS);
          return;
        }
      }),
    );
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** The page knows both by the turn's id too (`notifyId` in ui controller.ts). */
  private answerOnce(device: string, turnId: string, title: string, body: string): void {
    const key = `${device} ${turnId}`;
    if (this.answers.has(key) || !this.o.registrations.get(device)) return;
    this.answers.add(key);
    if (this.answers.size > MAX_SENT_ANSWERS) this.answers.delete(this.answers.values().next().value as string);
    void this.show(device, { item: `turn:${turnId}`, raise: 1, title, body, urgent: false }).then((sent) => {
      if (!sent) this.answers.delete(key);
    });
  }

  /** `GET /device/push`: the client values, and which key the Core has for this device (never the key). */
  status(device: string): { firebase: FirebaseClientValues; keyId: string | null } {
    return { firebase: this.o.firebase, keyId: this.o.registrations.get(device)?.keyId ?? null };
  }

  /** `POST /device/push`; false = unusable body. Rejects when it could not be stored. */
  async register(device: string, body: unknown): Promise<boolean> {
    const r = parseRegistration(body);
    if (!r) return false;
    await this.o.registrations.set(device, r);
    return true;
  }

  /** Shutdown: what waits to be cleared goes now; no more retries; messages on their way get CLOSE_WAIT_MS. */
  async close(): Promise<void> {
    this.startClears();
    this.closing.abort();
    if (this.inFlight.size > 0 || this.clearRuns.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.clearRuns, ...this.inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    this.cut.abort();
  }

  private show(device: string, notice: PushNotice): Promise<boolean> {
    const message = (r: Registration, key: Buffer): FcmMessage => ({
      data: sealPush(key, r.keyId, { sentAt: this.now(), ...notice }),
      ttlMs: PUSH_TTL_MS,
    });
    return this.toDevice(device, message, notice.urgent ? " (urgent)" : "");
  }

  /** Whether FCM took it. `note`: for the log. Never rejects. */
  private async toDevice(device: string, message: (r: Registration, key: Buffer) => FcmMessage, note: string): Promise<boolean> {
    const r = this.o.registrations.get(device);
    if (!r) return false;
    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      this.o.logger.warn("[shadow-core] push: too many messages on their way; one dropped");
      return false;
    }
    const run = (async () => {
      const result = await this.o.client.send(r.token, message(r, Buffer.from(r.key, "base64url")), this.closing.signal, this.cut.signal);
      if (result === "gone") {
        this.o.logger.info(`[shadow-core] push: device '${device}' is no longer registered at FCM; it registers again when the app is opened`);
        await this.o.registrations.remove(device, r);
      } else if (result === "sent") {
        this.o.logger.info(`[shadow-core] push: sent to device '${device}'${note}`);
      }
      return result === "sent";
    })().catch((err: unknown) => {
      this.o.logger.warn(`[shadow-core] push failed: ${(err as Error)?.name ?? "error"}`);
      return false;
    });
    this.inFlight.add(run);
    void run.finally(() => this.inFlight.delete(run));
    return run;
  }
}
