/**
 * Waking the PC through the Core (T65.1; docs/13 §4.4 option C, docs/12 D1).
 *
 * The Core never sends a magic packet itself: it asks wake-svc (`POST /wake`)
 * on the same box, so wake-svc's lockout and wake limits (1 per 10 s, 20 per
 * hour, 5 wrong tokens per minute per source -> 5 min lock) stay the only
 * ones and apply to the Core like to any other caller. Two callers use this
 * module: the model tool `pc_wake` (pc/wake-tool.ts) and the client frame
 * `pc_wake` (session.ts), both with the same result set.
 *
 * Configuration (env, `.env` or the Pi's core.env):
 * - CORE_WAKE_URL: wake-svc's base address, `http://<ip>:<port>` with an IP
 *   literal that is loopback (the target, once wake-svc listens on
 *   127.0.0.1, T65.3) or a private IPv4 address (wake-svc listens on the
 *   box's LAN address until then; the request still never leaves the box when
 *   it is the box's own address). No path, query, user or password.
 * - CORE_WAKE_TOKEN_FILE: absolute path of a file holding wake-svc's token
 *   (one line). Read on every wake, so a rotated token needs no Core restart
 *   and a missing file is a clear `not_configured`, not a failed start.
 *   Outside Windows a file open to others (any of mode 0o007) or writable by
 *   its group (0o020) is not used: `not_configured`, one warning with the path
 *   and the mode. Owner and group are not checked: the Pi's systemd credential
 *   (root:root 0440 plus an ACL for the Core's user; with an ACL the group bits
 *   show the ACL mask, r--) stays valid, as do 0400, 0600 and 0640.
 *
 * A 401 from wake-svc counts toward its wrong-token lockout, which would lock
 * the wake for every caller if the Core kept sending the same wrong token. So
 * after a 401 the Core answers `rejected` without asking wake-svc again until
 * the token file changes (its content, size or modification time: touching it
 * after fixing wake-svc's side is enough) or the Core restarts. Only a SHA-256
 * digest of the rejected file and its size/mtime are kept, never the token.
 * Both unset: the feature is off (`not_configured`), no warning. One of them
 * set or invalid: off plus a startup warning naming the variable (never the
 * value).
 *
 * The token is never logged, never put in a result, never sent to a client.
 * Log lines carry the caller, the result and the HTTP status only.
 */
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import type { PcWakeResultFrame } from "./protocol.js";

/** docs/12 D1: wake-svc's own socket timeout is 5 s; the phone used the same per request (D2). */
export const DEFAULT_WAKE_TIMEOUT_MS = 5_000;
/** docs/12 D2: how long the phone waits for the PC after a wake (cold boot + boot task + Core). */
export const WAKE_BOOT_WAIT_S = 240;
/** Same cap as a systemd credential and wake-svc's token file (credentials.ts). */
export const MAX_WAKE_TOKEN_BYTES = 4096;
/** wake-svc answers a few bytes of JSON; anything longer is not its answer. */
const MAX_ANSWER_BYTES = 4096;
/** A `retryAfterS` above this is not wake-svc's (its longest wait is the 1 h window). */
const MAX_RETRY_AFTER_S = 24 * 3600;

export interface WakeConfig {
  /** wake-svc's `/wake` URL, built from CORE_WAKE_URL. */
  wakeUrl: string;
  /** CORE_WAKE_TOKEN_FILE (absolute). */
  tokenFile: string;
  timeoutMs: number;
}

export interface WakeConfigResult {
  config?: WakeConfig;
  /** Startup warnings; name variables, never values. */
  warnings: string[];
}

/**
 * Outcome of one wake, the same for the model tool and the client frame:
 * - `sent`: wake-svc took it (202); the packets were handed to the network, not proof the PC woke.
 * - `locked`: wake-svc locked the Core's address after wrong tokens (429 `auth_locked`).
 * - `rate_limited`: a wake went out moments ago (429 `rate_limited`, or another 429).
 * - `unreachable`: no answer from wake-svc (refused, timeout, broken answer).
 * - `not_configured`: CORE_WAKE_URL / CORE_WAKE_TOKEN_FILE unset or invalid, or the token file missing, unusable or open to others.
 * - `rejected`: wake-svc refused the Core's token (401): the Core's token file does not match wake-svc's.
 *   Repeated without asking wake-svc until the token file changes (see the module comment).
 * - `failed`: wake-svc could not send (503) or answered something else.
 * - `read_only`: the Core runs with CORE_READ_ONLY on; set by the caller (session.ts), never by `WakeClient`.
 * The client frame `pc_wake_result` (protocol.ts) carries the same names; the type is defined there.
 */
export type WakeResultCode = PcWakeResultFrame["result"];
export const WAKE_RESULT_CODES: readonly WakeResultCode[] = ["sent", "locked", "rate_limited", "unreachable", "not_configured", "rejected", "failed", "read_only"];

export interface WakeResult {
  result: WakeResultCode;
  /** `locked` / `rate_limited`: seconds until a new try can succeed (wake-svc's `retryAfterS`), when known. */
  retryAfterS?: number;
  /** `sent`: how long the PC usually needs to come up (seconds; docs/12 D2). */
  waitS?: number;
}

/** Private IPv4 ranges (RFC 1918). */
function privateIpv4(host: string): boolean {
  const [a = -1, b = -1] = host.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function loopback(host: string): boolean {
  return (isIP(host) === 4 && host.startsWith("127.")) || host === "::1";
}

/** Reads CORE_WAKE_URL / CORE_WAKE_TOKEN_FILE (see the module comment). Never throws. */
export function loadWakeConfig(env: NodeJS.ProcessEnv): WakeConfigResult {
  const rawUrl = env.CORE_WAKE_URL?.trim() ?? "";
  const tokenFile = env.CORE_WAKE_TOKEN_FILE?.trim() ?? "";
  if (rawUrl === "" && tokenFile === "") return { warnings: [] };
  const off = (why: string): WakeConfigResult => ({ warnings: [`${why}; waking the PC through the Core stays off`] });
  if (rawUrl === "") return off("CORE_WAKE_TOKEN_FILE is set but CORE_WAKE_URL is not");
  if (tokenFile === "") return off("CORE_WAKE_URL is set but CORE_WAKE_TOKEN_FILE is not");
  if (!isAbsolute(tokenFile)) return off("CORE_WAKE_TOKEN_FILE must be an absolute path");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return off("CORE_WAKE_URL is not a URL");
  }
  if (url.protocol !== "http:") return off("CORE_WAKE_URL must be http:// (wake-svc on the same box)");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    return off("CORE_WAKE_URL must be http://<ip>:<port> only (no path, query or credentials)");
  }
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (!(loopback(host) || (isIP(host) === 4 && privateIpv4(host)))) {
    return off("CORE_WAKE_URL must name a loopback or private IPv4 address literal (wake-svc on this box)");
  }
  return { config: { wakeUrl: new URL("/wake", url).toString(), tokenFile, timeoutMs: DEFAULT_WAKE_TIMEOUT_MS }, warnings: [] };
}

// ---------------------------------------------------------------- texts

/** "45 saniye" / "3 dakika" (rounded up to whole minutes from 60 s on). */
export function waitText(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} saniye`;
  return `${Math.ceil(seconds / 60)} dakika`;
}

/** The Turkish text for the user, the same for the tool and the client frame. */
export function wakeMessage(r: WakeResult): string {
  switch (r.result) {
    case "sent":
      return `Uyandırma isteği gönderildi. Bilgisayarın açılması birkaç dakika sürebilir (en fazla yaklaşık ${waitText(r.waitS ?? WAKE_BOOT_WAIT_S)}).`;
    case "locked":
      return (
        "Uyandırma servisi çekirdeği yanlış anahtar denemeleri yüzünden geçici olarak kilitledi; istek gönderilmedi." +
        (r.retryAfterS !== undefined ? ` Yaklaşık ${waitText(r.retryAfterS)} sonra tekrar denenebilir.` : "")
      );
    case "rate_limited":
      return r.retryAfterS !== undefined
        ? `Az önce bir uyandırma isteği gönderildi; bilgisayar açılıyor olabilir. Yeni bir istek yaklaşık ${waitText(r.retryAfterS)} sonra gönderilebilir.`
        : "Az önce bir uyandırma isteği gönderildi; bilgisayar açılıyor olabilir, biraz bekle.";
    case "unreachable":
      return "Uyandırma servisine ulaşılamadı; bilgisayar uyandırılamadı.";
    case "not_configured":
      return "Uyandırma bu çekirdekte yapılandırılmamış; bilgisayar buradan uyandırılamıyor.";
    case "rejected":
      return "Uyandırma servisi çekirdeğin anahtarını kabul etmedi; istek gönderilmedi. Çekirdeğin uyandırma ayarı kontrol edilmeli.";
    case "failed":
      return "Uyandırma servisi isteği yerine getiremedi; uyandırma paketi gönderilmemiş olabilir.";
    case "read_only":
      return "Çekirdek salt okunur kipte; uyandırma isteği gönderilmedi.";
  }
}

// ---------------------------------------------------------------- client

export interface WakeAnswer {
  status: number;
  body: string;
  retryAfterHeader?: string;
}

/** The token file's bytes and the stat fields the client checks, from one open file. */
export interface TokenFileRead {
  bytes: Buffer;
  /** st_mode (permission bits are checked outside Windows). */
  mode: number;
  size: number;
  mtimeMs: number;
}

export interface WakeClientOptions {
  /** Undefined: not configured (every wake is `not_configured`). */
  config?: WakeConfig;
  /** Reads the token file (tests). Default: open + fstat + read of the same file handle. */
  readTokenFile?: (path: string) => Promise<TokenFileRead>;
  /** Platform for the permission check (tests). Default: process.platform; `win32` skips it. */
  platform?: NodeJS.Platform;
  /** One `POST` to wake-svc (tests). Default: node:http with `config.timeoutMs`. */
  post?: (url: string, token: string, timeoutMs: number) => Promise<WakeAnswer>;
  log?: (level: "info" | "warn", msg: string) => void;
}

/** The token from the file's bytes: one trailing newline removed; empty, multi-line or spaced = unusable. */
export function tokenFromFile(bytes: Buffer): string | undefined {
  if (bytes.length === 0 || bytes.length > MAX_WAKE_TOKEN_BYTES) return undefined;
  const text = bytes.toString("utf8").replace(/\r?\n$/, "");
  if (text === "" || /\s/.test(text)) return undefined;
  return text;
}

/**
 * Whether a token file's mode is too open: any bit for others, or group write.
 * Owner/group read stay allowed (0400, 0440, 0600, 0640): the Pi's systemd
 * credential is root-owned 0440 with an ACL for the Core's user.
 */
export function tokenFileModeInsecure(mode: number): boolean {
  return (mode & 0o007) !== 0 || (mode & 0o020) !== 0;
}

/** Reads the token file and stats the same handle, so mode and bytes belong to one file. */
async function readTokenFileDefault(path: string): Promise<TokenFileRead> {
  const fh = await open(path, "r");
  try {
    const st = await fh.stat();
    const bytes = await fh.readFile();
    return { bytes, mode: st.mode, size: st.size, mtimeMs: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

/** What identifies one version of the token file for the 401 memory: a digest of the bytes plus size and mtime, never the token. */
function tokenFileKey(f: TokenFileRead): string {
  return `${createHash("sha256").update(f.bytes).digest("hex")}:${f.size}:${f.mtimeMs}`;
}

function retrySeconds(v: unknown): number | undefined {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_RETRY_AFTER_S ? n : undefined;
}

/** wake-svc's answer -> result (docs/12 D1 "Response contract": branch on `error`, never on the status alone). */
export function wakeResultOf(answer: WakeAnswer): WakeResult {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(answer.body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // an unreadable body: decided by the status below
  }
  switch (answer.status) {
    case 202:
      return { result: "sent", waitS: WAKE_BOOT_WAIT_S };
    case 401:
      return { result: "rejected" };
    case 429: {
      const retry = retrySeconds(body.retryAfterS) ?? retrySeconds(answer.retryAfterHeader);
      if (body.error === "auth_locked") return { result: "locked", ...(retry !== undefined ? { retryAfterS: retry } : {}) };
      // docs/12 D2: another or unreadable 429 is shown like rate_limited, without a wait.
      if (body.error === "rate_limited") return { result: "rate_limited", ...(retry !== undefined ? { retryAfterS: retry } : {}) };
      return { result: "rate_limited" };
    }
    default:
      return { result: "failed" };
  }
}

/** One `POST <url>` with the bearer token; resolves with status, body and Retry-After; rejects on any network error or timeout. */
function postWake(url: string, token: string, timeoutMs: number): Promise<WakeAnswer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = httpRequest(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Length": "0" },
      // Never through a proxy or an agent's pooled socket: one short request to this box.
      agent: false,
    });
    const timer = setTimeout(() => {
      finish(() => reject(new Error("timeout")));
      req.destroy();
    }, timeoutMs);
    req.on("error", (err) => finish(() => reject(err)));
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_ANSWER_BYTES) {
          finish(() => reject(new Error("answer too large")));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on("error", (err) => finish(() => reject(err)));
      res.on("end", () => {
        const retry = res.headers["retry-after"];
        finish(() =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            ...(typeof retry === "string" ? { retryAfterHeader: retry } : {}),
          }),
        );
      });
    });
    req.end();
  });
}

/** How many refused token file versions a WakeClient remembers (oldest forgotten first). */
const REJECTED_KEYS_MAX = 16;

/** Asks wake-svc to wake the PC. `wake()` never throws. */
export class WakeClient {
  private readonly readTokenFile: (path: string) => Promise<TokenFileRead>;
  private readonly post: (url: string, token: string, timeoutMs: number) => Promise<WakeAnswer>;
  private readonly platform: NodeJS.Platform;
  /** The mode last warned about as too open; cleared once the file is fine again, so a new problem warns again. */
  private warnedInsecureMode: number | undefined;
  /**
   * tokenFileKeys of the file versions wake-svc refused (401); process memory only. A set, not one value: POSTs for
   * different versions can finish in any order, and an older version's answer must not erase a newer one's refusal.
   * Only a 401 adds a key and only a non-401 answer for that same key removes it; capped (oldest dropped first).
   */
  private readonly rejectedKeys = new Set<string>();
  /**
   * POSTs in flight by token file key: a wake with a file version already being sent joins that POST instead of
   * sending the token again. Keyed, not one slot: a slow read of an older version must not hide a newer one's POST.
   * Each entry is removed by its own POST when it settles, so the map holds only what is in flight.
   */
  private readonly inFlight = new Map<string, Promise<WakeResult>>();

  constructor(private readonly o: WakeClientOptions = {}) {
    this.readTokenFile = o.readTokenFile ?? readTokenFileDefault;
    this.post = o.post ?? postWake;
    this.platform = o.platform ?? process.platform;
  }

  /** Whether CORE_WAKE_URL / CORE_WAKE_TOKEN_FILE are set and valid (the token file is only read on a wake). */
  get configured(): boolean {
    return this.o.config !== undefined;
  }

  /** One wake. `caller`: who asked, for the log line only (e.g. `tool`, `device phone`). */
  async wake(caller: string): Promise<WakeResult> {
    const { r, repeat } = await this.run();
    // A repeat of a state already warned about (refused file, too open file, a joined request) is logged as info.
    const level = repeat || r.result === "sent" || r.result === "rate_limited" ? "info" : "warn";
    this.o.log?.(level, `[shadow-core] wake (${caller}): ${r.result}${r.retryAfterS !== undefined ? ` (retry after ${r.retryAfterS} s)` : ""}`);
    return r;
  }

  private async run(): Promise<{ r: WakeResult; repeat: boolean }> {
    const c = this.o.config;
    if (!c) return { r: { result: "not_configured" }, repeat: false };
    let file: TokenFileRead;
    try {
      file = await this.readTokenFile(c.tokenFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      this.o.log?.("warn", `[shadow-core] wake: CORE_WAKE_TOKEN_FILE cannot be read (${code === "ENOENT" ? "missing" : (code ?? "error")})`);
      return { r: { result: "not_configured" }, repeat: false };
    }
    // Mode bits mean nothing on Windows (ACLs decide there).
    if (this.platform !== "win32" && tokenFileModeInsecure(file.mode)) {
      const perm = file.mode & 0o777;
      const repeat = this.warnedInsecureMode === perm;
      if (!repeat) {
        this.warnedInsecureMode = perm;
        this.o.log?.(
          "warn",
          `[shadow-core] wake: CORE_WAKE_TOKEN_FILE ${c.tokenFile} is open to others or group-writable (mode ${perm.toString(8).padStart(4, "0")}); not used until fixed (e.g. chmod 600)`,
        );
      }
      return { r: { result: "not_configured" }, repeat };
    }
    this.warnedInsecureMode = undefined;
    const key = tokenFileKey(file);
    // Same file wake-svc already refused: another try would only fill its wrong-token lockout.
    if (this.rejectedKeys.has(key)) return { r: { result: "rejected" }, repeat: true };
    // Wakes that overlap with the same file share one POST: N parallel wakes with a wrong token must not cost N tries.
    const joined = this.inFlight.get(key);
    if (joined) return { r: await joined, repeat: true };
    const token = tokenFromFile(file.bytes);
    if (token === undefined) {
      this.o.log?.("warn", `[shadow-core] wake: CORE_WAKE_TOKEN_FILE is empty, too long or not one line`);
      return { r: { result: "not_configured" }, repeat: false };
    }
    const answer = this.ask(c, token, key);
    this.inFlight.set(key, answer);
    try {
      return { r: await answer, repeat: false };
    } finally {
      // Between get() above and set() there is no await, so one key has at most one POST: this entry is this POST's own.
      this.inFlight.delete(key);
    }
  }

  /** One POST to wake-svc and its result; remembers a 401 for this file version. Never throws. */
  private async ask(c: WakeConfig, token: string, key: string): Promise<WakeResult> {
    let answer: WakeAnswer;
    try {
      answer = await this.post(c.wakeUrl, token, c.timeoutMs);
    } catch (err) {
      // The error's code only: a message could carry the address.
      const code = (err as NodeJS.ErrnoException)?.code ?? ((err as Error)?.message === "timeout" ? "timeout" : "error");
      this.o.log?.("warn", `[shadow-core] wake: wake-svc not reached (${code})`);
      return { result: "unreachable" };
    }
    const r = wakeResultOf(answer);
    if (r.result === "rejected") {
      this.rejectedKeys.delete(key); // re-added below as the newest
      this.rejectedKeys.add(key);
      // Bounded: each key is a file version this Core saw refused; only the newest can still be the file on disk.
      if (this.rejectedKeys.size > REJECTED_KEYS_MAX) this.rejectedKeys.delete(this.rejectedKeys.values().next().value as string);
      this.o.log?.(
        "warn",
        "[shadow-core] wake: wake-svc refused the Core's token (401); check CORE_WAKE_TOKEN_FILE. wake-svc is not asked again until the file changes (touch it after fixing wake-svc's side) or the Core restarts",
      );
    } else {
      // Only this version's own refusal is cleared: an answer for another version says nothing about it.
      this.rejectedKeys.delete(key);
    }
    if (r.result === "failed") this.o.log?.("warn", `[shadow-core] wake: wake-svc answered ${answer.status}`);
    return r;
  }
}
