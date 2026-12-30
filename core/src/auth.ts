/**
 * Per-device token authentication.
 *
 * Tokens come from `DEVICE_TOKEN_<NAME>` environment variables; empty values
 * are ignored. Comparison is constant-time: both sides are hashed to a fixed
 * length first so neither the token length nor the matching prefix leaks, and
 * every configured token is compared on every attempt.
 * Tokens are never logged; only the device name is.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "DEVICE_TOKEN_";
/** Shortest token we accept; shorter values are treated as misconfiguration. */
export const MIN_TOKEN_LENGTH = 16;

export interface DeviceTokens {
  /** device name (lower-case suffix of the env var) → sha256 digest of the token */
  readonly digests: ReadonlyMap<string, Buffer>;
  /** Names of variables that were set but rejected (too short). */
  readonly rejected: readonly string[];
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function loadDeviceTokens(env: NodeJS.ProcessEnv = process.env): DeviceTokens {
  const digests = new Map<string, Buffer>();
  const rejected: string[] = [];
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith(PREFIX) || key.length === PREFIX.length) continue;
    const value = (raw ?? "").trim();
    if (value === "") continue;
    if (value.length < MIN_TOKEN_LENGTH) {
      rejected.push(key);
      continue;
    }
    digests.set(key.slice(PREFIX.length).toLowerCase(), digest(value));
  }
  return { digests, rejected };
}

/** Returns the device name for a valid token, or null. */
export function authenticate(tokens: DeviceTokens, presented: unknown): string | null {
  if (typeof presented !== "string" || presented.length === 0 || presented.length > 1024) return null;
  const candidate = digest(presented);
  let match: string | null = null;
  for (const [device, expected] of tokens.digests) {
    // No early exit: compare against every token.
    if (timingSafeEqual(candidate, expected) && match === null) match = device;
  }
  return match;
}

/** 32 bytes as lower-case hex: a nonce or a MAC of `POST /device/prove`. */
const HEX_32 = /^[0-9a-f]{64}$/;

export interface ProofRequest {
  readonly nonce: string;
  readonly mac: string;
}

/** The body of `POST /device/prove` (docs/22), or null when it is malformed. */
export function parseProofRequest(value: unknown): ProofRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const { nonce, mac } = value as Record<string, unknown>;
  return typeof nonce === "string" && HEX_32.test(nonce) && typeof mac === "string" && HEX_32.test(mac) ? { nonce, mac } : null;
}

/** The side is part of the signed text, so neither side's MAC can be sent back as the other's. */
function proofMac(key: Buffer, side: "phone" | "core", nonce: string): Buffer {
  return createHmac("sha256", key).update(`shadow-prove-1 ${side}\n${nonce}`, "utf8").digest();
}

/**
 * The device whose token made `mac`, with the Core's own MAC over the same nonce (hex), or null. The key is the
 * token's digest, so the Core needs no raw token. Signed only for a match: nobody without a token gets a MAC.
 */
export function prove(tokens: DeviceTokens, { nonce, mac }: ProofRequest): { device: string; mac: string } | null {
  const presented = Buffer.from(mac, "hex");
  let match: { device: string; key: Buffer } | null = null;
  for (const [device, key] of tokens.digests) {
    // No early exit, as in `authenticate`.
    if (timingSafeEqual(presented, proofMac(key, "phone", nonce)) && match === null) match = { device, key };
  }
  return match && { device: match.device, mac: proofMac(match.key, "core", nonce).toString("hex") };
}
