/**
 * "Hey Shadow" (T42, docs/20-wake-word.md): the user's recordings, the personal head and the installed model
 * (`wakeword-model.ts`).
 *
 * `<state dir>/wakeword/recordings/<id>.wav`, `head.json` and `settings.json` next to it. The Core never listens and
 * never trains: a client records, trains the head in the page and stores both here, so every device uses the same.
 *
 * The recordings are the user's voice: no content and no name is logged, and they leave the Core only to an
 * authenticated client that asks for one. The whole data folder is in the encrypted backup, so they are too; the
 * total is small for that reason.
 *
 * The list is the folder itself: an id holds the kind and the time, the length comes from the file size (every
 * file is written here with the same header).
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isAtomicTempName, readJsonOrQuarantine, writeFileAtomic } from "./atomic-file.js";
import { assertDataWrite } from "./dev-writes.js";
import { isWakewordHead, WAKEWORD_ID_RE, type WakewordHead, type WakewordKind, type WakewordRecording } from "./protocol.js";
import { fold } from "./turkish.js";
import { loadWakewordModel, WAKEWORD_MODEL_DIR, type LoadedWakewordModel } from "./wakeword-model.js";

export const WAKEWORD_DIR = "wakeword";
export const WAKEWORD_HEAD_FILE = "head.json";
export const WAKEWORD_SETTINGS_FILE = "settings.json";
const RECORDINGS_DIR = "recordings";

export const WAKEWORD_RATE = 16_000;
export const MAX_WAKEWORD_RECORDINGS = 300;
export const MIN_WAKEWORD_MS = 300;
export const MAX_WAKEWORD_MS = 180_000;
/** All recordings together, about 21 minutes. */
export const MAX_WAKEWORD_TOTAL_BYTES = 40 * 1024 * 1024;

const HEADER_BYTES = 44;
const BYTES_PER_MS = (WAKEWORD_RATE * 2) / 1000;

export type WakewordCode = "bad_request" | "unknown_item" | "internal";

/** A refused change; `message` is English and holds nothing of the recording. */
export class WakewordError extends Error {
  constructor(
    readonly code: WakewordCode,
    message: string,
  ) {
    super(message);
    this.name = "WakewordError";
  }
}

/** The PCM bytes of a 16 kHz mono 16-bit WAV; undefined for anything else. */
export function wavPcm(file: Buffer): Buffer | undefined {
  if (file.length < 12 || file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 12) !== "WAVE") return undefined;
  let format = false;
  for (let at = 12; at + 8 <= file.length; ) {
    const name = file.toString("latin1", at, at + 4);
    const size = file.readUInt32LE(at + 4);
    const body = at + 8;
    if (name === "fmt ") {
      if (size < 16 || body + 16 > file.length) return undefined;
      format =
        file.readUInt16LE(body) === 1 &&
        file.readUInt16LE(body + 2) === 1 &&
        file.readUInt32LE(body + 4) === WAKEWORD_RATE &&
        file.readUInt16LE(body + 14) === 16;
    } else if (name === "data") {
      const pcm = file.subarray(body, Math.min(body + size, file.length));
      return format ? pcm.subarray(0, pcm.length - (pcm.length % 2)) : undefined;
    }
    at = body + size + (size % 2);
  }
  return undefined;
}

function wavFile(pcm: Buffer): Buffer {
  const h = Buffer.alloc(HEADER_BYTES);
  h.write("RIFF", 0, "latin1");
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8, "latin1");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(WAKEWORD_RATE, 24);
  h.writeUInt32LE(WAKEWORD_RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "latin1");
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

interface HeadFile {
  version: 1;
  head: WakewordHead;
}

function parseHeadFile(v: unknown): HeadFile | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as { version?: unknown; head?: unknown };
  return o.version === 1 && isWakewordHead(o.head) ? { version: 1, head: o.head } : undefined;
}

/** Settings of all devices, apart from the head: that one comes and goes with the training. */
interface SettingsFile {
  version: 1;
  whileSpeaking: boolean;
}

function parseSettingsFile(v: unknown): SettingsFile | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as { version?: unknown; whileSpeaking?: unknown };
  return o.version === 1 && typeof o.whileSpeaking === "boolean" ? { version: 1, whileSpeaking: o.whileSpeaking } : undefined;
}

type Stored = WakewordRecording & { bytes: number };

export class WakewordStore {
  private readonly dir: string;
  private readonly headFile: string;
  private readonly settingsFile: string;
  private current: WakewordHead | null = null;
  private speaking = true;
  private installed: LoadedWakewordModel | null = null;
  private readonly listeners = new Set<() => void>();
  /** Changes run one after another, so the limits hold. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: { dir: string; log: (msg: string) => void; info?: (msg: string) => void; now?: () => number }) {
    this.dir = join(o.dir, RECORDINGS_DIR);
    this.headFile = join(o.dir, WAKEWORD_HEAD_FILE);
    this.settingsFile = join(o.dir, WAKEWORD_SETTINGS_FILE);
  }

  /** Reads the model, the head and the settings; what cannot be read counts as none (without a head the clients use the model's own). */
  async load(): Promise<void> {
    this.installed = await loadWakewordModel(join(this.o.dir, WAKEWORD_MODEL_DIR), { info: this.o.info ?? (() => {}), warn: this.o.log });
    try {
      const file = await readJsonOrQuarantine(this.headFile, parseHeadFile, {
        onQuarantine: () => this.o.log("[shadow-core] wake word: the personal head was invalid and is not used"),
      });
      this.current = file?.head ?? null;
    } catch (err) {
      this.o.log(`[shadow-core] wake word: the personal head could not be read: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
    }
    try {
      const file = await readJsonOrQuarantine(this.settingsFile, parseSettingsFile, {
        onQuarantine: () => this.o.log("[shadow-core] wake word: the settings were invalid and are not used"),
      });
      this.speaking = file?.whileSpeaking ?? true;
    } catch (err) {
      this.o.log(`[shadow-core] wake word: the settings could not be read: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
    }
  }

  get head(): WakewordHead | null {
    return this.current;
  }

  /** Whether the devices listen also while Shadow speaks; on until it is switched off. */
  get whileSpeaking(): boolean {
    return this.speaking;
  }

  /** As it was when the Core started; null: none. */
  get model(): LoadedWakewordModel | null {
    return this.installed;
  }

  /** Called when the head or `whileSpeaking` has changed. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Newest first. */
  async list(): Promise<WakewordRecording[]> {
    return (await this.stored()).map(({ recordingId, kind, durationMs, addedAt }) => ({ recordingId, kind, durationMs, addedAt }));
  }

  private async stored(): Promise<Stored[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: Stored[] = [];
    for (const name of names) {
      const recordingId = name.endsWith(".wav") ? name.slice(0, -4) : "";
      const m = WAKEWORD_ID_RE.exec(recordingId);
      if (!m) continue;
      const bytes = (await stat(join(this.dir, name)).catch(() => undefined))?.size;
      if (bytes === undefined) continue; // deleted meanwhile
      out.push({
        recordingId,
        kind: m[1] === "p" ? "phrase" : "other",
        durationMs: Math.round(Math.max(0, bytes - HEADER_BYTES) / BYTES_PER_MS),
        addedAt: parseInt(m[2] as string, 36),
        bytes,
      });
    }
    return out.sort((a, b) => b.addedAt - a.addedAt || (a.recordingId < b.recordingId ? 1 : -1));
  }

  /** Stores one 16 kHz mono 16-bit WAV. Throws `WakewordError` when it is something else or a limit is reached. */
  add(kind: WakewordKind, file: Buffer): Promise<string> {
    return this.exclusive(async () => {
      const pcm = wavPcm(file);
      if (!pcm) throw new WakewordError("bad_request", "the recording must be a 16 kHz mono 16-bit WAV");
      const ms = pcm.length / BYTES_PER_MS;
      if (ms < MIN_WAKEWORD_MS || ms > MAX_WAKEWORD_MS) {
        throw new WakewordError("bad_request", `a recording must be ${MIN_WAKEWORD_MS / 1000} to ${MAX_WAKEWORD_MS / 1000} seconds long`);
      }
      const all = await this.stored();
      const total = all.reduce((n, r) => n + r.bytes, 0);
      if (all.length >= MAX_WAKEWORD_RECORDINGS || total + pcm.length + HEADER_BYTES > MAX_WAKEWORD_TOTAL_BYTES) {
        throw new WakewordError("bad_request", "there is no room for more recordings");
      }
      const id = `${kind === "phrase" ? "p" : "n"}-${(this.o.now ?? Date.now)().toString(36)}-${randomBytes(4).toString("hex")}`;
      await mkdir(this.dir, { recursive: true });
      await writeFileAtomic(this.path(id), wavFile(pcm));
      return id;
    });
  }

  /** The WAV file; undefined for an unknown id. */
  async get(id: string): Promise<Buffer | undefined> {
    if (!WAKEWORD_ID_RE.test(id)) return undefined;
    try {
      return await readFile(this.path(id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  /** One already gone is what was wanted. */
  delete(id: string): Promise<void> {
    return this.exclusive(async () => {
      if (!WAKEWORD_ID_RE.test(id)) throw new WakewordError("unknown_item", "no such recording");
      await this.remove(`${id}.wav`);
    });
  }

  /** Deletes every recording and the head made from them, also leftovers of a write that a crash cut. */
  clear(): Promise<void> {
    return this.exclusive(async () => {
      for (const name of await readdir(this.dir).catch(() => [] as string[])) {
        if ((name.endsWith(".wav") && WAKEWORD_ID_RE.test(name.slice(0, -4))) || isAtomicTempName(name)) await this.remove(name);
      }
      await this.writeHead(null);
    });
  }

  /** Stores the head instead of the last one; null = back to the model's own. */
  setHead(head: WakewordHead | null): Promise<void> {
    return this.exclusive(() => this.writeHead(head));
  }

  private async writeHead(head: WakewordHead | null): Promise<void> {
    if (head) await writeFileAtomic(this.headFile, `${JSON.stringify({ version: 1, head } satisfies HeadFile)}\n`);
    else {
      assertDataWrite(this.headFile);
      await unlink(this.headFile).catch(ignoreMissing);
    }
    if (!head && !this.current) return;
    this.current = head;
    this.tell();
  }

  setWhileSpeaking(on: boolean): Promise<void> {
    return this.exclusive(async () => {
      if (on === this.speaking) return;
      await writeFileAtomic(this.settingsFile, `${JSON.stringify({ version: 1, whileSpeaking: on } satisfies SettingsFile)}\n`);
      this.speaking = on;
      this.tell();
    });
  }

  private tell(): void {
    for (const l of [...this.listeners]) l();
  }

  private path(id: string): string {
    return join(this.dir, `${id}.wav`);
  }

  private async remove(name: string): Promise<void> {
    const path = join(this.dir, name);
    assertDataWrite(path);
    await unlink(path).catch(ignoreMissing);
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run);
    this.chain = next.catch(() => {});
    return next;
  }
}

function ignoreMissing(err: NodeJS.ErrnoException): void {
  if (err.code !== "ENOENT") throw err;
}

/** "Shadow" as speech to text writes it behind a greeting, folded: shadow(s), sado, sadov, schado, sadolu, sadog, sato. */
const NAME_RE = /^(?:(?:sch?|sh?|ch?|j)[ae]d+o\p{L}{0,4}|sc?h?at+o[wvfu]?)$/u;
/** The name alone, without a greeting: only close spellings ("Shadow'un sesi" and "Şadoya" are something else). */
const BARE_RE = /^(?:sch|sh|s)ad+o[wvfugh]?$/u;
const GREETING_RE = /^(?:he+y+|ha+y+|hei|hej|e+y+|ay|he|hi)$/u;
const JOINED_RE = /^(?:he+y|hay|hei|ey|he)(\p{L}+)$/u;
/** Words before the phrase in a recording that begins before it. */
const MAX_STRAY = 2;
/** What separates the phrase from the command. Never a sign that belongs to it ("%50", "-5"). */
const SEPARATORS_RE = /^["”’»]?(?:[\s,.;:!?…]|[-–—](?=\s))*/u;

type Word = { text: string; end: number };

function words(text: string): Word[] {
  // With an apostrophe suffix ("Şadov'u"); only the first few matter.
  const out: Word[] = [];
  for (const m of text.matchAll(/([\p{L}\p{N}]+)(?:['’‘]\p{L}+)?/gu)) {
    out.push({ text: fold((m[1] as string).toLocaleLowerCase("tr-TR").replace(/i̇/g, "i")), end: m.index + m[0].length });
    if (out.length > MAX_STRAY + 2) break;
  }
  return out;
}

/** Where the greeted phrase ends when it begins at word `i`, else undefined. */
function phraseEnd(w: readonly Word[], i: number): number | undefined {
  const [a, b] = [w[i], w[i + 1]];
  if (!a) return undefined;
  if (b && GREETING_RE.test(a.text) && NAME_RE.test(b.text)) return b.end;
  const joined = JOINED_RE.exec(a.text)?.[1];
  return joined !== undefined && NAME_RE.test(joined) ? a.end : undefined;
}

/**
 * The transcript of a wake turn (T42) without a "Hey Shadow" near its beginning; "" when nothing else was said. The
 * clients record from the detection on, so it is there only when it was said again, or from an older client. A bare
 * "Shadow" is taken away only at the very beginning, and once: the next one belongs to the command ("Hey Shadow, Shadow
 * Fight oyununu aç").
 */
export function withoutPhrase(text: string): string {
  let rest = text.normalize("NFC").trim();
  const w = words(rest);
  const cut = (end: number) => {
    rest = rest.slice(end);
    rest = rest.slice(SEPARATORS_RE.exec(rest)?.[0].length ?? 0).trim();
  };
  let heard = false;
  for (let i = 0; i <= MAX_STRAY && !heard; i++) {
    const end = phraseEnd(w, i);
    if (end === undefined) continue;
    heard = true;
    cut(end);
  }
  const first = w[0];
  if (!heard && first && BARE_RE.test(first.text) && !/^[^\s]*['’‘]\p{L}/u.test(rest)) {
    heard = true;
    cut(first.end);
  }
  if (!heard) return w.length === 1 && first && GREETING_RE.test(first.text) ? "" : rest;
  // Said twice when the first one seemed unheard.
  for (let end = phraseEnd(words(rest), 0); end !== undefined; end = phraseEnd(words(rest), 0)) cut(end);
  return rest;
}
