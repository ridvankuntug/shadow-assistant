/**
 * `/device/health` (docs/21 D5) behind server.ts, which does method, token and body: who may use it, the
 * rate, the request's envelope, and the one log line per request (device, type id, counts; never a value).
 */
import type { Logger } from "../session.js";
import { isObj, isRecordId, isTime } from "./record.js";
import { HealthUnavailableError, type HealthStore, type HealthUpload, type UploadCounts } from "./store.js";

export const MAX_HEALTH_BYTES = 512 * 1024;
export const HEALTH_BODY_TIMEOUT_MS = 30_000;
const MAX_RECORDS = 2000;
const MAX_DELETED = 2000;
const MAX_DAYS = 400;
const REQUESTS_PER_MINUTE = 120;
const MINUTE_MS = 60_000;

export interface HealthAnswer {
  status: number;
  body: object;
  /** Seconds, with 429. */
  retryAfter?: number;
}

export interface HealthEndpoint {
  /** Before the body is read. An answer = refused; otherwise `release` must be called when the request is over. */
  enter(device: string, post: boolean): HealthAnswer | { release: () => void };
  status(): HealthAnswer;
  upload(device: string, body: unknown): Promise<HealthAnswer>;
}

const UNAVAILABLE: HealthAnswer = { status: 503, body: { error: "unavailable" } };
const bad = (message: string): HealthAnswer => ({ status: 400, body: { error: "bad_request", message } });
const tooMany = (seconds: number): HealthAnswer => ({ status: 429, body: { error: "rate_limited" }, retryAfter: seconds });

export class HealthRoute implements HealthEndpoint {
  private readonly now: () => number;
  private readonly minutes = new Map<string, { since: number; count: number }>();
  private readonly posting = new Set<string>();

  constructor(private readonly o: { store: Pick<HealthStore, "canManage" | "status" | "upload" | "done">; logger: Logger; now?: () => number }) {
    this.now = o.now ?? Date.now;
  }

  enter(device: string, post: boolean): HealthAnswer | { release: () => void } {
    if (!this.o.store.canManage(device)) return { status: 403, body: { error: "not_allowed" } };
    const now = this.now();
    let m = this.minutes.get(device);
    if (!m || now - m.since >= MINUTE_MS || now < m.since) this.minutes.set(device, (m = { since: now, count: 0 }));
    if (++m.count > REQUESTS_PER_MINUTE) return tooMany(Math.ceil((m.since + MINUTE_MS - now) / 1000));
    if (!post) return { release: () => {} };
    if (this.posting.has(device)) return tooMany(1);
    this.posting.add(device);
    return { release: () => this.posting.delete(device) };
  }

  status(): HealthAnswer {
    try {
      return { status: 200, body: this.o.store.status() };
    } catch (err) {
      return this.failed("status", err);
    }
  }

  async upload(device: string, body: unknown): Promise<HealthAnswer> {
    const req = parseEnvelope(body);
    if (typeof req === "string") return bad(req);
    try {
      if ("done" in req) {
        await this.o.store.done(device, req.backfill);
        return { status: 200, body: { stored: 0, removed: 0, refused: 0, invalid: 0 } satisfies UploadCounts };
      }
      const r = await this.o.store.upload(req);
      if (r === "type_off") return { status: 409, body: { error: "type_off" } };
      // The type is one of the table here, never the request's own text.
      this.o.logger.info(`[shadow-core] device '${device}' health ${req.type}: stored ${r.stored}, removed ${r.removed}, refused ${r.refused}, invalid ${r.invalid}`);
      return { status: 200, body: r };
    } catch (err) {
      return this.failed(`device '${device}'`, err);
    }
  }

  private failed(what: string, err: unknown): HealthAnswer {
    if (err instanceof HealthUnavailableError) return UNAVAILABLE;
    this.o.logger.warn(`[shadow-core] health ${what} failed (${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "error"})`);
    return { status: 500, body: { error: "internal" } };
  }
}

/** The request without its records checked; a string = what is wrong (the field, never its value). */
function parseEnvelope(body: unknown): HealthUpload | { done: true; backfill: boolean } | string {
  if (!isObj(body)) return "body must be a JSON object";
  if (body.done !== undefined) {
    if (body.done !== true) return "done must be true";
    if (body.backfill !== undefined && typeof body.backfill !== "boolean") return "backfill must be a boolean";
    return { done: true, backfill: body.backfill === true };
  }
  const { type, window, records = [], deleted = [], days = {} } = body;
  if (typeof type !== "string") return "type must be a string";
  if (!Array.isArray(records) || records.length > MAX_RECORDS) return `records must be a list of at most ${MAX_RECORDS}`;
  if (!Array.isArray(deleted) || deleted.length > MAX_DELETED || !deleted.every(isRecordId)) return `deleted must be a list of at most ${MAX_DELETED} ids`;
  if (!isObj(days) || Object.keys(days).length > MAX_DAYS) return `days must be an object of at most ${MAX_DAYS} days`;
  const req: HealthUpload = { type, records, deleted, days };
  if (window !== undefined) {
    if (!isObj(window) || !isTime(window.from) || !(window.to === null || (isTime(window.to) && window.to >= window.from))) return "window must be {from, to}";
    req.window = { from: window.from, to: window.to };
  }
  return req;
}
