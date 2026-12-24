/**
 * The encrypted content of a push message (T60, docs/02 "Push notifications"). Google carries the
 * message, so it must not be able to read it: AES-256-GCM with a key per device that only the Core and
 * the phone have. The phone's side is android `PushMessage.kt`.
 *
 * `data = { v: "1", d: base64url(iv[12] | ciphertext | tag[16]) }`; the associated data is
 * `shadow-push:v1:<keyId>`, so a message sealed for another registration does not open. `id` and
 * `sentAt` are inside: the phone refuses an id it has seen and a message that is too old (replay).
 */
import { createCipheriv, randomBytes } from "node:crypto";

export const PUSH_KEY_BYTES = 32;
const IV_BYTES = 12;
/** The text is padded with spaces to a multiple of this, so its length tells little. */
const PAD_BYTES = 512;
/** FCM allows 4096 bytes of data; base64 of this plus IV, tag and names stays below it. */
export const MAX_PLAIN_BYTES = 5 * PAD_BYTES;
/** As the Android bridge cuts them (ShadowBridge.kt): both ways to the same notification show the same text. */
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 1000;

export interface PushContent {
  /** Unique per message. */
  id: string;
  /** Epoch ms. */
  sentAt: number;
  /** What a tap opens: an inbox item's id, or `turn:<turn id>` for an answer. */
  item: string;
  title: string;
  body: string;
  urgent: boolean;
  /** The app's page had a connection when this was sent: in front, it shows the content itself. */
  connected: boolean;
}

/** The first `max` UTF-16 units without half a surrogate pair at the end. */
function cut(s: string, max: number): string {
  return s.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** The JSON of `c`, its texts cut until it fits, padded. */
function plaintext(c: PushContent): Buffer {
  const title = cut(c.title, MAX_TITLE_CHARS);
  let body = cut(c.body, MAX_BODY_CHARS);
  for (;;) {
    const json = Buffer.from(JSON.stringify({ ...c, title, body }), "utf8");
    if (json.length <= MAX_PLAIN_BYTES) {
      // Spaces after a JSON value change nothing for the parser.
      return Buffer.concat([json, Buffer.alloc((PAD_BYTES - (json.length % PAD_BYTES)) % PAD_BYTES, " ")]);
    }
    if (body === "") throw new Error("push content too large");
    body = cut(body, Math.floor(body.length * 0.8));
  }
}

export function sealPush(key: Buffer, keyId: string, content: PushContent): Record<string, string> {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`shadow-push:v1:${keyId}`, "utf8"));
  const sealed = Buffer.concat([iv, cipher.update(plaintext(content)), cipher.final(), cipher.getAuthTag()]);
  return { v: "1", d: sealed.toString("base64url") };
}
