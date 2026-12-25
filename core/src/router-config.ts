/**
 * router.yaml: loader, validation (zod) and pattern compiler.
 *
 * Pattern syntax (one pattern = one whole utterance, matched after Turkish
 * normalization, see turkish.ts — case, punctuation, Turkish letters and
 * filler words do not matter):
 *
 *   word        literal word ("aç" also matches "ac")
 *   word*       word prefix ("plan*" matches "planı", "planla")
 *   {a|b c|}    alternatives; an alternative may hold several words; an empty
 *               alternative makes the group optional
 *   {@name}     the alternatives listed under `groups.name` (may be mixed
 *               with literal ones: `{@open|çalıştır|}`)
 *   <ad>        the device / place name: 1..direct.max_name_words words
 *   <hedef>     a PC target (`pc_open` / `pc_focus` rules only, docs/11 D7): captured like
 *               <ad>, but the rule matches only when the router's PC claim
 *               finds exactly one permission row (on or off) for it; otherwise
 *               the next rule is tried (T36)
 *   <sayi>      a number of 1..3 digits (light-set rules: brightness 0..100;
 *               `pc_volume` `op: set` rules: the percent 0..100, T77;
 *               "%50" / "yüzde 50" / "50'ye" all normalize to "… 50")
 *   *           any number of words (also none)
 *
 * Rules are tried in file order; the first matching pattern wins.
 *
 * PC rules (T36, docs/11 D7): `service: shadow-pc` with one of PC_RULE_TOOLS;
 * no `reply`, `domains`, `keywords` or `permission` (the PC tool gives its own
 * answer and its code-fixed level). They run through the same PC flow as a
 * model call (pc/direct.ts). `pc_media` / `pc_volume` rules (T77) name their
 * fixed `op`; a `pc_volume` `op: set` rule takes the percent from `<sayi>` (and
 * only it has one); the plan carries both as `pcArgs`. Waking the PC (T36.1) is the one rule of
 * `service: shadow-wake` (`tool: pc_wake`), with the same restrictions: that
 * tool lives outside `shadow-pc` because it must work while the PC is off.
 *
 * Weather rules (T43.2, docs/16 D6): `service: shadow-weather`, `tool: weather`,
 * with the tool's arguments `when` (default `now`) and `rain` (default false);
 * the same restrictions as PC rules (no `reply` etc.: the tool's text is the
 * answer) and no slot in the patterns.
 *
 * Clock rules (T89): `service: shadow-clock`, `tool: clock` and `ask` (`time` |
 * `weekday` | `date`), nothing else and no slot; answered by the session from
 * the Core's clock (clock.ts), nothing is called.
 *
 * Learned rules (T7.w.2, docs/08): the `learning` block and its code ceilings
 * (LEARNABLE_TOOLS / LEARNABLE_DOMAINS / NEVER_LEARNABLE_DOMAINS) live here
 * too, and a learned rule's token array is compiled with the same
 * `compilePattern()` and captured by the same matcher as a static rule.
 *
 * Learned PC rules (T37, docs/11 "T37 / T17.11"; off unless CORE_PC_LEARNING is
 * on): a token array with exactly one `<hedef>`, one of PC_LEARNABLE_TOOLS. It
 * matches only a name the PC claim finds a row of the same tool for, and runs
 * like a static `pc_open` rule (same flow, same row, same gate).
 */
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { CLOCK_ASKS, CLOCK_SERVICE, CLOCK_TOOL, type ClockAsk } from "./clock.js";
import { isNegatedWord } from "./learn/negation.js";
import type { LiveEntity } from "./live-context.js";
import { PC_GAME_MODE_OFF_TOOL, PC_GAME_MODE_ON_TOOL } from "./pc/game-mode.js";
import { PC_MEDIA_OPS, PC_MEDIA_TOOL, PC_VOLUME_OPS, PC_VOLUME_TOOL } from "./pc/media.js";
import { PC_SERVICE } from "./pc/tool-availability.js";
import { WAKE_SERVICE, WAKE_TOOL } from "./pc/wake-tool.js";
import type { PcRefusedCall } from "./model-provider.js";
import type { PermissionLevel } from "./services.js";
import { cleanTurkish, fold, type PreparedText } from "./turkish.js";
import { VACUUM_OPS, VACUUM_SERVICE, VACUUM_TOOL, type VacuumClaim, type VacuumOp } from "./vacuum.js";
import { WEATHER_WHENS, type WeatherWhen } from "./weather.js";
import { WEATHER_SERVICE, WEATHER_TOOL } from "./weather-tool.js";

export const LIVE_CONTEXT_TOOL = "homeassistant__GetLiveContext";
/** Brightness in percent (`brightness` 0..100); HA exposes it as `light__HassLightSet`. */
export const LIGHT_SET_TOOL = "light__HassLightSet";
export const SWITCH_TOOLS = ["intent__HassTurnOn", "intent__HassTurnOff"] as const;
export const DIRECT_TOOLS = [...SWITCH_TOOLS, LIGHT_SET_TOOL, LIVE_CONTEXT_TOOL] as const;

export const isSwitchTool = (t: string): t is (typeof SWITCH_TOOLS)[number] => (SWITCH_TOOLS as readonly string[]).includes(t);

/**
 * `pc_open` is no tool of its own: the claimed row decides between `pc_open_app`,
 * `pc_open_site` (`PcOpenTarget`, T36) and `pc_play_game` (T33).
 */
export const PC_OPEN_RULE_TOOL = "pc_open";
/** "‹hedef›'i öne getir" (T92): the claimed row is a `focus_app` one (`pc_focus_app`). */
export const PC_FOCUS_RULE_TOOL = "pc_focus";
/** What a `<hedef>` rule wants of the target: decides which rows it may claim. */
export type PcTargetPurpose = "open" | "focus";
const isTargetTool = (tool: string | undefined) => tool === PC_OPEN_RULE_TOOL || tool === PC_FOCUS_RULE_TOOL;
/** The PC tools a static tier-0 rule may name (docs/11 D7; `pc_media` / `pc_volume` since T77, with a fixed `op`; game mode since T91). */
export const PC_RULE_TOOLS = ["pc_lock", "pc_sleep", "pc_shutdown", "pc_restart", PC_OPEN_RULE_TOOL, PC_FOCUS_RULE_TOOL, PC_MEDIA_TOOL, PC_VOLUME_TOOL, PC_GAME_MODE_ON_TOOL, PC_GAME_MODE_OFF_TOOL] as const;
export type PcRuleTool = (typeof PC_RULE_TOOLS)[number];
/** The fixed `op` values a PC rule may name, per tool (T77); a PC tool not listed here takes no `op`. */
export const PC_RULE_OPS: Readonly<Partial<Record<PcRuleTool, readonly string[]>>> = { [PC_MEDIA_TOOL]: PC_MEDIA_OPS, [PC_VOLUME_TOOL]: PC_VOLUME_OPS };
/** The one PC rule op that takes `<sayi>` (as `percent`), and must. */
const isPcPercentRule = (tool: string | undefined, op: string | undefined) => tool === PC_VOLUME_TOOL && op === "set";
export const isPcRuleTool = (t: string | undefined): t is PcRuleTool => t !== undefined && (PC_RULE_TOOLS as readonly string[]).includes(t);
/** The tool of the one `shadow-wake` rule (T36.1, "bilgisayarı aç"). */
export type WakeRuleTool = typeof WAKE_TOOL;
/** The tool of the `shadow-weather` rules (T43.2). */
export type WeatherRuleTool = typeof WEATHER_TOOL;
/** The tool of the `shadow-clock` rules (T89). */
export type ClockRuleTool = typeof CLOCK_TOOL;
/** The tool of the `shadow-vacuum` rules (T94). */
export type VacuumRuleTool = typeof VACUUM_TOOL;
/** The `‹hedef›` slot of a `pc_open` / `pc_focus` rule. */
export const TARGET_SLOT = "<hedef>";

/**
 * The PC target a `pc_open` rule claimed (T36): the one permission row (on or off) whose label
 * or alias is the spoken name, and the model tool and arguments that reach that row again.
 */
export interface PcOpenTarget {
  tool: "pc_open_app" | "pc_open_site" | "pc_play_game" | "pc_focus_app";
  args: Record<string, string>;
  /** The claimed row: the call must resolve to it (`LocalCallContext.expectRowId`), else nothing runs. */
  rowId: string;
  /** The row label (logs and tests; never the spoken text). */
  label: string;
  /**
   * T86.3: an app row claimed by an alias, not by its label; `args` then carry the name as spoken, which is resolved again
   * like a model's call. When it is not this row's app any more, the model takes the turn.
   */
  byAlias?: true;
}

/** The router's PC claim (index.ts, over the permission rows): undefined = the rule does not match. */
export type PcTargetClaim = (spoken: string, purpose: PcTargetPurpose) => PcOpenTarget | undefined;

/**
 * Targets a static tier-0 switch rule (tool `intent__HassTurnOn` / `intent__HassTurnOff`:
 * "aç", "yak", "çalıştır", "kapat", "söndür") may switch, whatever its router.yaml
 * `domains` list: a light, or a plug — a `switch` with positive evidence
 * (`device_class: outlet`). A switch without a device class can drive a door
 * relay, a pump or a fridge plug, and a fan is not low-risk: such a target is
 * resolved (so a name shared with a light stays ambiguous) but not called, and
 * the turn goes to the model (turn-on T7.w.10, turn-off T7.w.12; docs/08).
 * The name check (`hasDenyName`) is added by `staticSwitchTargetFilter`.
 */
export function staticSwitchTarget(entity: LiveEntity): boolean {
  if (entity.domain === "light") return true;
  const raw = entity.attributes.device_class;
  return entity.domain === "switch" && typeof raw === "string" && raw.trim().toLowerCase() === "outlet";
}

/**
 * The `targetFilter` of every static switch plan: `staticSwitchTarget` and no
 * deny name word (`hasDenyName`, the same check learned rules use, T7.w.12):
 * a plug named "Kapı rölesi" is not switched without the model. `deny` is
 * folded (CompiledLearning.denyNameWords).
 */
export function staticSwitchTargetFilter(deny: Iterable<string>): (entity: LiveEntity) => boolean {
  const phrases = denyPhrases(deny);
  return (entity) => staticSwitchTarget(entity) && !hasDenyPhrase(entity, phrases);
}

/**
 * The `targetFilter` of every static light-set (brightness) plan: no deny name
 * word (`hasDenyName`, T7.w.13), so "garaj lambasını yüzde 50 yap" goes to the
 * model like "garaj lambasını aç". The domain boundary is the rule's
 * `domains` (lights). `deny` is folded (CompiledLearning.denyNameWords).
 */
export function staticDenyNameFilter(deny: Iterable<string>): (entity: LiveEntity) => boolean {
  const phrases = denyPhrases(deny);
  return (entity) => !hasDenyPhrase(entity, phrases);
}

/** A final consonant softened before a vowel suffix ("kilit" → "kilidi", "kepenk" → "kepengi"), folded. */
const SOFTENED: Readonly<Record<string, string>> = { t: "d", k: "g", p: "b" };

/**
 * Whether one folded name word is the folded deny word `deny`: the whole word,
 * with or without a Turkish suffix — the word starts with it, or with its
 * softened stem before a suffix ("kilit", "kilitli", "kilidi", "kapısı",
 * "locks"). A deny word *inside* a word does not count (T7.w.10): "Wall Clock"
 * is not a lock. So a compound ("Bahçekapısı") is not caught by its name; the
 * domain ban (NEVER_LEARNABLE_DOMAINS) and the switch device-class check are
 * the guards that do not depend on wording.
 */
export function isDenyWord(word: string, deny: string): boolean {
  if (deny === "" || word.length < deny.length) return false;
  if (word.startsWith(deny)) return true;
  const soft = SOFTENED[deny.slice(-1)];
  return soft !== undefined && word.length > deny.length && word.startsWith(deny.slice(0, -1) + soft);
}

/** Folded deny entries split into their words; an entry with no word is dropped. */
function denyPhrases(deny: Iterable<string>): string[][] {
  return [...deny].map((d) => d.split(" ").filter((w) => w !== "")).filter((p) => p.length > 0);
}

function hasDenyPhrase(entity: LiveEntity, phrases: readonly (readonly string[])[]): boolean {
  if (phrases.length === 0) return false;
  for (const n of [...entity.names, ...entity.areas]) {
    const words = fold(cleanTurkish(n))
      .split(" ")
      .filter((w) => w !== "");
    for (const p of phrases) {
      for (let i = 0; i + p.length <= words.length; i++) {
        if (p.every((d, j) => isDenyWord(words[i + j] as string, d))) return true;
      }
    }
  }
  return false;
}

/**
 * Whether the entity's name, an alias or an area holds a deny entry (folded):
 * a one-word entry as one whole word (`isDenyWord`: suffix allowed, never
 * inside a word), a several-word entry ("kapı zili") as that many consecutive
 * words of one name, each matched by `isDenyWord` ("Kapı Zilinin Prizi").
 * Words of two different names or areas are never joined.
 */
export function hasDenyName(entity: LiveEntity, deny: Iterable<string>): boolean {
  return hasDenyPhrase(entity, denyPhrases(deny));
}
export type DirectTool = (typeof DIRECT_TOOLS)[number];
export type SensorKind = "temperature" | "humidity";

const level = z.enum(["read", "write", "confirm"]);
const nonEmpty = z.string().trim().min(1);
const kebab = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be lowercase kebab-case");
/**
 * One device word of `learning.keywords`: a single word of at most 64
 * characters. A learned rule stores these words and rules.json validation
 * (learn/store.ts) applies the same rule, so a word the file would refuse is
 * refused here, at startup, instead of quarantining every stored rule later.
 */
export const LEARNED_KEYWORD = /^\S{1,64}$/u;
const learnedKeyword = nonEmpty.regex(LEARNED_KEYWORD, "must be a single word of at most 64 characters");

const messagesSchema = z
  .object({
    not_found: nonEmpty.default("Bu adla bir cihaz bulamadım."),
    ambiguous: nonEmpty.default("Hangi cihazı kastettiğinden emin olamadım."),
    unavailable: nonEmpty.default("Ev sistemine şu an ulaşamıyorum."),
    failed: nonEmpty.default("Bunu yapamadım."),
    declined: nonEmpty.default("Tamam, yapmıyorum."),
    read_only: nonEmpty.default("Şu an salt okuma modundayım, bunu yapamam."),
  })
  .strict();

/** The texts without a router.yaml: for a plan the session builds itself (T87). */
export const DEFAULT_DIRECT_MESSAGES = messagesSchema.parse({});

const ruleSchema = z
  .object({
    id: kebab,
    tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    patterns: z.array(nonEmpty).min(1),
    // tier 0 only
    service: nonEmpty.optional(),
    tool: z.enum([...DIRECT_TOOLS, ...PC_RULE_TOOLS, WAKE_TOOL, WEATHER_TOOL, CLOCK_TOOL, VACUUM_TOOL]).optional(),
    /** Clock rules only (T89): what is asked. */
    ask: z.enum(CLOCK_ASKS).optional(),
    /** Weather rules only (T43.2): the `weather` tool's arguments. */
    when: z.enum(WEATHER_WHENS).optional(),
    rain: z.boolean().optional(),
    /** `pc_media` / `pc_volume` (T77) and `vacuum` (T94) rules only: the fixed `op` argument (checked per tool below). */
    op: nonEmpty.optional(),
    /** Entity domains a switch rule may touch (resolved from the live context). */
    domains: z.array(nonEmpty).min(1).optional(),
    /** Device words that may follow the name in the HA entity name ("ışık", "lamba"). */
    keywords: z.array(nonEmpty).optional(),
    sensor: z.enum(["temperature", "humidity"]).optional(),
    /** Sensor rules without `<ad>`: prefer sensors named/placed like this. */
    default_name: nonEmpty.optional(),
    /** Can only raise the services.yaml level, never lower it. */
    permission: level.optional(),
    reply: nonEmpty.optional(),
    reply_many: nonEmpty.optional(),
  })
  .strict();

// ---------------------------------------------------------------- learning ceilings (T7.w.2)

/** The only service a learned rule may call (the tools runDirectPlan() can execute live there). */
export const LEARNABLE_SERVICE = "home-assistant";
/** Code ceiling of learnable tools: router.yaml `learning.tools` may narrow it, never widen it. */
export const LEARNABLE_TOOLS = ["intent__HassTurnOn", "intent__HassTurnOff", LIGHT_SET_TOOL] as const;
export type LearnableTool = (typeof LEARNABLE_TOOLS)[number];
/** Code ceiling of target domains (light, brightness, plug, media on/off); router.yaml may narrow it. */
export const LEARNABLE_DOMAINS = ["light", "switch", "media_player"] as const;
/**
 * Checked before the ceiling, so a later edit of LEARNABLE_DOMAINS cannot let
 * these in. `fan` is not low-risk in the plan's sense and is simply not in the
 * ceiling.
 */
export const NEVER_LEARNABLE_DOMAINS: ReadonlySet<string> = new Set([
  "lock",
  "alarm_control_panel",
  "cover",
  "valve",
  "garage_door",
  "siren",
  "climate",
  "water_heater",
  "camera",
  "vacuum",
  "lawn_mower",
  "button",
  "scene",
  "script",
  "automation",
]);
/**
 * Name words that always refuse a target of a learned rule or a static switch
 * rule (its name, aliases or areas; matched as a whole folded word with or
 * without a suffix — "kilidi", "kapısı" — never as a substring: "Wall Clock"
 * is not "lock"; a several-word entry as consecutive words: hasDenyName). The
 * router.yaml `learning.deny_name_words` list is added to these: an empty or
 * shorter list there can never re-allow a door or an alarm.
 */
export const BASE_DENY_NAME_WORDS = [
  "kapı",
  "kilit",
  "garaj",
  "alarm",
  "kepenk",
  "panjur",
  "vana",
  "siren",
  // HA entity names are often English.
  "door",
  "lock",
  "garage",
  "gate",
  "valve",
  "shutter",
] as const;
/**
 * Version of the text the matcher runs on (cleanTurkish / prepareText in
 * turkish.ts and the number words of numbers.ts, T7.w.1). Bump it whenever
 * their output changes: learned rules record it, and observations counted
 * under another version restart (docs/08 §Data file).
 */
// 2: "yüz'de" is read as "yüzde" (T7.w.10).
export const TEXT_NORMALIZER_VERSION = 2;

export const isLearnableTool = (t: string): t is LearnableTool => (LEARNABLE_TOOLS as readonly string[]).includes(t);
/** In the code ceiling and not never-learnable (router.yaml narrowing is applied separately). */
export const isLearnableDomain = (d: string): boolean => !NEVER_LEARNABLE_DOMAINS.has(d) && (LEARNABLE_DOMAINS as readonly string[]).includes(d);

/**
 * Domains a learned rule of `tool` may touch, within `allowed`: brightness
 * (light__HassLightSet) only on lights; never a NEVER_LEARNABLE domain.
 */
export function learnableDomainsFor(tool: string, allowed: ReadonlySet<string>): string[] {
  if (!isLearnableTool(tool)) return [];
  const ceiling: readonly string[] = tool === LIGHT_SET_TOOL ? ["light"] : LEARNABLE_DOMAINS;
  return ceiling.filter((d) => isLearnableDomain(d) && allowed.has(d));
}

/**
 * Code ceiling of the PC tools a phrasing may be learned for (T37): opening an app, a game or a site.
 * router.yaml `learning.pc_tools` may narrow it, never widen it. Free-text and media tools
 * (`pc_web_search`, `pc_youtube`, `pc_watch`, `pc_media`, `pc_volume`) are simply not in it.
 */
export const PC_LEARNABLE_TOOLS = ["pc_open_app", "pc_play_game", "pc_open_site"] as const;
export type PcLearnableTool = (typeof PC_LEARNABLE_TOOLS)[number];
/** Checked before the ceiling, so a later edit of PC_LEARNABLE_TOOLS cannot let these in. */
export const NEVER_LEARNABLE_PC_TOOLS: ReadonlySet<string> = new Set([
  "pc_close_app",
  "pc_force_close_app",
  "pc_lock",
  "pc_sleep",
  "pc_shutdown",
  "pc_restart",
  "pc_wake",
  "pc_status",
  "pc_find",
]);
/** In the code ceiling and not never-learnable (router.yaml narrowing is applied separately). */
export const isPcLearnableTool = (t: string): t is PcLearnableTool =>
  !NEVER_LEARNABLE_PC_TOOLS.has(t) && (PC_LEARNABLE_TOOLS as readonly string[]).includes(t);

const DEFAULT_LEARN_REPLIES: Record<LearnableTool, string> = {
  intent__HassTurnOn: "Tamam, {ad} açıldı.",
  intent__HassTurnOff: "Tamam, {ad} kapatıldı.",
  light__HassLightSet: "Tamam, {ad} yüzde {seviye} yapıldı.",
};

const learningSchema = z
  .object({
    /** Off: nothing is observed and active learned rules are not used. */
    enabled: z.boolean().default(true),
    /** Same-outcome observations before a phrasing becomes a candidate (never active without approval). */
    min_observations: z.number().int().min(2).max(20).default(3),
    /** Fallbacks in a row that suspend an active learned rule. */
    max_failures: z.number().int().min(1).max(20).default(3),
    /** Must lie inside LEARNABLE_TOOLS (checked below). */
    tools: z.array(nonEmpty).default([...LEARNABLE_TOOLS]),
    /** Must lie inside LEARNABLE_DOMAINS (checked below). */
    domains: z.array(nonEmpty).default([...LEARNABLE_DOMAINS]),
    /** Must lie inside PC_LEARNABLE_TOOLS (checked below); used only with CORE_PC_LEARNING on (T37). */
    pc_tools: z.array(nonEmpty).default([...PC_LEARNABLE_TOOLS]),
    /** Added to BASE_DENY_NAME_WORDS. */
    deny_name_words: z.array(nonEmpty).default([]),
    /** Device words for <ad> resolution, per learnable domain. */
    keywords: z.record(z.string(), z.array(learnedKeyword)).default({}),
    replies: z
      .object({
        intent__HassTurnOn: nonEmpty.optional(),
        intent__HassTurnOff: nonEmpty.optional(),
        light__HassLightSet: nonEmpty.optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export const routerFileSchema = z
  .object({
    version: z.literal(1),
    fillers: z.array(nonEmpty).default([]),
    /** Named alternative lists, used in patterns as `{@name}` (verb forms, device words …). */
    groups: z.record(kebab, z.array(nonEmpty).min(1)).default({}),
    tier1: z
      .object({
        /** Longer requests go straight to tier 2 (an escalation would cost a second call). */
        max_words: z.number().int().positive().default(30),
        services: z.array(nonEmpty).optional(),
      })
      .strict()
      .default({ max_words: 30 }),
    tier2: z.object({ services: z.array(nonEmpty).optional() }).strict().default({}),
    tier3: z.object({ services: z.array(nonEmpty).optional() }).strict().default({}),
    escalation: z.object({ enabled: z.boolean().default(true) }).strict().default({ enabled: true }),
    direct: z
      .object({
        enabled: z.boolean().default(true),
        on_tool_error: z.enum(["fallback", "reply"]).default("fallback"),
        max_name_words: z.number().int().min(1).max(8).default(4),
        /** Captured names that are never a device ("şunu", "ışığı" …): the rule does not match. */
        stop_names: z.array(nonEmpty).default([]),
        /** Words that never occur inside a name ("ve", "sonra"): a capture holding one does not match. */
        name_stop_words: z.array(nonEmpty).default([]),
        /** Groups of place names that mean the same ("salon" = "oturma odası"); tried when a name is not found. */
        area_aliases: z.array(z.array(nonEmpty).min(2)).default([]),
        max_items: z.number().int().min(1).max(10).default(4),
        messages: messagesSchema.default(messagesSchema.parse({})),
      })
      .strict()
      .default({
        enabled: true,
        on_tool_error: "fallback",
        max_name_words: 4,
        stop_names: [],
        name_stop_words: [],
        area_aliases: [],
        max_items: 4,
        messages: messagesSchema.parse({}),
      }),
    rules: z.array(ruleSchema).default([]),
    learning: learningSchema.default(learningSchema.parse({})),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    // The learning block may only narrow the code ceilings (docs/08 §Safety).
    cfg.learning.tools.forEach((t, j) => {
      if (!isLearnableTool(t)) {
        ctx.addIssue({ code: "custom", path: ["learning", "tools", j], message: `'${t}' is not learnable (allowed: ${LEARNABLE_TOOLS.join(", ")})` });
      }
    });
    cfg.learning.pc_tools.forEach((t, j) => {
      if (isPcLearnableTool(t)) return;
      const message = NEVER_LEARNABLE_PC_TOOLS.has(t) ? `'${t}' is never learnable` : `'${t}' is not a learnable PC tool (allowed: ${PC_LEARNABLE_TOOLS.join(", ")})`;
      ctx.addIssue({ code: "custom", path: ["learning", "pc_tools", j], message });
    });
    const domainProblem = (d: string) =>
      NEVER_LEARNABLE_DOMAINS.has(d)
        ? `'${d}' is never learnable`
        : !isLearnableDomain(d)
          ? `'${d}' is not a learnable domain (allowed: ${LEARNABLE_DOMAINS.join(", ")})`
          : undefined;
    cfg.learning.domains.forEach((d, j) => {
      const problem = domainProblem(d);
      if (problem) ctx.addIssue({ code: "custom", path: ["learning", "domains", j], message: problem });
    });
    for (const d of Object.keys(cfg.learning.keywords)) {
      const problem = domainProblem(d);
      if (problem) ctx.addIssue({ code: "custom", path: ["learning", "keywords", d], message: problem });
    }
    const ids = new Set<string>();
    cfg.rules.forEach((r, i) => {
      const at = (key: string) => ["rules", i, key];
      if (ids.has(r.id)) ctx.addIssue({ code: "custom", path: at("id"), message: `duplicate rule id '${r.id}'` });
      ids.add(r.id);
      const directKeys = ["service", "tool", "domains", "keywords", "sensor", "default_name", "permission", "reply", "reply_many", "when", "rain", "op", "ask"] as const;
      if (r.tier !== 0) {
        for (const k of directKeys) {
          if (r[k] !== undefined) ctx.addIssue({ code: "custom", path: at(k), message: "only allowed on tier 0 rules" });
        }
        r.patterns.forEach((p, j) => {
          if (p.includes("<sayi>")) ctx.addIssue({ code: "custom", path: ["rules", i, "patterns", j], message: `<sayi> is only allowed with ${LIGHT_SET_TOOL}` });
          if (p.includes(TARGET_SLOT)) ctx.addIssue({ code: "custom", path: ["rules", i, "patterns", j], message: `${TARGET_SLOT} is only allowed with ${PC_OPEN_RULE_TOOL} / ${PC_FOCUS_RULE_TOOL}` });
        });
        return;
      }
      // Clock rules (T89): the Core's clock is the answer; no level, a pattern has no slot.
      if (r.service === CLOCK_SERVICE || r.tool === CLOCK_TOOL) {
        if (r.service !== CLOCK_SERVICE) ctx.addIssue({ code: "custom", path: at("service"), message: `${CLOCK_TOOL} needs service ${CLOCK_SERVICE}` });
        if (r.tool !== CLOCK_TOOL) ctx.addIssue({ code: "custom", path: at("tool"), message: `service ${CLOCK_SERVICE} takes only ${CLOCK_TOOL}` });
        if (r.ask === undefined) ctx.addIssue({ code: "custom", path: at("ask"), message: `required with ${CLOCK_TOOL} (one of ${CLOCK_ASKS.join(", ")})` });
        for (const k of directKeys) {
          if (k !== "service" && k !== "tool" && k !== "ask" && r[k] !== undefined) ctx.addIssue({ code: "custom", path: at(k), message: "not allowed on clock rules" });
        }
        r.patterns.forEach((p, j) => {
          if (p.includes("<ad>") || p.includes("<sayi>") || p.includes(TARGET_SLOT)) {
            ctx.addIssue({ code: "custom", path: ["rules", i, "patterns", j], message: "clock patterns take no <ad>, <sayi> or <hedef>" });
          }
        });
        return;
      }
      if (r.ask !== undefined) ctx.addIssue({ code: "custom", path: at("ask"), message: `only allowed on clock rules (service ${CLOCK_SERVICE})` });
      // Vacuum rules (T94): a fixed op; `<hedef>` is optional (a vacuum's name); the tool gives its own answer and level.
      if (r.service === VACUUM_SERVICE || r.tool === VACUUM_TOOL) {
        if (r.service !== VACUUM_SERVICE) ctx.addIssue({ code: "custom", path: at("service"), message: `${VACUUM_TOOL} needs service ${VACUUM_SERVICE}` });
        if (r.tool !== VACUUM_TOOL) ctx.addIssue({ code: "custom", path: at("tool"), message: `service ${VACUUM_SERVICE} takes only ${VACUUM_TOOL}` });
        if (!(VACUUM_OPS as readonly (string | undefined)[]).includes(r.op)) ctx.addIssue({ code: "custom", path: at("op"), message: `${VACUUM_TOOL} rules need op: one of ${VACUUM_OPS.join(", ")}` });
        for (const k of directKeys) {
          if (k !== "service" && k !== "tool" && k !== "op" && r[k] !== undefined) ctx.addIssue({ code: "custom", path: at(k), message: "not allowed on vacuum rules (the tool gives its own answer and level)" });
        }
        r.patterns.forEach((p, j) => {
          if (p.includes("<ad>") || p.includes("<sayi>")) ctx.addIssue({ code: "custom", path: ["rules", i, "patterns", j], message: "vacuum patterns take no <ad> or <sayi>" });
        });
        return;
      }
      // Weather rules (T43.2): the tool's text is the answer, its level code-fixed `read`; a pattern has no slot.
      const isWeather = r.service === WEATHER_SERVICE || r.tool === WEATHER_TOOL;
      if (isWeather) {
        if (r.service !== WEATHER_SERVICE) ctx.addIssue({ code: "custom", path: at("service"), message: `${WEATHER_TOOL} needs service ${WEATHER_SERVICE}` });
        if (r.tool !== WEATHER_TOOL) ctx.addIssue({ code: "custom", path: at("tool"), message: `service ${WEATHER_SERVICE} takes only ${WEATHER_TOOL}` });
        for (const k of ["domains", "keywords", "sensor", "default_name", "permission", "reply", "reply_many", "op"] as const) {
          if (r[k] !== undefined) ctx.addIssue({ code: "custom", path: at(k), message: "not allowed on weather rules (the tool gives its own answer and level)" });
        }
        r.patterns.forEach((p, j) => {
          if (p.includes("<ad>") || p.includes("<sayi>") || p.includes(TARGET_SLOT)) {
            ctx.addIssue({ code: "custom", path: ["rules", i, "patterns", j], message: "weather patterns take no <ad>, <sayi> or <hedef>" });
          }
        });
        return;
      }
      for (const k of ["when", "rain"] as const) {
        if (r[k] !== undefined) ctx.addIssue({ code: "custom", path: at(k), message: `only allowed on weather rules (service ${WEATHER_SERVICE})` });
      }
      // PC rules (T36) and the wake rule (T36.1): the tool gives its own answer and level; a pattern names no HA device.
      const isWake = r.service === WAKE_SERVICE || r.tool === WAKE_TOOL;
      if (isWake || r.service === PC_SERVICE || isPcRuleTool(r.tool)) {
        if (isWake) {
          if (r.service !== WAKE_SERVICE) ctx.addIssue({ code: "custom", path: at("service"), message: `${WAKE_TOOL} needs service ${WAKE_SERVICE}` });
          if (r.tool !== WAKE_TOOL) ctx.addIssue({ code: "custom", path: at("tool"), message: `service ${WAKE_SERVICE} takes only ${WAKE_TOOL}` });
        } else {
          if (r.service !== PC_SERVICE) ctx.addIssue({ code: "custom", path: at("service"), message: `PC tools need service ${PC_SERVICE}` });
          if (!isPcRuleTool(r.tool)) ctx.addIssue({ code: "custom", path: at("tool"), message: `service ${PC_SERVICE} takes one of ${PC_RULE_TOOLS.join(", ")}` });
        }
        for (const k of ["domains", "keywords", "sensor", "default_name", "permission", "reply", "reply_many"] as const) {
          if (r[k] !== undefined) ctx.addIssue({ code: "custom", path: at(k), message: "not allowed on PC rules (the PC tool gives its own answer and level)" });
        }
        // T77: pc_media / pc_volume name a fixed op of their own; every other PC or wake rule names none.
        const ops = isWake || !isPcRuleTool(r.tool) ? undefined : PC_RULE_OPS[r.tool];
        if (ops) {
          if (r.op === undefined || !ops.includes(r.op)) ctx.addIssue({ code: "custom", path: at("op"), message: `${r.tool} rules need op: one of ${ops.join(", ")}` });
        } else if (r.op !== undefined) {
          ctx.addIssue({ code: "custom", path: at("op"), message: `only allowed on ${PC_MEDIA_TOOL} / ${PC_VOLUME_TOOL} rules` });
        }
        const isPercent = isPcPercentRule(r.tool, r.op);
        const takesTarget = isTargetTool(r.tool);
        r.patterns.forEach((p, j) => {
          const path = ["rules", i, "patterns", j];
          const noSlots = `PC patterns take no <ad> or <sayi> (<sayi> only with ${PC_VOLUME_TOOL} op set)`;
          if (p.includes("<ad>")) ctx.addIssue({ code: "custom", path, message: noSlots });
          if (isPercent !== p.includes("<sayi>")) ctx.addIssue({ code: "custom", path, message: isPercent ? `${PC_VOLUME_TOOL} set patterns need <sayi>` : noSlots });
          if (takesTarget !== p.includes(TARGET_SLOT)) {
            ctx.addIssue({ code: "custom", path, message: takesTarget ? `${r.tool} patterns need ${TARGET_SLOT}` : `${TARGET_SLOT} is only allowed with ${PC_OPEN_RULE_TOOL} / ${PC_FOCUS_RULE_TOOL}` });
          }
        });
        return;
      }
      if (r.op !== undefined) ctx.addIssue({ code: "custom", path: at("op"), message: `only allowed on ${PC_MEDIA_TOOL} / ${PC_VOLUME_TOOL} rules` });
      if (!r.service) ctx.addIssue({ code: "custom", path: at("service"), message: "required for tier 0" });
      if (!r.tool) ctx.addIssue({ code: "custom", path: at("tool"), message: `required for tier 0 (one of ${DIRECT_TOOLS.join(", ")})` });
      if (!r.reply) ctx.addIssue({ code: "custom", path: at("reply"), message: "required for tier 0" });
      const isSensor = r.tool === LIVE_CONTEXT_TOOL;
      if (isSensor && !r.sensor) ctx.addIssue({ code: "custom", path: at("sensor"), message: `required with ${LIVE_CONTEXT_TOOL}` });
      if (!isSensor) {
        for (const k of ["sensor", "default_name", "reply_many"] as const) {
          if (r[k] !== undefined) ctx.addIssue({ code: "custom", path: at(k), message: `only allowed with ${LIVE_CONTEXT_TOOL}` });
        }
        if (!r.domains) ctx.addIssue({ code: "custom", path: at("domains"), message: "required for switch rules (which entity domains may be touched)" });
      } else if (r.domains || r.keywords) {
        ctx.addIssue({ code: "custom", path: at(r.domains ? "domains" : "keywords"), message: "only allowed on switch rules" });
      }
      const isLightSet = r.tool === LIGHT_SET_TOOL;
      r.patterns.forEach((p, j) => {
        const path = ["rules", i, "patterns", j];
        if (p.includes(TARGET_SLOT)) ctx.addIssue({ code: "custom", path, message: `${TARGET_SLOT} is only allowed with ${PC_OPEN_RULE_TOOL} / ${PC_FOCUS_RULE_TOOL}` });
        if (!isSensor && !p.includes("<ad>")) ctx.addIssue({ code: "custom", path, message: "switch patterns need <ad>" });
        if (isLightSet !== p.includes("<sayi>")) {
          ctx.addIssue({ code: "custom", path, message: isLightSet ? `${LIGHT_SET_TOOL} patterns need <sayi>` : `<sayi> is only allowed with ${LIGHT_SET_TOOL}` });
        }
      });
    });
  });

export type RouterFile = z.infer<typeof routerFileSchema>;
export type RouterRule = RouterFile["rules"][number];
export type DirectMessages = RouterFile["direct"]["messages"];

export class RouterConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`router.yaml is invalid:\n  - ${problems.join("\n  - ")}`);
    this.name = "RouterConfigError";
  }
}

// ---------------------------------------------------------------- patterns

export interface CompiledPattern {
  source: string;
  regex: RegExp;
  hasName: boolean;
  hasNumber: boolean;
  /** `<hedef>` (T36): the capture must be claimed by the router's PC claim. */
  hasTarget: boolean;
}

/** `groups` from router.yaml: name → alternatives (each one or more words). */
export type PatternGroups = Readonly<Record<string, readonly string[]>>;

function normWord(w: string): string {
  return fold(cleanTurkish(w));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One literal word; a trailing `*` makes it a prefix. */
function wordRe(raw: string): string {
  const prefix = raw.endsWith("*") && raw.length > 1;
  const w = normWord(prefix ? raw.slice(0, -1) : raw);
  if (w === "" || w.includes(" ")) throw new Error(`'${raw}' is not a single word after normalization`);
  return escapeRe(w) + (prefix ? "\\S*" : "");
}

/**
 * Compiles a pattern into a regex over `folded + " "`: every token consumes
 * its trailing space, so optional tokens can simply be wrapped in `(?:…)?`.
 */
export function compilePattern(source: string, maxNameWords: number, groups: PatternGroups = {}): CompiledPattern {
  const tokens = source.trim().match(/\{[^}]*\}|<[^>]*>|\S+/g) ?? [];
  if (tokens.length === 0) throw new Error("empty pattern");
  let re = "^";
  let hasName = false;
  let hasNumber = false;
  let hasTarget = false;
  for (const tok of tokens) {
    if (tok === "*") {
      re += "(?:\\S+ )*";
    } else if (tok === "<sayi>") {
      if (hasNumber) throw new Error("only one <sayi> per pattern");
      hasNumber = true;
      re += "(?<sayi>\\d{1,3}) ";
    } else if (tok.startsWith("<")) {
      if (tok !== "<ad>" && tok !== TARGET_SLOT) throw new Error(`unknown placeholder ${tok} (only <ad>, ${TARGET_SLOT}, <sayi>)`);
      if (hasName || hasTarget) throw new Error(`only one <ad> or ${TARGET_SLOT} per pattern`);
      const group = tok === "<ad>" ? "ad" : "hedef";
      if (tok === "<ad>") hasName = true;
      else hasTarget = true;
      re += `(?<${group}>\\S+(?: \\S+){0,${maxNameWords - 1}}?) `;
    } else if (tok.startsWith("{")) {
      if (!tok.endsWith("}")) throw new Error(`unbalanced '{' in ${tok}`);
      const alts = tok
        .slice(1, -1)
        .split("|")
        .flatMap((a) => {
          const t = a.trim();
          if (!t.startsWith("@")) return [a];
          const group = groups[t.slice(1)];
          if (!group) throw new Error(`unknown group ${t}`);
          return [...group];
        });
      const optional = alts.some((a) => a.trim() === "");
      const parts = alts
        .filter((a) => a.trim() !== "")
        .map((a) => a.trim().split(/\s+/).map(wordRe).join(" ") + " ");
      if (parts.length === 0) throw new Error(`empty group ${tok}`);
      re += `(?:${parts.join("|")})${optional ? "?" : ""}`;
    } else if (/[{}<>|]/.test(tok)) {
      throw new Error(`stray '{', '}', '<', '>' or '|' in '${tok}'`);
    } else {
      re += `${wordRe(tok)} `;
    }
  }
  return { source, regex: new RegExp(`${re}$`, "d"), hasName, hasNumber, hasTarget };
}

// ---------------------------------------------------------------- compiled config

export interface DirectPlan {
  rule: string;
  service: string;
  /**
   * A Home Assistant tool, a PC rule tool (`service: shadow-pc`, T36), `pc_wake` (`service: shadow-wake`, T36.1)
   * `weather` (`service: shadow-weather`, T43.2), `clock` (`service: shadow-clock`, T89) or
   * `vacuum` (`service: shadow-vacuum`, T94).
   */
  tool: DirectTool | PcRuleTool | WakeRuleTool | WeatherRuleTool | ClockRuleTool | VacuumRuleTool;
  /** Vacuum rules (T94): the `vacuum` tool's arguments, the rule's fixed `op` and the claimed name, if one was said. */
  vacuum?: { op: VacuumOp; name?: string };
  /** Clock rules (T89): what is asked. */
  clock?: ClockAsk;
  /** Weather rules (T43.2): the `weather` tool's arguments, defaults filled in. */
  weather?: { when: WeatherWhen; rain: boolean };
  /** Captured name (display form, Turkish letters kept), if the pattern had <ad>. */
  name?: string;
  /** Light-set rules: the captured <sayi>, 0..100 (percent). */
  brightness?: number;
  /** `pc_open` rules (T36): the row target the router's PC claim found for `<hedef>`. */
  pcTarget?: PcOpenTarget;
  /** T87: the refused PC call to run again (built by the session, never by a rule); it replaces the rule's own call. */
  pcRetry?: PcRefusedCall;
  /** T93: "Bir kez izin ver" was pressed for `pcRetry`: this one call runs although its row is off. */
  pcGrantOnce?: true;
  /** `pc_media` / `pc_volume` rules (T77): the tool's arguments, the rule's fixed `op` and, for `set`, `percent` from `<sayi>`. */
  pcArgs?: { op: string; percent?: number };
  /** router.yaml `direct.area_aliases`: other names tried when the spoken name is not found. */
  areaAliases: string[][];
  domains: string[];
  keywords: string[];
  sensor?: SensorKind;
  defaultName?: string;
  permission?: PermissionLevel;
  reply: string;
  replyMany?: string;
  maxItems: number;
  messages: DirectMessages;
  /**
   * The resolved entity must pass this check, else the plan falls back to the
   * model. Learned rules: safety layer 3 (docs/08). Static rules: the switch
   * rules (turn on / off: `staticSwitchTargetFilter`) and the light-set rules
   * (`staticDenyNameFilter`, T7.w.13); every other static rule has none.
   */
  targetFilter?: (entity: LiveEntity) => boolean;
}

export interface CompiledRule {
  rule: RouterRule;
  patterns: CompiledPattern[];
}

export interface CompiledRouterConfig {
  fillers: string[];
  tier1: { maxWords: number };
  tierServices: { 1?: string[]; 2?: string[]; 3?: string[] };
  escalation: { enabled: boolean };
  direct: {
    enabled: boolean;
    onToolError: "fallback" | "reply";
    /** `direct.max_name_words`: longest `<ad>` capture (static and learned rules). */
    maxNameWords: number;
    stopNames: Set<string>;
    /** Folded `name_stop_words`. */
    nameStopWords: Set<string>;
    areaAliases: string[][];
    maxItems: number;
    messages: DirectMessages;
    /** `targetFilter` of the static switch plans (`staticSwitchTargetFilter` over `learning.denyNameWords`). */
    switchTargetFilter: (entity: LiveEntity) => boolean;
    /** `targetFilter` of the static light-set plans (`staticDenyNameFilter` over `learning.denyNameWords`, T7.w.13). */
    lightSetTargetFilter: (entity: LiveEntity) => boolean;
  };
  rules: CompiledRule[];
  learning: CompiledLearning;
}

/** router.yaml `learning`, inside the code ceilings. */
export interface CompiledLearning {
  enabled: boolean;
  minObservations: number;
  maxFailures: number;
  tools: ReadonlySet<string>;
  domains: ReadonlySet<string>;
  /** T37: the PC tools a phrasing may be learned for. The switch itself is CORE_PC_LEARNING (config.ts), default off. */
  pcTools: ReadonlySet<string>;
  /** Folded; BASE_DENY_NAME_WORDS plus router.yaml `deny_name_words`. */
  denyNameWords: ReadonlySet<string>;
  /** Per learnable domain. */
  keywords: Readonly<Record<string, readonly string[]>>;
  replies: Readonly<Record<LearnableTool, string>>;
}

function zodProblems(err: z.ZodError): string[] {
  return err.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`);
}

/** Validates a parsed YAML document and compiles its patterns. Throws RouterConfigError. */
export function compileRouterConfig(doc: unknown): CompiledRouterConfig {
  const parsed = routerFileSchema.safeParse(doc);
  if (!parsed.success) throw new RouterConfigError(zodProblems(parsed.error));
  const cfg = parsed.data;
  const problems: string[] = [];
  const rules: CompiledRule[] = cfg.rules.map((rule, i) => ({
    rule,
    patterns: rule.patterns.flatMap((p, j) => {
      try {
        return [compilePattern(p, cfg.direct.max_name_words, cfg.groups)];
      } catch (err) {
        problems.push(`rules.${i}.patterns.${j} ('${p}'): ${(err as Error).message}`);
        return [];
      }
    }),
  }));
  if (problems.length > 0) throw new RouterConfigError(problems);
  const denyNameWords = new Set([...BASE_DENY_NAME_WORDS, ...cfg.learning.deny_name_words].map(normWord).filter((w) => w !== ""));
  return {
    fillers: cfg.fillers,
    tier1: { maxWords: cfg.tier1.max_words },
    tierServices: { 1: cfg.tier1.services, 2: cfg.tier2.services, 3: cfg.tier3.services },
    escalation: { enabled: cfg.escalation.enabled },
    direct: {
      enabled: cfg.direct.enabled,
      onToolError: cfg.direct.on_tool_error,
      maxNameWords: cfg.direct.max_name_words,
      stopNames: new Set(cfg.direct.stop_names.map(normWord)),
      nameStopWords: new Set(cfg.direct.name_stop_words.map(normWord)),
      areaAliases: cfg.direct.area_aliases,
      maxItems: cfg.direct.max_items,
      messages: cfg.direct.messages,
      // Also with learning off: the deny words guard the static switch rules too (T7.w.12).
      switchTargetFilter: staticSwitchTargetFilter(denyNameWords),
      lightSetTargetFilter: staticDenyNameFilter(denyNameWords),
    },
    rules,
    learning: {
      enabled: cfg.learning.enabled,
      minObservations: cfg.learning.min_observations,
      maxFailures: cfg.learning.max_failures,
      // Validated above to lie inside the ceilings; filtered again so the sets can never hold more.
      tools: new Set(cfg.learning.tools.filter(isLearnableTool)),
      domains: new Set(cfg.learning.domains.filter(isLearnableDomain)),
      pcTools: new Set(cfg.learning.pc_tools.filter(isPcLearnableTool)),
      denyNameWords,
      keywords: Object.fromEntries(Object.entries(cfg.learning.keywords).filter(([d]) => isLearnableDomain(d))),
      replies: { ...DEFAULT_LEARN_REPLIES, ...cfg.learning.replies },
    },
  };
}

export function parseRouterConfig(text: string): CompiledRouterConfig {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new RouterConfigError([`YAML parse error: ${(err as Error).message}`]);
  }
  return compileRouterConfig(doc);
}

export function loadRouterFile(path: string): CompiledRouterConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new RouterConfigError([`cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? "error"}`]);
  }
  return parseRouterConfig(text);
}

/** Cross-checks tier-0 rules against the enabled services (the clock is always there); returns warnings. */
export function checkRouterServices(cfg: CompiledRouterConfig, enabledServices: readonly string[]): string[] {
  const warnings: string[] = [];
  for (const { rule } of cfg.rules) {
    if (rule.tier === 0 && rule.service && rule.service !== CLOCK_SERVICE && !enabledServices.includes(rule.service)) {
      warnings.push(`rule '${rule.id}': service '${rule.service}' is not enabled; the request falls back to the model`);
    }
  }
  for (const [tier, list] of Object.entries(cfg.tierServices)) {
    for (const s of list ?? []) {
      if (!enabledServices.includes(s)) warnings.push(`tier${tier}.services: '${s}' is not an enabled service`);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------- matching

export type RuleMatch = { rule: string; tier: 0; plan: DirectPlan } | { rule: string; tier: 1 | 2 | 3 };

/**
 * Longest (prepared) text a tier-0 rule is tried on. The longest shipped
 * command is well under 100 characters; anything longer is not a short home
 * command, so it goes to the model — and the anchored patterns never run on
 * arbitrarily long input.
 */
export const TIER0_MAX_CHARS = 200;

/** A prepared text as the matcher sees it (see router.ts: as said, or with number words as digits). */
export type MatchText = PreparedText & {
  /**
   * Set for a text whose number words were converted (numbers.ts): gives back
   * the words as said behind a span of `display`, so `<ad>` is captured as
   * said ("oda iki", not "oda 2").
   */
  original?: (start: number, end: number) => string;
};

interface Capture {
  name?: string;
  brightness?: number;
}

/** What a capture needs besides the pattern and text: the PC claim of `<hedef>` (T36) and the vacuum one (T94). */
interface CaptureOptions {
  pcClaim?: PcTargetClaim;
  /** Absent = the vacuum rules never match. */
  vacuum?: VacuumClaim;
}

/**
 * Runs one compiled pattern on `subject` (= `text.folded + " "`) and applies
 * the capture checks every rule shares: a stop name or a name holding a
 * name-stop word is not a name, a number over 100 is not a level. Undefined
 * when the pattern does not match or a check refuses the capture.
 */
function capture(cfg: CompiledRouterConfig, p: CompiledPattern, subject: string, text: MatchText): Capture | undefined {
  const m = p.regex.exec(subject);
  if (!m) return undefined;
  let name: string | undefined;
  // `<ad>` or `<hedef>` (never both: compilePattern); the same stop checks for either.
  const span = m.indices?.groups?.ad ?? m.indices?.groups?.hedef;
  if (span) {
    name = text.original ? text.original(span[0], span[1]) : text.display.slice(span[0], span[1]);
    const folded = fold(name);
    if (cfg.direct.stopNames.has(folded)) return undefined;
    // "ışığı kapat ve mutfağı aç": the capture spans a second clause, not a name.
    if (folded.split(" ").some((w) => cfg.direct.nameStopWords.has(w))) return undefined;
  }
  let brightness: number | undefined;
  const num = m.groups?.sayi;
  if (num !== undefined) {
    brightness = Number(num);
    // "150'ye" is far more often a mis-heard "%50'ye" than a request: leave it to the model.
    if (brightness > 100) return undefined;
  }
  return { ...(name !== undefined ? { name } : {}), ...(brightness !== undefined ? { brightness } : {}) };
}

/**
 * `opts.pcClaim` (T36): a pattern with `<hedef>` matches only when the claim finds a row target
 * for the captured name; without a claim such a pattern never matches (the router goes on).
 */
export function matchRules(cfg: CompiledRouterConfig, text: MatchText, opts: CaptureOptions = {}): RuleMatch | undefined {
  if (text.folded === "") return undefined;
  const subject = `${text.folded} `;
  const tier0Allowed = text.folded.length <= TIER0_MAX_CHARS;
  for (const { rule, patterns } of cfg.rules) {
    if (rule.tier === 0 && !tier0Allowed) continue;
    for (const p of patterns) {
      if (rule.tier !== 0) {
        if (p.regex.test(subject)) return { rule: rule.id, tier: rule.tier };
        continue;
      }
      const cap = capture(cfg, p, subject, text);
      if (!cap) continue;
      let pcTarget: PcOpenTarget | undefined;
      let vacuum: DirectPlan["vacuum"];
      if (rule.tool === VACUUM_TOOL) {
        const op = rule.op as VacuumOp;
        if (p.hasTarget) {
          const name = cap.name !== undefined ? opts.vacuum?.name(cap.name) : undefined;
          if (name === undefined) continue;
          vacuum = { op, name };
        } else {
          // "süpürgeyi çalıştır" with a plug called "Süpürge" in the home: not claimed.
          if (!opts.vacuum || opts.vacuum.genericTaken()) continue;
          vacuum = { op };
        }
      } else if (p.hasTarget) {
        // docs/11 D7: only a target that already has a row; anything else is not claimed.
        pcTarget = cap.name !== undefined ? opts.pcClaim?.(cap.name, rule.tool === PC_FOCUS_RULE_TOOL ? "focus" : "open") : undefined;
        if (!pcTarget) continue;
      }
      return {
        rule: rule.id,
        tier: 0,
        plan: {
          rule: rule.id,
          service: rule.service as string,
          tool: rule.tool as DirectTool | PcRuleTool | WakeRuleTool | WeatherRuleTool | ClockRuleTool | VacuumRuleTool,
          ...cap,
          ...(pcTarget ? { pcTarget } : {}),
          ...(vacuum ? { vacuum } : {}),
          ...(rule.op !== undefined && !vacuum ? { pcArgs: { op: rule.op, ...(isPcPercentRule(rule.tool, rule.op) && cap.brightness !== undefined ? { percent: cap.brightness } : {}) } } : {}),
          ...(rule.tool === WEATHER_TOOL ? { weather: { when: rule.when ?? "now", rain: rule.rain === true } } : {}),
          ...(rule.ask !== undefined ? { clock: rule.ask } : {}),
          areaAliases: cfg.direct.areaAliases,
          domains: rule.domains ?? [],
          keywords: rule.keywords ?? [],
          sensor: rule.sensor,
          defaultName: rule.default_name,
          permission: rule.permission,
          // PC rules have none: the PC tool gives its own answer (pc/direct.ts).
          reply: rule.reply ?? "",
          replyMany: rule.reply_many,
          maxItems: cfg.direct.maxItems,
          messages: cfg.direct.messages,
          ...staticTargetFilter(cfg, rule.tool),
        },
      };
    }
  }
  return undefined;
}

/** The `targetFilter` field of a static tier-0 plan by its tool: switch and light-set rules have one, others none. */
function staticTargetFilter(cfg: CompiledRouterConfig, tool: string | undefined): Pick<DirectPlan, "targetFilter"> {
  if (tool === undefined) return {};
  if (isSwitchTool(tool)) return { targetFilter: cfg.direct.switchTargetFilter };
  if (tool === LIGHT_SET_TOOL) return { targetFilter: cfg.direct.lightSetTargetFilter };
  return {};
}

// ---------------------------------------------------------------- learned rules (T7.w.2)

/**
 * A literal word of a learned pattern (display form). Nothing else may be
 * stored, so no pattern metacharacter (`{ } | * < > @`) ever reaches
 * compilePattern() from rules.json.
 */
export const LEARNED_WORD = /^[a-z0-9çğıöşü]+$/;
export const NAME_SLOT = "<ad>";
export const NUMBER_SLOT = "<sayi>";

/** What compiling and matching a learned rule needs (the store keeps the rest). */
export interface LearnedRuleDef {
  /** `lr-<hash>`, a PC rule `lp-<hash>`; the plan's rule id is `learned:<id>`. */
  id: string;
  tokens: readonly string[];
  /** LEARNABLE_SERVICE, or PC_SERVICE for a PC rule (T37; then `domains` and `keywords` are empty). */
  service: string;
  tool: LearnableTool | PcLearnableTool;
  /** Target domains the rule was learned with (stored, never widened by a later router.yaml). */
  domains: readonly string[];
  /** Device words the rule was learned with. */
  keywords: readonly string[];
}

export interface CompiledLearnedRule {
  def: LearnedRuleDef;
  pattern: CompiledPattern;
  /** Epoch ms of the activation: orders the rules of two stores (T37, `inActivationOrder`). */
  activatedAt?: number;
}

/** Home Assistant and PC rules as one list, oldest activation first (T37); at the same moment the HA rule comes first. */
export function inActivationOrder(home: readonly CompiledLearnedRule[], pc: readonly CompiledLearnedRule[]): readonly CompiledLearnedRule[] {
  if (pc.length === 0) return home;
  return [...home, ...pc].sort((a, b) => (a.activatedAt ?? 0) - (b.activatedAt ?? 0));
}

/**
 * Compiles a learned token array: literal words (LEARNED_WORD), exactly one
 * `<ad>`, and `<sayi>` exactly when the tool is light__HassLightSet — the
 * same shape router.yaml demands of a static switch / light-set pattern.
 * Throws on anything else.
 */
export function compileLearnedTokens(tokens: readonly string[], tool: string, maxNameWords: number): CompiledPattern {
  if (tokens.length === 0) throw new Error("empty learned pattern");
  for (const t of tokens) {
    if (t !== NAME_SLOT && t !== NUMBER_SLOT && !LEARNED_WORD.test(t)) throw new Error("learned pattern holds a token that is not a plain word");
  }
  if (tokens.filter((t) => t === NAME_SLOT).length !== 1) throw new Error("a learned pattern needs exactly one <ad>");
  const numbers = tokens.filter((t) => t === NUMBER_SLOT).length;
  if (numbers !== (tool === LIGHT_SET_TOOL ? 1 : 0)) throw new Error(`<sayi> is required with ${LIGHT_SET_TOOL} and allowed nowhere else`);
  return compilePattern(tokens.join(" "), maxNameWords);
}

/**
 * Compiles the token array of a learned PC rule (T37): exactly one `<hedef>` and at least one literal word
 * (a bare name is no command); no `<ad>`, `<sayi>` or digit. Throws on anything else.
 */
export function compileLearnedPcTokens(tokens: readonly string[], maxNameWords: number): CompiledPattern {
  if (tokens.filter((t) => t === TARGET_SLOT).length !== 1) throw new Error(`a learned PC pattern needs exactly one ${TARGET_SLOT}`);
  const words = tokens.filter((t) => t !== TARGET_SLOT);
  if (words.length === 0) throw new Error("a learned PC pattern needs a literal word");
  if (!words.every((w) => LEARNED_WORD.test(w) && !/\d/.test(w))) throw new Error("learned PC pattern holds a token that is not a plain word");
  return compilePattern(tokens.join(" "), maxNameWords);
}

export function compileLearnedRule(def: LearnedRuleDef, maxNameWords: number): CompiledLearnedRule {
  const pattern = def.service === PC_SERVICE ? compileLearnedPcTokens(def.tokens, maxNameWords) : compileLearnedTokens(def.tokens, def.tool, maxNameWords);
  return { def, pattern };
}

export interface LearnedMatch {
  rule: CompiledLearnedRule;
  plan: DirectPlan;
}

/**
 * Tries learned rules (already `active`, in the caller's order) on a text no
 * static rule matched. Uses the static matcher's capture checks and limits
 * (TIER0_MAX_CHARS); a rule whose tool or domains the current `learning`
 * block no longer allows is skipped, and its domains are intersected with the
 * allowed ones (never widened). `targetFilter` is safety layer 3 at run time.
 * The plan has no `permission`: the services.yaml level applies unchanged.
 * `pcClaim` (T37): a PC rule matches only with it, see `matchLearnedPcRule`.
 */
export function matchLearnedRules(
  cfg: CompiledRouterConfig,
  rules: readonly CompiledLearnedRule[],
  text: MatchText,
  targetFilter?: (entity: LiveEntity) => boolean,
  pcClaim?: PcTargetClaim,
): LearnedMatch | undefined {
  if (text.folded === "" || text.folded.length > TIER0_MAX_CHARS) return undefined;
  const subject = `${text.folded} `;
  for (const rule of rules) {
    const { def } = rule;
    if (def.service === PC_SERVICE) {
      const plan = pcClaim ? matchLearnedPcRule(cfg, rule, subject, text, pcClaim) : undefined;
      if (plan) return { rule, plan };
      continue;
    }
    if (def.service !== LEARNABLE_SERVICE || !cfg.learning.tools.has(def.tool)) continue;
    const allowed = new Set(learnableDomainsFor(def.tool, cfg.learning.domains));
    const domains = def.domains.filter((d) => allowed.has(d));
    if (domains.length === 0) continue;
    const cap = capture(cfg, rule.pattern, subject, text);
    if (!cap || cap.name === undefined) continue;
    if ((def.tool === LIGHT_SET_TOOL) !== (cap.brightness !== undefined)) continue;
    const id = `learned:${def.id}`;
    return {
      rule,
      plan: {
        rule: id,
        service: def.service,
        tool: def.tool as LearnableTool,
        ...cap,
        areaAliases: cfg.direct.areaAliases,
        domains,
        keywords: [...def.keywords],
        reply: cfg.learning.replies[def.tool as LearnableTool],
        maxItems: cfg.direct.maxItems,
        messages: cfg.direct.messages,
        ...(targetFilter ? { targetFilter } : {}),
      },
    };
  }
  return undefined;
}

/**
 * One learned PC rule (T37): the whole captured name must be claimed by exactly one existing row, and that row
 * must be of the rule's tool, so an app phrasing never opens a game or a site. The plan is the one a static
 * `pc_open` rule gives: the claimed row is checked again in the PC flow (`expectRowId`).
 */
function matchLearnedPcRule(cfg: CompiledRouterConfig, rule: CompiledLearnedRule, subject: string, text: MatchText, claim: PcTargetClaim): DirectPlan | undefined {
  const { def } = rule;
  if (!isPcLearnableTool(def.tool) || !cfg.learning.pcTools.has(def.tool)) return undefined;
  // The whole sentence is the target and these words, so a negated command could only match through one of them.
  if (def.tokens.some((t) => isNegatedWord(fold(t)))) return undefined;
  const cap = capture(cfg, rule.pattern, subject, text);
  if (cap?.name === undefined) return undefined;
  const pcTarget = claim(cap.name, "open");
  if (pcTarget?.tool !== def.tool) return undefined;
  return {
    rule: `learned:${def.id}`,
    service: PC_SERVICE,
    tool: PC_OPEN_RULE_TOOL,
    name: cap.name,
    pcTarget,
    areaAliases: cfg.direct.areaAliases,
    domains: [],
    keywords: [],
    reply: "",
    maxItems: cfg.direct.maxItems,
    messages: cfg.direct.messages,
  };
}
