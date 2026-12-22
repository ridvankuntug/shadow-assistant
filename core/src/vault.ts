/**
 * Read-only access to selected notes of the Shadow vault, exposed to the model
 * through the Core MCP gateway (`shadow-vault`: `list_notes`, `read_note`).
 *
 * Guarantees (enforced on the resolved real path, so symlinks cannot escape):
 *   - only paths inside SHADOW_VAULT_DIR
 *   - only `.md` files matching the configured allowlist globs
 *   - never a `Private` path segment (any case, any depth) or a dot-segment
 *     (`.git`, `.obsidian`, `.shadow-assistant`, …)
 *   - at most `maxBytes` bytes are returned per note
 */
import { open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { EXTERNAL_SOURCES, externalText } from "./external-text.js";
import { matchGlob } from "./glob.js";
import type { LocalTool } from "./mcp-gateway.js";
import type { SyncReport } from "./vault-sync.js";

export const DEFAULT_MAX_BYTES = 64 * 1024;
const MAX_LIST_ENTRIES = 300;
const MAX_WALK_ENTRIES = 20_000;

export class VaultAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultAccessError";
  }
}

export interface VaultOptions {
  root: string;
  allow: readonly string[];
  maxBytes?: number;
}

function toPosix(p: string): string {
  return p.split(sep).join("/").replace(/\\/g, "/");
}

const ignoreCase = process.platform === "win32" || process.platform === "darwin";

/** Segment-level checks shared by request paths and resolved paths. */
function forbiddenSegment(rel: string): string | null {
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return "invalid path segment";
    if (seg.startsWith(".")) return "hidden files and folders are not readable";
    // ':' would address an NTFS alternate data stream (a.txt:x.md) or a drive.
    if (seg.includes(":")) return "invalid character in path";
    if (seg.toLowerCase() === "private") return "Private notes are never readable";
  }
  return null;
}

export class VaultReader {
  readonly maxBytes: number;
  private realRoot: Promise<string> | undefined;

  constructor(private readonly opts: VaultOptions) {
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  private root(): Promise<string> {
    this.realRoot ??= realpath(this.opts.root);
    return this.realRoot;
  }

  isAllowed(rel: string): boolean {
    return this.opts.allow.some((g) => matchGlob(g, rel, ignoreCase));
  }

  /** Validates a model-supplied path and returns the vault-relative real path. */
  async resolve(requested: string): Promise<{ abs: string; rel: string }> {
    if (typeof requested !== "string" || requested.trim() === "" || requested.includes("\0")) {
      throw new VaultAccessError("path is required");
    }
    const cleaned = requested.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
    if (isAbsolute(cleaned) || cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) {
      throw new VaultAccessError("path must be relative to the vault");
    }
    const bad = forbiddenSegment(cleaned);
    if (bad) throw new VaultAccessError(bad);
    if (!cleaned.toLowerCase().endsWith(".md")) throw new VaultAccessError("only .md notes are readable");
    if (!this.isAllowed(cleaned)) throw new VaultAccessError("note is outside the allowed folders");

    const root = await this.root();
    let real: string;
    try {
      real = await realpath(join(root, cleaned));
    } catch {
      throw new VaultAccessError("note not found");
    }
    const relReal = relative(root, real);
    if (relReal === "" || relReal.startsWith("..") || isAbsolute(relReal)) {
      throw new VaultAccessError("path escapes the vault");
    }
    const relPosix = toPosix(relReal);
    // Re-check on the resolved path: a symlink inside an allowed folder must
    // not lead to Private/, a dot-folder or a non-allowed note.
    const badReal = forbiddenSegment(relPosix);
    if (badReal) throw new VaultAccessError(badReal);
    if (!relPosix.toLowerCase().endsWith(".md") || !this.isAllowed(relPosix)) {
      throw new VaultAccessError("note is outside the allowed folders");
    }
    return { abs: real, rel: relPosix };
  }

  async read(requested: string): Promise<{ path: string; text: string; truncated: boolean; size: number }> {
    const { abs, rel } = await this.resolve(requested);
    const st = await stat(abs);
    if (!st.isFile()) throw new VaultAccessError("not a file");
    const fh = await open(abs, "r");
    try {
      const len = Math.min(st.size, this.maxBytes);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      let text = buf.subarray(0, bytesRead).toString("utf8");
      const truncated = st.size > this.maxBytes;
      // Drop a possibly cut multi-byte character at the end.
      if (truncated) text = text.replace(/�+$/, "");
      return { path: rel, text, truncated, size: st.size };
    } finally {
      await fh.close();
    }
  }

  /** Lists allowed notes, optionally below `folder`. Does not follow symlinks. */
  async list(folder?: string): Promise<{ notes: string[]; truncated: boolean }> {
    let prefix = "";
    if (folder !== undefined && folder.trim() !== "") {
      prefix = folder.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
      if (isAbsolute(prefix) || /^[A-Za-z]:/.test(prefix)) throw new VaultAccessError("folder must be relative");
      const bad = forbiddenSegment(prefix);
      if (bad) throw new VaultAccessError(bad);
    }
    const root = await this.root();
    const notes: string[] = [];
    let visited = 0;
    let truncated = false;

    const starts = new Set<string>();
    for (const g of this.opts.allow) {
      // Walk only from the literal prefix of each glob.
      const literal: string[] = [];
      for (const seg of g.split("/")) {
        if (/[*?]/.test(seg)) break;
        literal.push(seg);
      }
      if (literal.length === g.split("/").length) literal.pop(); // exact file
      starts.add(literal.join("/"));
    }

    const walk = async (relDir: string): Promise<void> => {
      if (truncated) return;
      let entries;
      try {
        entries = await readdir(relDir ? join(root, relDir) : root, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (++visited > MAX_WALK_ENTRIES || notes.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          return;
        }
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (e.isSymbolicLink() || forbiddenSegment(rel)) continue;
        if (e.isDirectory()) await walk(rel);
        else if (e.isFile() && e.name.toLowerCase().endsWith(".md") && this.isAllowed(rel)) {
          if (!prefix || rel === prefix || rel.startsWith(`${prefix}/`)) notes.push(rel);
        }
      }
    };

    const seen = new Set<string>();
    for (const s of [...starts].sort()) {
      // Skip starts nested in an already walked start.
      if ([...seen].some((p) => p === "" || s === p || s.startsWith(`${p}/`))) continue;
      if (s !== "" && forbiddenSegment(s)) continue;
      // The start folder must not be (or sit below) a symlink/junction: its
      // resolved path has to equal the requested one.
      if (s !== "") {
        let real: string;
        try {
          real = await realpath(join(root, s));
        } catch {
          continue;
        }
        const relReal = toPosix(relative(root, real));
        if (ignoreCase ? relReal.toLowerCase() !== s.toLowerCase() : relReal !== s) continue;
      }
      seen.add(s);
      await walk(s);
    }
    notes.sort();
    return { notes, truncated };
  }
}

export const VAULT_SERVER_NAME = "shadow-vault";

/** Longest wait of `vault_refresh` for the pull; the pull itself goes on after it. */
export const VAULT_REFRESH_WAIT_MS = 45_000;

/** What `vault_refresh` needs from the sync (vault-sync.ts `VaultSync.refresh`). */
export interface VaultRefresher {
  refresh(): Promise<SyncReport>;
}

/** The Turkish answer of `vault_refresh` for a finished refresh. */
export function refreshText(r: SyncReport): { text: string; isError: boolean } {
  if (r.error !== undefined) {
    return { text: "Vault şu an güncellenemedi (ağ ya da git hatası); bir sonraki eşitlemede yeniden denenecek.", isError: true };
  }
  if (r.pulled === "none") return { text: "Vault zaten güncel.", isError: false };
  const kept = r.conflicts.length;
  return {
    text:
      kept > 0
        ? `Vault güncellendi. ${kept} notta kullanıcının sürümü korundu; asistanın sürümü yanına '.assistant-<tarih>.md' dosyası olarak yazıldı.`
        : "Vault güncellendi.",
    isError: false,
  };
}

/**
 * The vault's tools for the gateway (`kind: local` source). `refresher` (the
 * Pi's vault sync, T18.3) adds `vault_refresh`: a pull now ("hafızanı
 * güncelle"); without the sync (the PC) the tool does not exist.
 */
export function vaultTools(reader: VaultReader, refresher?: VaultRefresher, waitMs = VAULT_REFRESH_WAIT_MS): LocalTool[] {
  const refresh: LocalTool[] = refresher
    ? [
        {
          name: "vault_refresh",
          description:
            "Vault'taki notların Pi'deki kopyasını hemen günceller (kullanıcının PC'de yaptığı değişiklikleri çeker). " +
            "Kullanıcı 'hafızanı güncelle', 'notlarını güncelle', 'vault'u yenile' dediğinde kullan.",
          shape: {},
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
          handler: async () => {
            let timer: NodeJS.Timeout | undefined;
            const late = new Promise<"late">((res) => {
              timer = setTimeout(() => res("late"), waitMs);
            });
            try {
              const r = await Promise.race([refresher.refresh(), late]);
              if (r === "late") return { text: "Güncelleme sürüyor; birazdan tamamlanır.", isError: false };
              return refreshText(r);
            } finally {
              clearTimeout(timer);
            }
          },
        },
      ]
    : [];
  return [
    {
      name: "list_notes",
      description: "Shadow vault'unda okunmasına izin verilen notları listeler (salt okuma).",
      shape: { folder: z.string().max(300).optional().describe("İsteğe bağlı alt klasör, vault köküne göre") },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        try {
          const { notes, truncated } = await reader.list(args.folder as string | undefined);
          const body = notes.length > 0 ? externalText(EXTERNAL_SOURCES.vault, notes.join("\n")) : "(izinli not yok)";
          return { text: truncated ? `${body}\n(liste kısaltıldı)` : body, isError: false };
        } catch (err) {
          return { text: err instanceof VaultAccessError ? err.message : "listing failed", isError: true };
        }
      },
    },
    {
      name: "read_note",
      description: "Shadow vault'undan izinli bir notu okur (salt okuma, boyut sınırlı).",
      shape: { path: z.string().min(1).max(500).describe("Notun vault köküne göre yolu, ör. knowledge/konu.md") },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        try {
          const r = await reader.read(args.path as string);
          const tail = r.truncated ? `\n\n[not ${reader.maxBytes} bayttan sonra kesildi]` : "";
          return { text: `${externalText(EXTERNAL_SOURCES.vault, `# ${r.path}\n\n${r.text}`)}${tail}`, isError: false };
        } catch (err) {
          return { text: err instanceof VaultAccessError ? err.message : "read failed", isError: true };
        }
      },
    },
    ...refresh,
  ];
}
