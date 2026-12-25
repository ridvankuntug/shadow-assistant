/**
 * Runtime configuration: repo-root `.env` + environment + services.yaml.
 * No personal path or address is ever hard-coded; everything comes from env.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HEALTH_INTERVAL_MS, DEFAULT_HEALTH_TIMEOUT_MS } from "./health.js";
import { DEFAULT_QUIET_HOURS, type QuietHours } from "./notifications.js";
import { DEFAULT_CONFIRM_TIMEOUT_MS } from "./permissions.js";
import { EMPTY_LEXICON, parsePronunciations, type Lexicon } from "./pronunciation.js";
import { parseRole, type CoreRole } from "./role.js";
import { loadRouterFile, type CompiledRouterConfig } from "./router-config.js";
import type { TierModels } from "./router.js";
import { findService, loadServicesFile, type ServiceDef, type ServicesConfig } from "./services.js";
import { DEFAULT_PUSH_GUARD, DEFAULT_VAULT_SYNC_MIN } from "./vault-sync.js";

/** Repo root: `core/src/..` or `core/dist/..` → two levels up from this module. */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** Core package root (holds prompts/). */
export const CORE_ROOT = fileURLToPath(new URL("../", import.meta.url));

export interface CoreConfig {
  host: string;
  port: number;
  /** Tier 2 model (CORE_MODEL_TIER2, else the pre-T7 CORE_MODEL, else sonnet). */
  model: string;
  /** Models per tier: CORE_MODEL_TIER1/2/3 (defaults haiku / CORE_MODEL or sonnet / opus). */
  models: TierModels;
  /** CORE_ROUTER=off: every turn on `model`, no tier 0, no escalation (pre-T7 behaviour). */
  routerEnabled: boolean;
  /** CORE_DAILY_BUDGET_USD (T73.1, default off): near this estimated cost per local day tier 3 is off (usage-budget.ts). */
  dailyBudgetUsd?: number;
  /** CORE_LIMIT_RETRY (T73.2, default on): requests at the usage limit wait for its reset (limit-retry.ts). */
  limitRetry: boolean;
  /** CORE_WAKE_CHECK (T42, default on): "Hey Shadow" turns without the phrase in their transcript are dropped (docs/20). */
  wakeCheck: boolean;
  /**
   * CORE_PC_LEARNING (T37, default off): learn phrasings that open an app, a game or a site on the PC (docs/11
   * "T37 / T17.11"). Off: nothing about the PC is observed, stored, matched or shown.
   */
  pcLearning: boolean;
  /** router.yaml (undefined when the router is off). */
  router?: CompiledRouterConfig;
  readOnly: boolean;
  confirmTimeoutMs: number;
  /** Service health polling: CORE_HEALTH_INTERVAL_MS (default 30 s) / CORE_HEALTH_TIMEOUT_MS (default 3 s). */
  healthIntervalMs: number;
  healthTimeoutMs: number;
  vaultDir?: string;
  /** The data folder, resolved by `resolveDataDir` (the rule in docs/05, "Data folder"). */
  dataDir: string;
  /** Which rule step chose `dataDir` (logged at startup). */
  dataDirSource: DataDirSource;
  /** Set when the backup script may resolve another folder (see `resolveDataDir`); logged at startup. */
  dataDirWarning?: string;
  services: ServicesConfig;
  whisper?: ServiceDef;
  tts?: ServiceDef;
  systemPromptFile: string;
  /** TTS pronunciation lexicon: SHADOW_PRONUNCIATIONS_FILE or repo-root pronunciations.yaml. */
  pronunciationsFile: string;
  /** Model sessions (docs/07 A1/A4); see .env.example. */
  agent: AgentConfig;
  /** Assistant memory and context compaction (docs/06); see .env.example. */
  memory: MemoryConfig;
  /**
   * CORE_DEV_DEVICES: device names (lower case, as from DEVICE_TOKEN_<NAME>)
   * that may use "Kuralı ekle" in the Development tab. Empty = nobody.
   */
  devDevices: string[];
  /**
   * CORE_PC_PERMISSION_DEVICES: device names (lower case, as from DEVICE_TOKEN_<NAME>)
   * that may switch rows on the İzinler page (docs/11 D3). Empty = nobody (fail closed).
   */
  pcPermissionDevices: string[];
  /** CORE_QUIET_HOURS (default 00:00-09:00; `off` = none): no urgent speech in this window (docs/09). */
  quietHours: QuietHours | null;
  /** Set when CORE_QUIET_HOURS was invalid and the default is used; the Core logs it at startup. */
  quietHoursWarning?: string;
  /**
   * CORE_REHEARSAL (T11.5, default off): the rehearsal Core next to the live one
   * (docs/13). On: the notification producers are not started and no urgent item
   * is spoken; the inbox itself keeps working. See `parseRehearsal`.
   */
  rehearsal: boolean;
  /** SHADOW_ROLE (T21.1, docs/13 §7.7): `dev` for the development Core, else `prod`. See `parseRole`. */
  role: CoreRole;
  /** Set when SHADOW_ROLE was invalid and `prod` is used; the Core logs it at startup. */
  roleWarning?: string;
  /** Vault sync of the Pi's clone (T18.3, docs/13 §7.3); see `parseVaultSync`. */
  vaultSync: VaultSyncConfig;
}

export interface VaultSyncConfig {
  /** CORE_VAULT_SYNC (default off): commit, pull and push the vault clone. Index.ts also checks the clone. */
  enabled: boolean;
  /** CORE_VAULT_SYNC_MIN (default 15, at most 1440): minutes between cycles (commit, pull, push). */
  intervalMs: number;
  /** CORE_VAULT_PUSH_GUARD (default /usr/local/lib/shadow-assistant/vault-push-guard): absolute path of the guard. */
  guard: string;
}

export interface MemoryConfig {
  /** CORE_MEMORY (default on); off = no extraction, memory block, brief, tools or frames. */
  enabled: boolean;
  /** CORE_MEMORY_MODEL (default haiku): extraction and compaction summary model. */
  model: string;
  /** CORE_MEMORY_IDLE_MIN (default 5): idle minutes before an extraction pass. */
  idleMin: number;
  /** CORE_MEMORY_EVERY_TURNS (default 10): model turns between passes. */
  everyTurns: number;
  /** CORE_MEMORY_MAX_RUNS_DAY (default 30): global daily cap of passes. */
  maxRunsDay: number;
  /** CORE_COMPACT_AT_TOKENS (default 50000; `off` = 0 = no compaction): context size that triggers compaction. */
  compactAtTokens: number;
}

export interface AgentConfig {
  /** CORE_AGENT_PERSISTENT (default on); off = a fresh query per turn (behaviour before 07). */
  persistent: boolean;
  /** CORE_AGENT_PREWARM (default on): start the device's session on `hello`. */
  prewarm: boolean;
  /** CORE_AGENT_IDLE_MIN (default 10): close a device's session after this many idle minutes. */
  idleMin: number;
  /** CORE_TURN_TIMEOUT_MS (default 120000): host-side limit per model attempt. */
  turnTimeoutMs: number;
  /** CORE_CONTINUITY_MIN (default 30): a device continues its conversation within this many minutes, also after a restart. */
  continuityMin: number;
}

/**
 * Loads `.env` (SHADOW_ENV_FILE or repo root) into process.env. Variables that
 * are already set in the real environment win over the file.
 */
export function loadDotEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.SHADOW_ENV_FILE || join(REPO_ROOT, ".env");
  if (!existsSync(file)) return undefined;
  process.loadEnvFile(file);
  return file;
}

function flag(v: string | undefined): boolean {
  return v !== undefined && /^(1|true|yes|on)$/i.test(v.trim());
}

/** Default on; `0|off|false|no` turns it off. */
function onByDefault(v: string | undefined): boolean {
  return !/^(0|off|false|no)$/i.test(v?.trim() ?? "");
}

/** Comma-separated device names, lower-cased like `DEVICE_TOKEN_<NAME>` names; blanks and repeats dropped. */
export function parseDeviceList(v: string | undefined): string[] {
  return [...new Set((v ?? "").split(",").map((x) => x.trim().toLowerCase()).filter((x) => x !== ""))];
}

const QUIET_HOURS_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

/**
 * CORE_QUIET_HOURS (T7.w.11.9): `HH:MM-HH:MM` in Core host local time, start
 * inclusive, end exclusive; the window may cross midnight (`22:00-07:00`).
 * Unset or blank → the default 00:00-09:00 (blank like every other empty
 * `.env.example` line); `off` / `0` / `false` / `no` / `none` → no quiet hours.
 * Anything else (bad format, hour > 23, minute > 59, start = end) → the default
 * plus a warning. Never throws: a typo must not stop the Core.
 */
export function parseQuietHours(v: string | undefined): { quietHours: QuietHours | null; warning?: string } {
  const s = v?.trim() ?? "";
  if (s === "") return { quietHours: DEFAULT_QUIET_HOURS };
  if (/^(0|off|false|no|none)$/i.test(s)) return { quietHours: null };
  const m = QUIET_HOURS_RE.exec(s);
  if (m) {
    const [sh = 99, sm = 99, eh = 99, em = 99] = m.slice(1, 5).map(Number);
    if (sh <= 23 && sm <= 59 && eh <= 23 && em <= 59 && sh * 60 + sm !== eh * 60 + em) {
      return { quietHours: { startMin: sh * 60 + sm, endMin: eh * 60 + em } };
    }
  }
  return { quietHours: DEFAULT_QUIET_HOURS, warning: "CORE_QUIET_HOURS is not HH:MM-HH:MM (or 'off'); using the default 00:00-09:00" };
}

/**
 * CORE_REHEARSAL (T11.5): strict on/off. Unset or blank = off (the existing
 * installs are unchanged); `1|true|yes|on` = on, `0|false|no|off` = off (any
 * case). Anything else throws: a typo must not silently turn the rehearsal off
 * and duplicate every notification next to the live Core.
 */
export function parseRehearsal(v: string | undefined): boolean {
  const s = v?.trim() ?? "";
  if (s === "" || /^(0|false|no|off)$/i.test(s)) return false;
  if (/^(1|true|yes|on)$/i.test(s)) return true;
  throw new Error("CORE_REHEARSAL must be on or off (1/0, true/false, yes/no)");
}

/**
 * CORE_VAULT_SYNC (T18.3): strict on/off like CORE_REHEARSAL; unset or blank =
 * off, so the PC Core (whose vault is the user's working copy) never commits
 * or pushes. A typo stops the Core rather than silently meaning "off".
 * CORE_VAULT_SYNC_MIN: 1..1440 minutes. CORE_VAULT_PUSH_GUARD: an absolute path.
 */
export function parseVaultSync(env: NodeJS.ProcessEnv): VaultSyncConfig {
  const s = env.CORE_VAULT_SYNC?.trim() ?? "";
  let enabled: boolean;
  if (s === "" || /^(0|false|no|off)$/i.test(s)) enabled = false;
  else if (/^(1|true|yes|on)$/i.test(s)) enabled = true;
  else throw new Error("CORE_VAULT_SYNC must be on or off (1/0, true/false, yes/no)");
  const min = positiveInt("CORE_VAULT_SYNC_MIN", env.CORE_VAULT_SYNC_MIN, DEFAULT_VAULT_SYNC_MIN);
  if (min > 1440) throw new Error("CORE_VAULT_SYNC_MIN must be at most 1440 (minutes)");
  const guard = env.CORE_VAULT_PUSH_GUARD?.trim() || DEFAULT_PUSH_GUARD;
  if (!isAbsolute(guard)) throw new Error("CORE_VAULT_PUSH_GUARD must be an absolute path");
  return { enabled, intervalMs: min * 60_000, guard };
}

function positiveInt(name: string, v: string | undefined, def: number): number {
  if (v === undefined || v.trim() === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

/** CORE_DAILY_BUDGET_USD: a positive amount ("1.5"); unset, blank or `off` / `0` = no threshold. Anything else stops the Core. */
export function parseDailyBudget(v: string | undefined): number | undefined {
  const s = v?.trim() ?? "";
  if (s === "" || /^(0|off|false|no)$/i.test(s)) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error("CORE_DAILY_BUDGET_USD must be a positive number (e.g. 1.5) or off");
  return n;
}

export type DataDirSource = "SHADOW_DATA_DIR" | "SHADOW_VAULT_DIR" | "default";

export interface DataDirResolution {
  /** SHADOW_VAULT_DIR when it names an existing folder (also the vault tool's root). */
  vaultDir: string | undefined;
  dataDir: string;
  dataDirSource: DataDirSource;
  dataDirWarning?: string;
}

/**
 * The data folder rule (T20.3). It is the one definition: `backup-data.ps1`
 * (`Resolve-ShadowDataDir` in deploy/backup/backup-common.ps1) mirrors it, so
 * that the script writes `backup/status.json` where the Core reads it; docs/05,
 * "Data folder", describes it. Change both and the doc together.
 *
 * `env` is the process environment after `loadDotEnv` (a variable that exists
 * in the real environment, even blank, wins over `.env`). Values are trimmed.
 * 1. SHADOW_DATA_DIR not blank: absolute → used as written; relative →
 *    against the repo root.
 * 2. Else `<SHADOW_VAULT_DIR>/.shadow-assistant` when SHADOW_VAULT_DIR names an
 *    existing folder at startup (a relative vault path is resolved against the
 *    working directory, which the tray and run-core.ps1 set to the repo root).
 * 3. Else `<repo root>/.shadow-assistant`.
 * No `~` or `%VAR%` expansion: such a value is a relative path.
 *
 * `dataDirWarning`: a value whose folder depends on the process rather than
 * on the repo root, so the script may resolve another folder and write the
 * status where the Core does not read it: a relative SHADOW_VAULT_DIR while the
 * working directory is not the repo root (step 2), or on Windows a
 * drive-relative (`D:data`) or root-relative (`\data`) path in the step used.
 *
 * `cwd` is for tests; by default the vault path is resolved exactly as before
 * T20.3 (`resolve(value)`, which also honours Windows' per-drive directories).
 */
export function resolveDataDir(env: NodeJS.ProcessEnv, repoRoot: string = REPO_ROOT, cwd?: string): DataDirResolution {
  let vaultDir: string | undefined;
  const vaultRaw = env.SHADOW_VAULT_DIR?.trim();
  if (vaultRaw) {
    const v = cwd === undefined ? resolve(vaultRaw) : resolve(cwd, vaultRaw);
    if (existsSync(v) && statSync(v).isDirectory()) vaultDir = v;
  }
  const dataRaw = env.SHADOW_DATA_DIR?.trim();
  if (dataRaw) {
    const warning = driveDependent(dataRaw) ? ambiguousWarning("SHADOW_DATA_DIR") : undefined;
    return {
      vaultDir,
      dataDir: isAbsolute(dataRaw) ? dataRaw : resolve(repoRoot, dataRaw),
      dataDirSource: "SHADOW_DATA_DIR",
      ...(warning ? { dataDirWarning: warning } : {}),
    };
  }
  let warning: string | undefined;
  if (vaultRaw && driveDependent(vaultRaw)) warning = ambiguousWarning("SHADOW_VAULT_DIR");
  else if (vaultRaw && !isAbsolute(vaultRaw) && !samePath(cwd ?? process.cwd(), repoRoot)) {
    warning =
      'SHADOW_VAULT_DIR is a relative path and the working directory is not the repo root: the backup script resolves it against the repo root and may back up another folder; use an absolute path (docs/05, "Data folder")';
  }
  return {
    vaultDir,
    dataDir: join(vaultDir ?? repoRoot, ".shadow-assistant"),
    dataDirSource: vaultDir ? "SHADOW_VAULT_DIR" : "default",
    ...(warning ? { dataDirWarning: warning } : {}),
  };
}

/** Windows only: `D:data` (drive-relative) or `\data` (root-relative, not UNC). */
function driveDependent(p: string): boolean {
  return process.platform === "win32" && /^(?:[A-Za-z]:(?![\\/])|[\\/](?![\\/]))/.test(p);
}

function ambiguousWarning(name: string): string {
  return `${name} is a drive-relative or root-relative path: its folder depends on the process's drive, so the backup script may resolve another folder; use an absolute path (docs/05, "Data folder")`;
}

/** Same folder after resolving; case-insensitive on Windows. */
function samePath(a: string, b: string): boolean {
  const x = resolve(a);
  const y = resolve(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CoreConfig {
  const port = positiveInt("CORE_PORT", env.CORE_PORT, 8700);
  if (port > 65535) throw new Error("CORE_PORT must be <= 65535");

  const { vaultDir, dataDir, dataDirSource, dataDirWarning } = resolveDataDir(env);

  const servicesFile = env.SHADOW_SERVICES_FILE || join(REPO_ROOT, "services.yaml");
  const services = loadServicesFile(servicesFile, env);

  const routerEnabled = !/^(0|off|false|no)$/i.test(env.CORE_ROUTER?.trim() ?? "");
  const routerFile = env.SHADOW_ROUTER_FILE || join(REPO_ROOT, "router.yaml");
  const router = routerEnabled ? loadRouterFile(routerFile) : undefined;
  const model = env.CORE_MODEL_TIER2?.trim() || env.CORE_MODEL?.trim() || "sonnet";
  const models: TierModels = {
    1: env.CORE_MODEL_TIER1?.trim() || "haiku",
    2: model,
    3: env.CORE_MODEL_TIER3?.trim() || "opus",
  };
  const parsedQuiet = parseQuietHours(env.CORE_QUIET_HOURS);
  const quiet = { quietHours: parsedQuiet.quietHours, ...(parsedQuiet.warning ? { quietHoursWarning: parsedQuiet.warning } : {}) };
  const parsedRole = parseRole(env.SHADOW_ROLE);
  const dailyBudgetUsd = parseDailyBudget(env.CORE_DAILY_BUDGET_USD);

  return {
    host: env.CORE_HOST?.trim() || "127.0.0.1",
    port,
    model,
    models,
    routerEnabled,
    ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
    limitRetry: onByDefault(env.CORE_LIMIT_RETRY),
    wakeCheck: onByDefault(env.CORE_WAKE_CHECK),
    pcLearning: flag(env.CORE_PC_LEARNING),
    router,
    readOnly: flag(env.CORE_READ_ONLY),
    confirmTimeoutMs: positiveInt("CORE_CONFIRM_TIMEOUT_MS", env.CORE_CONFIRM_TIMEOUT_MS, DEFAULT_CONFIRM_TIMEOUT_MS),
    healthIntervalMs: positiveInt("CORE_HEALTH_INTERVAL_MS", env.CORE_HEALTH_INTERVAL_MS, DEFAULT_HEALTH_INTERVAL_MS),
    healthTimeoutMs: positiveInt("CORE_HEALTH_TIMEOUT_MS", env.CORE_HEALTH_TIMEOUT_MS, DEFAULT_HEALTH_TIMEOUT_MS),
    vaultDir,
    dataDir,
    dataDirSource,
    ...(dataDirWarning ? { dataDirWarning } : {}),
    services,
    whisper: findService(services, "whisper-svc"),
    tts: findService(services, "tts-svc"),
    systemPromptFile: join(CORE_ROOT, "prompts", "system.md"),
    pronunciationsFile: env.SHADOW_PRONUNCIATIONS_FILE || join(REPO_ROOT, "pronunciations.yaml"),
    agent: {
      persistent: onByDefault(env.CORE_AGENT_PERSISTENT),
      prewarm: onByDefault(env.CORE_AGENT_PREWARM),
      idleMin: positiveInt("CORE_AGENT_IDLE_MIN", env.CORE_AGENT_IDLE_MIN, 10),
      turnTimeoutMs: positiveInt("CORE_TURN_TIMEOUT_MS", env.CORE_TURN_TIMEOUT_MS, 120_000),
      continuityMin: positiveInt("CORE_CONTINUITY_MIN", env.CORE_CONTINUITY_MIN, 30),
    },
    memory: {
      enabled: onByDefault(env.CORE_MEMORY),
      model: env.CORE_MEMORY_MODEL?.trim() || "haiku",
      idleMin: positiveInt("CORE_MEMORY_IDLE_MIN", env.CORE_MEMORY_IDLE_MIN, 5),
      everyTurns: positiveInt("CORE_MEMORY_EVERY_TURNS", env.CORE_MEMORY_EVERY_TURNS, 10),
      maxRunsDay: positiveInt("CORE_MEMORY_MAX_RUNS_DAY", env.CORE_MEMORY_MAX_RUNS_DAY, 30),
      compactAtTokens: /^(0|off|false|no)$/i.test(env.CORE_COMPACT_AT_TOKENS?.trim() ?? "")
        ? 0
        : positiveInt("CORE_COMPACT_AT_TOKENS", env.CORE_COMPACT_AT_TOKENS, 50_000),
    },
    devDevices: parseDeviceList(env.CORE_DEV_DEVICES),
    pcPermissionDevices: parseDeviceList(env.CORE_PC_PERMISSION_DEVICES),
    ...quiet,
    rehearsal: parseRehearsal(env.CORE_REHEARSAL),
    role: parsedRole.role,
    ...(parsedRole.warning ? { roleWarning: parsedRole.warning } : {}),
    vaultSync: parseVaultSync(env),
  };
}

/**
 * Loads the TTS pronunciation lexicon. Never throws: a missing file is an
 * empty lexicon (no warning); an unreadable or invalid file is an empty
 * lexicon plus a warning; bad single entries are dropped with a warning.
 */
export function loadPronunciationsFile(path: string): { lexicon: Lexicon; warnings: string[]; found: boolean } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { lexicon: EMPTY_LEXICON, warnings: [], found: false };
    return { lexicon: EMPTY_LEXICON, warnings: [`cannot read ${path}: ${code ?? "error"}; lexicon disabled`], found: false };
  }
  try {
    return { ...parsePronunciations(text), found: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "invalid file";
    return { lexicon: EMPTY_LEXICON, warnings: [`${msg}; lexicon disabled`], found: true };
  }
}
