/**
 * Push notifications to the phone while its app is in the background or closed (T60, docs/02 "Push
 * notifications"). Two things are sent: urgent inbox items, to every registered phone, and an answer
 * that was finished after the user had left the app, to the device that asked. `notify()` is the one
 * way out for both, and for whatever is added later.
 *
 * No duplicates: the message says whether the app's page was connected; the phone shows nothing while
 * that page is in front, and shows one notification per `item` however it learns of it.
 */
import { randomUUID } from "node:crypto";
import type { Logger, NotificationCenterOptions } from "../session.js";
import type { SendResult, FcmMessage } from "./fcm.js";
import { parseRegistration, type PushRegistrations } from "./registrations.js";
import { sealPush } from "./seal.js";
import type { FirebaseClientValues } from "./settings.js";

/** FCM keeps a message this long for a phone that is off; the phone refuses older ones (PushMessage.kt). */
export const PUSH_TTL_MS = 12 * 60 * 60_000;
/** Messages on their way at once; a flood beyond it is dropped (the inbox has them all). */
const MAX_IN_FLIGHT = 40;
/** Answers remembered as sent, so the inbox item of a lost connection does not send one again. */
const MAX_SENT_ANSWERS = 200;
/** Shutdown waits this long for messages on their way. */
const CLOSE_WAIT_MS = 2_000;

export const ANSWER_PUSH_TITLE = "Yanıt hazır";

export interface PushNotice {
  /** What a tap opens: an inbox item's id, or `turn:<turn id>`. */
  item: string;
  title: string;
  body: string;
  urgent: boolean;
}

export interface PushOptions {
  registrations: PushRegistrations;
  client: { send(deviceToken: string, msg: FcmMessage, noRetry: AbortSignal, signal: AbortSignal): Promise<SendResult> };
  /** What the phone needs to receive (`GET /device/push`). */
  firebase: FirebaseClientValues;
  /** Whether the device's app has a connection now. */
  connected: (device: string) => boolean;
  logger: Logger;
  now?: () => number;
}

/** `NotificationCenter.onRaised`: an urgent item goes out as often as it is spoken (new, or raised again to be noticed). */
export function urgentItemPush(push: Pick<PushNotifier, "notify">): NonNullable<NotificationCenterOptions["onRaised"]> {
  return (item, how) => {
    if (item.urgency !== "urgent" || !(how.created || how.renotify)) return;
    push.notify({ item: item.id, title: how.shown.title, body: how.shown.body, urgent: true });
  };
}

export class PushNotifier {
  private readonly inFlight = new Set<Promise<unknown>>();
  /** `<device> <turn id>` of answers sent or on their way. */
  private readonly answers = new Set<string>();
  private readonly closing = new AbortController();
  private readonly cut = new AbortController();

  constructor(private readonly o: PushOptions) {}

  /** Sends `notice` to `devices` (default: every registered phone). Returns at once; never throws. */
  notify(notice: PushNotice, devices: readonly string[] = this.o.registrations.names()): void {
    for (const d of devices) void this.toDevice(d, notice);
  }

  /** An answer the user is not there to see. Once per turn; `text` may be empty (then only that it is ready). */
  answer(device: string, turnId: string, text: string): void {
    const key = `${device} ${turnId}`;
    if (this.answers.has(key) || !this.o.registrations.get(device)) return;
    this.answers.add(key);
    if (this.answers.size > MAX_SENT_ANSWERS) this.answers.delete(this.answers.values().next().value as string);
    void this.toDevice(device, { item: `turn:${turnId}`, title: ANSWER_PUSH_TITLE, body: text.trim(), urgent: false }).then((sent) => {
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

  /** Shutdown: no more retries; messages on their way get CLOSE_WAIT_MS. */
  async close(): Promise<void> {
    this.closing.abort();
    if (this.inFlight.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    this.cut.abort();
  }

  private async toDevice(device: string, notice: PushNotice): Promise<boolean> {
    const r = this.o.registrations.get(device);
    if (!r) return false;
    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      this.o.logger.warn("[shadow-core] push: too many messages on their way; one dropped");
      return false;
    }
    const run = (async () => {
      const data = sealPush(Buffer.from(r.key, "base64url"), r.keyId, {
        id: randomUUID(),
        sentAt: (this.o.now ?? Date.now)(),
        connected: this.o.connected(device),
        ...notice,
      });
      const result = await this.o.client.send(r.token, { data, ttlMs: PUSH_TTL_MS }, this.closing.signal, this.cut.signal);
      if (result === "gone") {
        this.o.logger.info(`[shadow-core] push: device '${device}' is no longer registered at FCM; it registers again when the app is opened`);
        await this.o.registrations.remove(device, r);
      } else if (result === "sent") {
        this.o.logger.info(`[shadow-core] push: sent to device '${device}'${notice.urgent ? " (urgent)" : ""}`);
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
