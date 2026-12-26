/**
 * Push notifications to the phone while its app is in the background or closed (T60, docs/02 "Push
 * notifications"). Two things are sent: every new inbox item, to every registered phone, and an answer
 * that was finished after the user had left the app, to the device that asked.
 *
 * No duplicates: the phone knows each thing by `item` and `raise`, whether it comes as a push or through
 * the app's page, and takes it once. Only the phone decides that: the Core cannot tell a dead socket.
 */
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
}

/** `NotificationCenter.onRaised`: an item goes out when it is new or raised again to be noticed, not for a changed text. */
export function inboxItemPush(push: Pick<PushNotifier, "notify" | "answerItem">): NonNullable<NotificationCenterOptions["onRaised"]> {
  return (item, how) => {
    if (!how.created && !how.renotify) return;
    const { title, body } = how.shown;
    if (item.turnId !== undefined) push.answerItem(item.turnId, title, body);
    else push.notify({ item: item.id, raise: item.raised, title, body, urgent: item.urgency === "urgent" });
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

  /** The inbox item that says a turn's answer is ready, to every phone that did not get that answer itself (`answer()`). */
  answerItem(turnId: string, title: string, body: string): void {
    for (const d of this.o.registrations.names()) this.answerOnce(d, turnId, title, body);
  }

  /** An answer the user is not there to see. Once per turn. */
  answer(device: string, turnId: string, text: string): void {
    this.answerOnce(device, turnId, ANSWER_PUSH_TITLE, text.trim());
  }

  /** The page knows both by the turn's id too (`notifyId` in ui controller.ts). */
  private answerOnce(device: string, turnId: string, title: string, body: string): void {
    const key = `${device} ${turnId}`;
    if (this.answers.has(key) || !this.o.registrations.get(device)) return;
    this.answers.add(key);
    if (this.answers.size > MAX_SENT_ANSWERS) this.answers.delete(this.answers.values().next().value as string);
    void this.toDevice(device, { item: `turn:${turnId}`, raise: 1, title, body, urgent: false }).then((sent) => {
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
        sentAt: (this.o.now ?? Date.now)(),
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
