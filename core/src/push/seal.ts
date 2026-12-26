/**
 * The encrypted content of a push message (T60, docs/02 "Push notifications"). Google carries the
 * message, so it must not be able to read it: AES-256-GCM with a key per device that only the Core and
 * the phone have. The phone's side is android `PushMessage.kt`.
 *
 * `data = { v: "1", d: base64url(iv[12] | ciphertext | tag[16]) }`; the associated data is
 * `shadow-push:v1:<keyId>`, so a message sealed for another registration does not open. `id` and
 * `sentAt` are inside: the phone refuses an id it has seen and a message that is too old (replay).
 *
 * A clearing message (T97.2, `sealClear`) is sealed the same way with `v: "2"` and `shadow-push:v2:…`:
 * an app that does not know it ignores it by `v`.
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
  /** Epoch ms. */
  sentAt: number;
  /** What a tap opens: an inbox item's id, or `turn:<turn id>` for an answer. */
  item: string;
  /** Which raise of `item`: the phone takes each once, and none older than the last. */
  raise: number;
  title: string;
  body: string;
  urgent: boolean;
}

/** An item whose notification goes, up to this raise of it (`PushContent.item`, `.raise`). */
export interface ClearedItem {
  item: string;
  raise: number;
}

/** So many of the longest ids (`turn:` + 128 characters) fit into one message. */
export const MAX_CLEAR_ITEMS = 16;

/** The first `max` UTF-16 units without half a surrogate pair at the end. */
function cut(s: string, max: number): string {
  return s.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** Spaces after a JSON value change nothing for the parser. */
function pad(json: Buffer): Buffer {
  return Buffer.concat([json, Buffer.alloc((PAD_BYTES - (json.length % PAD_BYTES)) % PAD_BYTES, " ")]);
}

/** The JSON of `c`, its texts cut until it fits, padded. */
function plaintext(c: PushContent): Buffer {
  const title = cut(c.title, MAX_TITLE_CHARS);
  let body = cut(c.body, MAX_BODY_CHARS);
  for (;;) {
    const json = Buffer.from(JSON.stringify({ ...c, title, body }), "utf8");
    if (json.length <= MAX_PLAIN_BYTES) return pad(json);
    if (body === "") throw new Error("push content too large");
    body = cut(body, Math.floor(body.length * 0.8));
  }
}

export function sealPush(key: Buffer, keyId: string, content: PushContent): Record<string, string> {
  return seal("1", key, keyId, plaintext(content));
}

/** At most MAX_CLEAR_ITEMS. No time inside: a replayed one takes away only what is gone anyway. */
export function sealClear(key: Buffer, keyId: string, items: readonly ClearedItem[]): Record<string, string> {
  const json = Buffer.from(JSON.stringify({ clear: items.map((i) => [i.item, i.raise]) }), "utf8");
  if (json.length > MAX_PLAIN_BYTES) throw new Error("push content too large");
  return seal("2", key, keyId, pad(json));
}

function seal(v: "1" | "2", key: Buffer, keyId: string, plain: Buffer): Record<string, string> {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`shadow-push:v${v}:${keyId}`, "utf8"));
  const sealed = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { v, d: sealed.toString("base64url") };
}
