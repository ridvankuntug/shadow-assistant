/**
 * Robot vacuum commands (T94), the pure part: names, target choice and the
 * write gate's reading of the user's words. No I/O; the tool, the Home
 * Assistant requests and the tier-0 plan are in vacuum-tool.ts.
 *
 * Nothing here knows a real device: vacuums, their names and their aliases come
 * from the live context (exposed entities of the domain `vacuum`).
 */
import { nameKeys, type LiveEntity } from "./live-context.js";
import { cleanTurkish, fold } from "./turkish.js";
import { prepareUtterance, runStarts, type Utterance } from "./write-gate.js";

/** The reserved name of the vacuum service (services.ts RESERVED_SERVICE_NAMES). */
export const VACUUM_SERVICE = "shadow-vacuum";
export const VACUUM_TOOL = "vacuum";
export const VACUUM_DOMAIN = "vacuum";
/** The whole set of operations; each is one fixed Home Assistant service (vacuum-tool.ts). */
export const VACUUM_OPS = ["start", "stop", "return"] as const;
export type VacuumOp = (typeof VACUUM_OPS)[number];

const key = (s: string) => fold(cleanTurkish(s));

/** Folded words that mean "the robot vacuum" whatever its name in Home Assistant is. */
const GENERIC_NAMES: ReadonlySet<string> = new Set(["supurge", "robot supurge", "supurge robotu", "robot"]);
const isGenericName = (spoken: string) => nameKeys(cleanTurkish(spoken)).some((k) => GENERIC_NAMES.has(k));

/** `spoken`, in any case-suffix form, is one of the entity's names or aliases. */
function hasName(e: LiveEntity, spoken: string): boolean {
  const keys = new Set(nameKeys(cleanTurkish(spoken)));
  return e.names.some((n) => keys.has(key(n)));
}

export const vacuumsOf = (entities: readonly LiveEntity[]) => entities.filter((e) => e.domain === VACUUM_DOMAIN);

export type VacuumPick =
  | { status: "ok"; entity: LiveEntity }
  /** No vacuum is exposed. */
  | { status: "none" }
  /** Vacuums are exposed, but none has this name. */
  | { status: "unknown_name"; names: string[] }
  | { status: "ambiguous"; names: string[] };

/** The one exposed vacuum a call means; never a guess between several. */
export function pickVacuum(entities: readonly LiveEntity[], name?: string): VacuumPick {
  const all = vacuumsOf(entities);
  if (all.length === 0) return { status: "none" };
  const names = all.map((e) => e.names[0] as string);
  if (name !== undefined) {
    const hits = all.filter((e) => hasName(e, name));
    if (hits.length === 1) return { status: "ok", entity: hits[0] as LiveEntity };
    if (hits.length > 1) return { status: "ambiguous", names };
    if (!isGenericName(name)) return { status: "unknown_name", names };
  }
  return all.length === 1 ? { status: "ok", entity: all[0] as LiveEntity } : { status: "ambiguous", names };
}

// ---------------------------------------------------------------- the router's claim

/** What the router asks before a vacuum rule matches; answered from memory (vacuum-tool.ts `VacuumNames`). */
export interface VacuumClaim {
  /** The spoken `<hedef>` as a vacuum name: exactly one exposed vacuum has it and no other device does. */
  name(spoken: string): string | undefined;
  /** Another device is called "Süpürge" or the like: the generic words are then left to the other rules and the model. */
  genericTaken(): boolean;
}

export function claimVacuumName(entities: readonly LiveEntity[], spoken: string): string | undefined {
  const hits = entities.filter((e) => hasName(e, spoken));
  return hits.length === 1 && hits[0]?.domain === VACUUM_DOMAIN ? cleanTurkish(spoken) : undefined;
}

export function genericNameTaken(entities: readonly LiveEntity[]): boolean {
  return entities.some((e) => e.domain !== VACUUM_DOMAIN && e.names.some((n) => GENERIC_NAMES.has(key(n))));
}

// ---------------------------------------------------------------- the write gate (docs/14 decision 15)

/**
 * Why a vacuum call must ask: `unknown_target` = the user did not speak of (this) vacuum,
 * `unverified_target` = no live context or no single vacuum, `not_as_said` = the user's last
 * sentence has a negation, a time or (start) a room, which these commands cannot express.
 */
export type VacuumRaise = "unknown_target" | "unverified_target" | "not_as_said";

/** "süpür", "süpürge", "süpürmeyi" …; not "süpürgelik" (a baseboard). */
const SWEEP = /^supur(?!gelik)/;
const CLEANING = /^temizli[kg]/;
const WIPE = /^temizle/;
/** Command verbs that make a "temizlik" next to them a command, not a topic ("temizlik listesi"). */
const COMMAND = /^(?:basla|yap|dur|bekle|bitir|bitsin|sonlandir|calistir)/;
const DOCK = /^(?:istasyon|sarj)/;
const GO = /^(?:don|git|gonder)/;
/** Words that may stand around a command without changing what it is about (folded). */
const ADVERBS: ReadonlySet<string> = new Set(["lutfen", "hadi", "hemen", "simdi", "artik", "bir", "tekrar", "yeniden", "bana", "tamam", "evet"]);
/** The whole home as an object: "evi", "her yeri", "ortalığı" (folded). */
const WHOLE_HOME: ReadonlySet<string> = new Set(["ev", "evi", "evin", "evde", "icini", "tum", "butun", "tamamini", "her", "yeri", "yerini", "heryeri", "ortaligi", "etrafi", "yerleri"]);

const NEGATION = /^(?:basla(?:t)?|calis(?:tir)?|supur|temizle|dur(?:dur)?|duraklat|bekle(?:t)?|bitir|don|gonder|git|yap)m[ae](?:y[ie]n(?:[ie]z)?|s[ie]n(?:ler)?)?$/;
const REFUSALS: ReadonlySet<string> = new Set(["istemiyorum", "gerek", "sakin", "degil", "vazgec", "vazgectim"]);

const TIME_WORDS: ReadonlySet<string> = new Set([
  ...["yarin", "sonra", "once", "aksam", "gece", "sabah", "ogle", "ogleden", "ikindi", "dakika", "dk", "saat", "gun", "gunde", "gunluk", "hafta", "haftada", "haftalik", "haftaya", "ay", "ayda"],
  ...["birazdan", "pazartesi", "sali", "carsamba", "persembe", "cuma", "cumartesi", "pazar"],
]);
/** "beşte", "altıda" (folded): an hour without the word "saat". */
const HOUR = /^(?:iki|uc|dort|bes|alti|yedi|sekiz|dokuz)[dt][ae]$/;
/** "ben çıkınca", "çıkarken", "çıktığımda" (folded): a condition, not now. */
const CONDITION = /(?:.[iu]nc[ae]|.ken|[dt][iu]g[iu][a-z]*d[ae])$/;
const ROOM = /^(?:oda|salon|mutfa[kg]|banyo|koridor|antre|balkon|teras|tuvalet|kiler|ofis|bodrum)/;
const ROOM_WORDS: ReadonlySet<string> = new Set(["hol", "kat"]);

const folded = (u: Utterance) => u.words.map(fold);
const hasForm = (u: Utterance, set: ReadonlySet<string>) => u.forms.some((f) => [...f].some((x) => set.has(x)));

/** `u` without every run that is one of `names` (all of them, not only the first). */
function without(u: Utterance, names: readonly string[]): Utterance {
  const drop = new Set<number>();
  for (const n of names) {
    const words = key(n).split(" ").filter(Boolean);
    for (const s of runStarts(u, words)) for (let i = 0; i < words.length; i++) drop.add(s + i);
  }
  return { words: u.words.filter((_, i) => !drop.has(i)), forms: u.forms.filter((_, i) => !drop.has(i)) };
}

const says = (u: Utterance, e: LiveEntity) => e.names.some((n) => runStarts(u, key(n).split(" ").filter(Boolean)).length > 0);

/** A clear sign of the vacuum without its name: "süpür…", "robot", "temizliği başlat", "evi temizle", "istasyona dön". */
function genericSign(u: Utterance, op: VacuumOp): boolean {
  const words = folded(u);
  if (words.some((w) => SWEEP.test(w)) || hasForm(u, new Set(["robot"]))) return true;
  const plain = words.filter((w) => !ADVERBS.has(w));
  if (plain.some((w, i) => CLEANING.test(w) && [plain[i - 1], plain[i + 1]].some((n) => n !== undefined && COMMAND.test(n)))) return true;
  if (plain.some((w) => WIPE.test(w)) && plain.every((w) => WIPE.test(w) || WHOLE_HOME.has(w) || COMMAND.test(w) || /^m[iu]s[iu]n/.test(w))) return true;
  return op === "return" && plain.some((w, i) => DOCK.test(w) && GO.test(plain[i + 1] ?? ""));
}

/** The words after which the command is not "now, the whole home, yes". */
function notAsSaid(u: Utterance, op: VacuumOp, areas: readonly string[]): boolean {
  const words = folded(u);
  if (words.some((w) => NEGATION.test(w) || REFUSALS.has(w) || HOUR.test(w) || CONDITION.test(w) || /^\d/.test(w)) || hasForm(u, TIME_WORDS)) return true;
  if (op !== "start") return false;
  if (words.some((w) => ROOM.test(w)) || hasForm(u, ROOM_WORDS)) return true;
  // An area that is itself a word for the whole home ("Ev") is no single room.
  return areas.some((a) => !WHOLE_HOME.has(key(a)) && runStarts(u, key(a).split(" ").filter(Boolean)).length > 0);
}

/**
 * Whether a vacuum call may run without a card, from the user's own words (`utterances`: the
 * gate's window, oldest first, the current turn last; never assistant or tool text). The
 * question lock runs before this. Only ever raises.
 */
export function vacuumGate(input: { op?: unknown; name?: unknown }, utterances: readonly string[], snapshot: readonly LiveEntity[] | undefined): VacuumRaise | undefined {
  const op = VACUUM_OPS.find((o) => o === input.op);
  if (!snapshot || op === undefined || (input.name !== undefined && typeof input.name !== "string")) return "unverified_target";
  const pick = pickVacuum(snapshot, input.name);
  if (pick.status !== "ok") return "unverified_target";
  const vacuums = vacuumsOf(snapshot);
  // "süpürge prizini kapat" speaks of the plug of that name, not of the vacuum.
  const others = snapshot.filter((e) => e.domain !== VACUUM_DOMAIN).flatMap((e) => e.names);
  const said = utterances.map((t) => {
    const u = prepareUtterance(t);
    const rest = without(u, others);
    return { u, rest, named: vacuums.filter((e) => says(u, e)) };
  });
  const last = said[said.length - 1];
  if (!last) return "unknown_target";
  const speaksOf = (s: typeof last) => s.named.length > 0 || genericSign(s.rest, op);
  // "sohbeti temizle" is about something else, also right after a vacuum command.
  if (!speaksOf(last) && folded(last.u).some((w) => WIPE.test(w))) return "unknown_target";
  const naming = [...said].reverse().find((s) => s.named.length > 0);
  if (naming && !naming.named.includes(pick.entity)) return "unknown_target";
  // With several vacuums only a name will do; with one, any clear sign.
  if (vacuums.length > 1 ? !naming : !said.some(speaksOf)) return "unknown_target";
  const about = without(last.u, pick.entity.names);
  const areas = [...new Set(snapshot.flatMap((e) => e.areas))];
  return notAsSaid(about, op, areas) ? "not_as_said" : undefined;
}
