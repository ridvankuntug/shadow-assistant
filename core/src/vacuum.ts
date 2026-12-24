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
 * sentence is not recognised as a wish for exactly this command (another command, a negation, a
 * time, a room, words the gate does not know).
 */
export type VacuumRaise = "unknown_target" | "unverified_target" | "not_as_said";

// All expressions below run on folded words (turkish.ts `fold`): "ı" is "i", "ü" is "u".

/** Endings that make a verb stem a wish by itself: "başlat", "-ın", "-sın", "-sana", "-alım", "-ıver(sin)". */
const WISH = "(?:y?[iu]n(?:[iu]z)?|s[iu]n(?:l[ae]r)?|s[ae]n[ae]|y?[ae]l[iu]m|y?[iu]ver(?:s[iu]n|in)?)?";
/** Endings that need "mısın" after them: "başlatır", "başlatabilir", "başlatıverir". */
const POLITE = "(?:[aeiu]?r|y?[ae]bilir|y?[iu]verir)";
/** "başlatmanı", "başlatmanızı": a wish only before "istiyorum". */
const WANTED = "m[ae]n[iu](?:z[iu])?";
const YOU = /^m[iu]s[iu]n(?:[iu]z)?$/;

export interface Verb {
  wish: RegExp;
  polite: RegExp;
  wanted: RegExp;
}
export const verb = (stems: string): Verb => ({
  wish: new RegExp(`^(?:${stems})${WISH}$`),
  polite: new RegExp(`^(?:${stems})${POLITE}$`),
  wanted: new RegExp(`^(?:${stems})${WANTED}$`),
});

const START_STEMS = "baslat|basla|calistir|calis|supur|temizle";
const STOP_STEMS = "durdur|duraklat|dur|beklet|bekle|kes|birak";
const RETURN_STEMS = "bitir|bit|sonlandir|dondur|don|gonder|gi[td]|gec";
const START = verb(START_STEMS);
const SETTLE = verb(`${STOP_STEMS}|${RETURN_STEMS}`);
const DO = verb("yap");
/** "aç" / "kapat": a vacuum command only with the vacuum in the same clause. */
const OPEN = verb("ac");
const SHUT = verb("kapat");
/** "devam et", "ara ver": the helper verb after its noun. */
const GO_ON = verb("e[td]");
const GIVE = verb("ver");

/** The word at `i` is a wish form of `v` (a polite or "istiyorum" form only with the word that makes it one). */
export function wishes(words: readonly string[], i: number, v: Verb): boolean {
  const w = words[i] ?? "";
  const next = words[i + 1] ?? "";
  return v.wish.test(w) || (v.polite.test(w) && YOU.test(next)) || (v.wanted.test(w) && next === "istiyorum");
}

const ALL_STEMS = `${START_STEMS}|${STOP_STEMS}|${RETURN_STEMS}|yap|ac|kapat|et|ver`;
/** Any "-ma / -me / -mı(yor)" of a command verb, "-ama" included: "başlatma", "başlatmayalım", "başlatmamanı", "başlatamazsın". */
const NEGATED = new RegExp(`^(?:${ALL_STEMS})y?[ae]?m[aeiu]`);
/** Its positive look-alikes: "süpürmeye", "süpürmeyi", "durdurmak", "başlatmanı". */
const VERB_NOUN = new RegExp(`^(?:${ALL_STEMS})m(?:[ae](?:y[aeiu]|k)|[ae]n[iu](?:z[iu])?)$`);
/** "süpürme işini": the word before it is a noun, not "don't sweep". */
const WORK = /^is(?:i|ini|lemi|lemini)$/;
export const REFUSALS: ReadonlySet<string> = new Set(["istemiyorum", "istemem", "gerek", "sakin", "asla", "degil", "vazgec", "vazgectim", "yok", "bosver", "iptal"]);

/** "süpür", "süpürge", "süpürmeyi" …; not "süpürgelik" (a baseboard). */
const SWEEP = /^supur(?!gelik)/;
const CLEANING = /^temizli[kg]/;
const WIPE = /^temizle/;
/** Command verbs that make a "temizlik" next to them a command, not a topic ("temizlik listesi"). */
const COMMAND = /^(?:basla|yap|dur|bekle|bitir|bitsin|sonlandir|calis)/;
const DOCK = /^(?:istasyon|sarj)/;
const GO = /^(?:don|git|gonder)/;
/** Words that may stand around a command without changing what it is about. */
const ADVERBS: ReadonlySet<string> = new Set([
  ...["lutfen", "hadi", "haydi", "acaba", "bakalim", "hemen", "simdi", "artik", "bir", "biraz", "tekrar", "yeniden", "yine", "bana", "tamam", "evet", "peki"],
  ...["guzel", "guzelce", "iyice", "soyle", "su", "bu", "o", "onu", "sunu", "bizim", "komple", "tamamen", "canim", "sen"],
]);
/** The whole home as an object: "evi", "her yeri", "ortalığı". */
const WHOLE_HOME: ReadonlySet<string> = new Set(["ev", "evi", "evin", "evde", "icini", "tum", "butun", "tamamini", "her", "yeri", "yerini", "heryeri", "ortaligi", "etrafi", "yerleri"]);
/** The vacuum and its work as plain words of a command. */
const VACUUM_WORD = /^(?:supurge(?:yi|ye|si|sini|m|mi|miz|mizi)?|robot(?:u|unu|um|umu|umuz|umuzu)?|temizli(?:k|gi|ge|gini)|(?:supur|temizle|calis)m[ae]y[aeiu]|devam|istiyorum)$/;

const TIME_WORDS: ReadonlySet<string> = new Set([
  ...["yarin", "sonra", "once", "aksam", "gece", "sabah", "ogle", "ogleden", "ikindi", "dakika", "dk", "saat", "gun", "gunde", "gunluk", "hafta", "haftada", "haftalik", "haftaya", "ay", "ayda"],
  ...["birazdan", "pazartesi", "sali", "carsamba", "persembe", "cuma", "cumartesi", "pazar"],
]);
const NUMBER = "bir|iki|uc|dort|bes|alti|yedi|sekiz|dokuz|on|yarim|bucuk";
/** "beşte", "birde", "onda", "buçukta": an hour without the word "saat" ("onda" may mean "on it": then it asks once too often). */
const HOUR = new RegExp(`^(?:${NUMBER})[dt][ae]$`);
/** The same as two words, as speech recognition writes it: "bir de". */
const HOUR_SPLIT = new RegExp(`(?:^| )(?:${NUMBER}) [dt][ae](?: |$)`);
/** "ben çıkınca", "çıkarken", "çıktığımda": a condition, not now. */
const CONDITION = /(?:.[iu]nc[ae]|.ken|[dt][iu]g[iu][a-z]*d[ae])$/;
const ROOM = /^(?:oda|salon|mutfa[kg]|banyo|koridor|antre|balkon|teras|tuvalet|kiler|ofis|bodrum)/;
const ROOM_WORDS: ReadonlySet<string> = new Set(["hol", "kat"]);
/** Things that are stopped or closed too: with one of them in the clause the command is not surely the vacuum's. */
const OTHER_THING = /^(?:priz|isi[kg]|lamba|televizyon|tv|muzi[kg]|sarki|video|film|ses|bilgisayar|alarm|zamanlayici|radyo)/;

/** One clause of an utterance: folded words, where the vacuum's and other devices' names are marked. */
interface Clause {
  /** `VAC` / `OTHER` stand for every word of a vacuum's / another device's name. */
  words: string[];
  /** The unmarked words, with their stem forms. */
  rest: Utterance;
  named: ReadonlySet<LiveEntity>;
}
const VAC = "<vacuum>";
const OTHER = "<other>";

/** Marks the names said in one clause; of overlapping names the longest counts, and of equals the other device's. */
function markNames(text: string, entities: readonly LiveEntity[]): Clause {
  const u = prepareUtterance(text);
  const runs = entities
    .flatMap((e) =>
      e.names.flatMap((n) => {
        const words = key(n).split(" ").filter(Boolean);
        return runStarts(u, words).map((at) => ({ e, at, len: words.length }));
      }),
    )
    .sort((a, b) => b.len - a.len || Number(a.e.domain === VACUUM_DOMAIN) - Number(b.e.domain === VACUUM_DOMAIN));
  const owner = new Map<number, (typeof runs)[number]>();
  const named = new Set<LiveEntity>();
  for (const r of runs) {
    const at = Array.from({ length: r.len }, (_, i) => r.at + i);
    const taken = at.map((i) => owner.get(i)).filter((o) => o !== undefined);
    // The same words may name several vacuums: all of them count as named.
    const shared = taken.length === r.len && taken.every((o) => o.at === r.at && o.len === r.len && o.e.domain === VACUUM_DOMAIN);
    if (taken.length > 0 && !(shared && r.e.domain === VACUUM_DOMAIN)) continue;
    if (taken.length === 0) at.forEach((i) => owner.set(i, r));
    if (r.e.domain === VACUUM_DOMAIN) named.add(r.e);
  }
  const free = u.words.map((_, i) => !owner.has(i));
  return {
    words: u.words.map((w, i) => (free[i] ? fold(w) : owner.get(i)?.e.domain === VACUUM_DOMAIN ? VAC : OTHER)),
    rest: { words: u.words.filter((_, i) => free[i]), forms: u.forms.filter((_, i) => free[i]) },
    named,
  };
}

/** The clauses of a raw utterance: at sentence marks, commas and "ve". A colon or a quote does not split: what it introduces is a quotation. */
const clausesOf = (text: string, entities: readonly LiveEntity[]) =>
  text
    .split(/[.,;!?\n]+|\sve\s/iu)
    .filter((c) => c.trim() !== "")
    .map((c) => markNames(c, entities));

const hasForm = (u: Utterance, set: ReadonlySet<string>) => u.forms.some((f) => [...f].some((x) => set.has(x)));

/** The clause speaks of the vacuum: its name, or "süpür…", "robot", "temizliği başlat", "evi temizle", "istasyona dön". */
function speaksOfVacuum(c: Clause): boolean {
  const { words } = c;
  if (c.named.size > 0 || words.some((w) => SWEEP.test(w)) || hasForm(c.rest, new Set(["robot"]))) return true;
  const plain = words.filter((w) => !ADVERBS.has(w));
  const near = plain.filter((w) => !WHOLE_HOME.has(w) && !YOU.test(w));
  if (near.some((w, i) => CLEANING.test(w) && [near[i - 1], near[i + 1]].some((n) => n !== undefined && COMMAND.test(n)))) return true;
  if (plain.some((w) => WIPE.test(w)) && plain.every((w) => WIPE.test(w) || WHOLE_HOME.has(w) || COMMAND.test(w) || YOU.test(w))) return true;
  return plain.some((w, i) => DOCK.test(w) && GO.test(plain[i + 1] ?? ""));
}

/** The words of the clause that make it a wish to start (`start`) or to stop / send home (`settle`). */
function wishAt(c: Clause, kind: "start" | "settle"): boolean[] {
  const { words } = c;
  const here = speaksOfVacuum(c);
  return words.map((w, i) =>
    kind === "start"
      ? wishes(words, i, START) || (wishes(words, i, DO) && words.some((x) => CLEANING.test(x))) || (here && wishes(words, i, OPEN)) || (words[i - 1] === "devam" && wishes(words, i, GO_ON))
      : wishes(words, i, SETTLE) || (here && wishes(words, i, SHUT)) || (words[i - 1] === "ara" && wishes(words, i, GIVE)),
  );
}

/** Nothing in the clause but the command itself: a wish, the vacuum, the whole home and small words. */
function onlyCommand(c: Clause, kind: "start" | "settle"): boolean {
  const wish = wishAt(c, kind);
  return (
    wish.includes(true) &&
    c.words.every((w, i) => wish[i] || w === VAC || VACUUM_WORD.test(w) || ADVERBS.has(w) || WHOLE_HOME.has(w) || YOU.test(w) || (kind === "settle" && (w === "ara" || DOCK.test(w) || w === "yerine")))
  );
}

/**
 * The utterance is a wish for exactly this command. `start` is the strict one: a clause with
 * nothing in it but the command, no wish to stop anywhere, and no other clause that says anything
 * more: a condition ("yağmur yağarsa, …"), a quotation or a withdrawal ("…, şaka yaptım") asks. For `stop` and `return` a wish for
 * either will do, also between other words when the same clause speaks of the vacuum.
 */
function wishesFor(clauses: readonly Clause[], op: VacuumOp): boolean {
  if (op === "start") {
    return (
      clauses.some((c) => onlyCommand(c, "start")) &&
      clauses.every((c) => !wishAt(c, "settle").includes(true) && (onlyCommand(c, "start") || c.words.every((w) => w === VAC || VACUUM_WORD.test(w) || ADVERBS.has(w))))
    );
  }
  return clauses.some(
    (c) => onlyCommand(c, "settle") || (speaksOfVacuum(c) && wishAt(c, "settle").includes(true) && !c.words.some((w) => w === OTHER || OTHER_THING.test(w))),
  );
}

/** A negation, a time or (start) a room anywhere in the utterance. */
function limited(clauses: readonly Clause[], op: VacuumOp, areas: readonly string[]): boolean {
  return clauses.some(({ words, rest }) => {
    if (words.some((w, i) => (NEGATED.test(w) && !VERB_NOUN.test(w) && !WORK.test(words[i + 1] ?? "")) || REFUSALS.has(w) || HOUR.test(w) || CONDITION.test(w) || /^\d/.test(w))) return true;
    if (HOUR_SPLIT.test(words.join(" ")) || hasForm(rest, TIME_WORDS)) return true;
    if (op !== "start") return false;
    if (words.some((w) => ROOM.test(w)) || hasForm(rest, ROOM_WORDS)) return true;
    // An area that is itself a word for the whole home ("Ev") is no single room.
    return areas.some((a) => !WHOLE_HOME.has(key(a)) && runStarts(rest, key(a).split(" ").filter(Boolean)).length > 0);
  });
}

/**
 * Whether a vacuum call may run without a card, from the user's own words (`utterances`: the
 * gate's window, oldest first, the current turn last; never assistant or tool text). An allow
 * list: the current utterance must be a wish for this very command (`wishesFor`), and the vacuum
 * must be named in it or in the window. Whatever is not recognised asks. The question lock runs
 * before this. Only ever raises.
 */
export function vacuumGate(input: { op?: unknown; name?: unknown }, utterances: readonly string[], snapshot: readonly LiveEntity[] | undefined): VacuumRaise | undefined {
  const op = VACUUM_OPS.find((o) => o === input.op);
  if (!snapshot || op === undefined || (input.name !== undefined && typeof input.name !== "string")) return "unverified_target";
  const pick = pickVacuum(snapshot, input.name);
  if (pick.status !== "ok") return "unverified_target";
  const said = utterances.map((t) => clausesOf(t, snapshot));
  const last = said[said.length - 1] ?? [];
  const speaksNow = last.some(speaksOfVacuum);
  // "sohbeti temizle" is about something else, also right after a vacuum command.
  if (!speaksNow && last.some((c) => c.words.some((w) => WIPE.test(w)))) return "unknown_target";
  // The latest utterance with a vacuum's name decides which one is meant; with several vacuums only a name will do.
  const naming = [...said].reverse().find((cs) => cs.some((c) => c.named.size > 0));
  if (naming && !naming.some((c) => c.named.has(pick.entity))) return "unknown_target";
  if (vacuumsOf(snapshot).length > 1 ? !naming : !said.some((cs) => cs.some(speaksOfVacuum))) return "unknown_target";
  const areas = [...new Set(snapshot.flatMap((e) => e.areas))];
  if (limited(last, op, areas)) return "not_as_said";
  if (wishesFor(last, op)) return undefined;
  return speaksNow ? "not_as_said" : "unknown_target";
}
