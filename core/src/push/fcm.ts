/**
 * Sends one data message through the FCM HTTP v1 API (T60). OAuth2 access token from the service
 * account: a JWT signed here (RS256), exchanged at Google's token endpoint, reused until shortly before
 * it expires. No firebase-admin: two requests do not need it.
 *
 * Neither tokens nor message data are logged, nor what a server answered.
 */
import { sign } from "node:crypto";
import type { FcmAccount } from "./settings.js";

/** Fixed, not the key file's `token_uri`: the signed assertion goes to Google only. */
export const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
export const FCM_REQUEST_TIMEOUT_MS = 10_000;
/** Waits between the attempts; their number is the number of retries. */
export const FCM_RETRY_DELAYS_MS: readonly number[] = [2_000, 15_000, 60_000];
/** A `Retry-After` longer than this ends the attempts. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** An access token is renewed this long before its end. */
const TOKEN_SLACK_MS = 5 * 60_000;

/** `gone`: the device token is not valid any more (app removed, token replaced, other project). */
export type SendResult = "sent" | "gone" | "failed";

export interface FcmMessage {
  data: Record<string, string>;
  ttlMs: number;
  /** Default HIGH: wakes a sleeping phone. Only for what the user is shown: Google slows down an app that uses it for silent messages. */
  priority?: "HIGH" | "NORMAL";
}

export interface FcmClientOptions {
  account: FcmAccount;
  log: (msg: string) => void;
  fetchFn?: typeof fetch;
  now?: () => number;
  /** Waits; ends early when `signal` aborts (tests: at once). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const realSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    timer.unref?.();
    signal.addEventListener("abort", end);
  });

/** `Retry-After` in ms (seconds or an HTTP date); undefined when absent or unusable. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/** `error.details[].errorCode` of an FCM error answer. */
async function fcmErrorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: { details?: Array<{ errorCode?: unknown }> } };
    const code = body.error?.details?.find((d) => typeof d.errorCode === "string")?.errorCode;
    return typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** One attempt: a result, or `retry` (`afterMs`: what the server asked for). */
type Attempt = { result: SendResult; why?: string } | { retry: true; why: string; afterMs?: number | undefined };

export class FcmClient {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private access: { token: string; until: number } | undefined;
  /** One exchange at a time, shared by messages sent together. */
  private exchange: Promise<string> | undefined;

  constructor(private readonly o: FcmClientOptions) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? realSleep;
  }

  /** Never rejects. `noRetry` (shutdown) ends the waits between attempts, `signal` also a running request. */
  async send(deviceToken: string, msg: FcmMessage, noRetry: AbortSignal, signal: AbortSignal): Promise<SendResult> {
    for (let n = 0; ; n++) {
      const a = await this.attempt(deviceToken, msg, signal);
      if ("result" in a) {
        if (a.why !== undefined) this.o.log(`[shadow-core] push: not sent (${a.why})`);
        return a.result;
      }
      const delay = Math.max(FCM_RETRY_DELAYS_MS[n] ?? 0, a.afterMs ?? 0);
      const over = n >= FCM_RETRY_DELAYS_MS.length || delay > MAX_RETRY_AFTER_MS;
      if (!over) await this.sleep(delay, noRetry);
      if (over || noRetry.aborted) {
        this.o.log(`[shadow-core] push: not sent after ${n + 1} attempt(s) (${a.why})`);
        return "failed";
      }
    }
  }

  private async attempt(deviceToken: string, msg: FcmMessage, signal: AbortSignal): Promise<Attempt> {
    let access: string;
    try {
      access = await this.accessToken(signal);
    } catch (err) {
      const e = err instanceof OAuthError ? err : undefined;
      const why = `access token: ${e ? `http_${e.status}` : errName(err)}`;
      // 4xx: the key was revoked or the clock is wrong; asking again at once does not help.
      return e && e.status < 500 && e.status !== 429 ? { result: "failed", why } : { retry: true, why };
    }
    let res: Response;
    try {
      res = await this.request(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.o.account.projectId)}/messages:send`,
        {
          headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
          body: JSON.stringify({
            // A data message only, so Google's servers and the system show nothing themselves.
            message: { token: deviceToken, data: msg.data, android: { priority: msg.priority ?? "HIGH", ttl: `${Math.floor(msg.ttlMs / 1000)}s` } },
          }),
        },
        signal,
      );
    } catch (err) {
      return { retry: true, why: errName(err) };
    }
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return { result: "sent" };
    }
    const code = await fcmErrorCode(res);
    const why = `http_${res.status}${code ? ` ${code}` : ""}`;
    // Only with FCM's own code: a plain 404 is a wrong project, not a wrong device.
    if (code === "UNREGISTERED" || code === "SENDER_ID_MISMATCH") return { result: "gone", why };
    if (res.status === 401) {
      this.access = undefined;
      return { retry: true, why };
    }
    if (res.status === 429 || res.status >= 500) return { retry: true, why, afterMs: retryAfterMs(res.headers.get("retry-after"), this.now()) };
    return { result: "failed", why };
  }

  private accessToken(signal: AbortSignal): Promise<string> {
    if (this.access && this.now() < this.access.until) return Promise.resolve(this.access.token);
    this.exchange ??= this.fetchAccessToken(signal).finally(() => {
      this.exchange = undefined;
    });
    return this.exchange;
  }

  private async fetchAccessToken(signal: AbortSignal): Promise<string> {
    const { clientEmail, privateKey } = this.o.account;
    const iat = Math.floor(this.now() / 1000);
    const part = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: clientEmail, scope: SCOPE, aud: OAUTH_TOKEN_URL, iat, exp: iat + 3600 })}`;
    const assertion = `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned, "utf8"), privateKey).toString("base64url")}`;
    const res = await this.request(
      OAUTH_TOKEN_URL,
      { body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }) },
      signal,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new OAuthError(res.status);
    }
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || !/^[!-~]+$/.test(body.access_token) || typeof body.expires_in !== "number") throw new OAuthError(502);
    this.access = { token: body.access_token, until: this.now() + body.expires_in * 1000 - TOKEN_SLACK_MS };
    return body.access_token;
  }

  private request(url: string, init: { headers?: Record<string, string>; body: string | URLSearchParams }, signal: AbortSignal): Promise<Response> {
    return this.fetchFn(url, {
      method: "POST",
      ...init,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(FCM_REQUEST_TIMEOUT_MS)]),
    });
  }
}

class OAuthError extends Error {
  constructor(readonly status: number) {
    super("access token refused");
  }
}

/** Error name or code only: a message may quote a URL or an answer. */
function errName(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof cause === "string" ? cause : ((err as Error | undefined)?.name ?? "error");
}
