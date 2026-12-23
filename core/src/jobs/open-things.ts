/**
 * What is open in the home (docs/19 D9): a pure sort of Home Assistant's live context into lights
 * and doors / windows / locks. Used by both jobs.
 *
 * Nothing is called closed on a guess. A state this file does not know, a door that is
 * unavailable, a sensor without its kind (`device_class`), a cover without it that is not closed,
 * and an entry of the list that could not be read are `unread`. An unavailable light is ignored (its
 * wall switch is off), but when no light at all can be read that is said (`lightsUnread`). Whether the
 * installed Home Assistant sends raw states and `device_class` here is not verified (docs/19).
 */
import { clipText } from "../ha-producer.js";
import { LiveContextError, parseLiveContext, type LiveEntity } from "../live-context.js";
import { LEARNABLE_SERVICE, LIVE_CONTEXT_TOOL } from "../router-config.js";
import { cleanTurkish, fold } from "../turkish.js";
import { JobFailure, type JobRead } from "./types.js";

/** The one read of the home, unfiltered. */
export const LIVE_CONTEXT_READ: JobRead = { service: LEARNABLE_SERVICE, tool: LIVE_CONTEXT_TOOL, args: {} };

export const HOME_UNREAD = "Ev durumu okunamadı.";
export const HOME_EMPTY = "Home Assistant'ta görebildiğim ışık ya da kapı yok.";
/** Lines of `unread` for what has no name to show, or none that says it is a door. */
export const UNTYPED = "türü belirsiz sensör ya da kapılar";
export const UNKNOWN_ENTRIES = "tanınmayan cihaz kayıtları";

const MAX_NAMES = 6;
const MAX_NAME_CHARS = 60;

const DOOR_SENSOR_CLASSES = new Set(["door", "window", "garage_door", "opening"]);
/** `device_class: lock` on a binary_sensor: `on` = unlocked. */
const LOCK_SENSOR_CLASS = "lock";
const DOOR_COVER_CLASSES = new Set(["door", "garage", "gate", "window"]);
/** Word beginnings (folded) that make an entity without `device_class` a possible door. */
const DOOR_WORDS = ["kapi", "pencere", "garaj", "door", "window", "gate", "garage"];

/** The same for covers that are no door. */
const SHADE_WORDS = ["perde", "jaluzi", "panjur", "tente", "curtain", "blind", "shade", "shutter", "awning"];
/** "stor" with its Turkish endings; not "Storage" or "Store". */
const STOR = /^stor(?:u|un|unu|una|unda|undan|a|da|dan|lar.*)?\d*$/;

type State = "open" | "closed" | "unread";
/** An empty state is not one of these: Home Assistant did not say "unavailable", the field is missing. */
const UNAVAILABLE = new Set(["unavailable", "unknown"]);

// Closed is only what has arrived there: a door still closing or a lock still locking may stop half way.
const COVER_STATES: Record<string, State> = { open: "open", opening: "open", closed: "closed", closing: "open" };
const LOCK_STATES: Record<string, State> = {
  locked: "closed",
  locking: "open",
  unlocked: "open",
  unlocking: "open",
  open: "open",
  opening: "open",
  jammed: "open",
};
const ON_OFF: Record<string, State> = { on: "open", off: "closed" };

const stateIn = (table: Record<string, State>, state: string): State => (Object.hasOwn(table, state) ? (table[state] as State) : "unread");
const words = (name: string): string[] => fold(cleanTurkish(name)).split(" ");
const named = (e: LiveEntity, starts: readonly string[]): boolean => e.names.some((n) => words(n).some((w) => starts.some((s) => w.startsWith(s))));
const shade = (e: LiveEntity): boolean => named(e, SHADE_WORDS) || e.names.some((n) => words(n).some((w) => STOR.test(w)));

export interface OpenThings {
  /** Names as Home Assistant has them, cleaned; not cut to a number yet. */
  lights: string[];
  doors: string[];
  unread: string[];
  /** How many of each group are visible at all. */
  lightCount: number;
  doorCount: number;
  /** There are lights and every one is unavailable: nothing is known about them. No reason for a card by itself. */
  lightsUnread: boolean;
}

/** One line of plain text: names are written in Home Assistant, by whoever set it up. */
export function cleanName(name: string): string {
  return clipText(name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/ +/g, " "), MAX_NAME_CHARS) || "Adsız cihaz";
}

/** `undefined`: not a door; `untyped`: it may be one, nothing says so. */
function doorState(e: LiveEntity, domain: string, state: string): State | "untyped" | undefined {
  if (domain === "lock") return stateIn(LOCK_STATES, state);
  if (domain !== "cover" && domain !== "binary_sensor") return undefined;
  const cls = deviceClass(e);
  if (cls === undefined) {
    const door = named(e, DOOR_WORDS);
    // `on` / `off` mean nothing without the kind; `open` / `closed` say the same for every cover.
    if (domain === "binary_sensor") return door ? "unread" : "untyped";
    const s = stateIn(COVER_STATES, state);
    if (door) return s;
    return s === "closed" || shade(e) ? undefined : "untyped";
  }
  if (domain === "cover") return DOOR_COVER_CLASSES.has(cls) ? stateIn(COVER_STATES, state) : undefined;
  return DOOR_SENSOR_CLASSES.has(cls) || cls === LOCK_SENSOR_CLASS ? stateIn(ON_OFF, state) : undefined;
}

function deviceClass(e: LiveEntity): string | undefined {
  const v = e.attributes.device_class;
  return typeof v === "string" && v.trim() !== "" ? v.trim().toLowerCase() : undefined;
}

export function sortOpenThings(entities: readonly LiveEntity[], lightWords: readonly string[]): OpenThings {
  const lightSet = new Set(lightWords.map((w) => fold(cleanTurkish(w))));
  const out: OpenThings = { lights: [], doors: [], unread: [], lightCount: 0, doorCount: 0, lightsUnread: false };
  let untyped = false;
  let lightsAway = 0;
  for (const e of entities) {
    const domain = e.domain.trim().toLowerCase();
    const name = cleanName(e.names[0] ?? "");
    const state = e.state.trim().toLowerCase();
    const isLight = domain === "light" || (domain === "switch" && e.names.some((n) => words(n).some((w) => lightSet.has(w))));
    if (isLight) {
      out.lightCount++;
      if (UNAVAILABLE.has(state)) {
        lightsAway++; // its wall switch is off
        continue;
      }
      const s = stateIn(ON_OFF, state);
      if (s === "open") out.lights.push(name);
      else if (s === "unread") out.unread.push(name);
      continue;
    }
    const door = doorState(e, domain, state);
    if (door === "untyped") untyped = true;
    if (door === undefined || door === "untyped") continue;
    out.doorCount++;
    if (door === "open") out.doors.push(name);
    else if (door === "unread") out.unread.push(name);
  }
  if (untyped) out.unread.push(UNTYPED);
  out.lightsUnread = lightsAway > 0 && lightsAway === out.lightCount;
  return out;
}

/** The text of `LIVE_CONTEXT_READ`, sorted. Throws JobFailure when it is not one, or shows no light and no door. */
export function readOpenThings(text: string, lightWords: readonly string[]): OpenThings {
  let entities: LiveEntity[];
  let skipped = 0;
  try {
    entities = parseLiveContext(text, () => skipped++);
  } catch (err) {
    if (err instanceof LiveContextError) throw new JobFailure(HOME_UNREAD);
    throw err;
  }
  // A blank domain says as little as a missing one; the parser keeps it, tier 0 has no use for it.
  const known = entities.filter((e) => e.domain.trim() !== "");
  skipped += entities.length - known.length;
  const things = sortOpenThings(known, lightWords);
  if (things.lightCount + things.doorCount === 0) throw new JobFailure(HOME_EMPTY);
  if (skipped > 0) things.unread.push(UNKNOWN_ENTRIES);
  return things;
}

/** "A, B" / "A, B, C, D, E, F ve 3 tane daha". */
export function nameList(names: readonly string[]): string {
  const more = names.length - MAX_NAMES;
  return names.slice(0, MAX_NAMES).join(", ") + (more > 0 ? ` ve ${more} tane daha` : "");
}

/** "2 şey açık, 1 şey okunamadı"; empty when all is closed. Never a name: it goes into titles. */
export function openSummary(t: OpenThings): string {
  const open = t.lights.length + t.doors.length;
  return [open > 0 ? `${open} şey açık` : "", t.unread.length > 0 ? `${t.unread.length} şey okunamadı` : ""].filter(Boolean).join(", ");
}

/** "12 ışık, 3 kapı/pencere; 1 açık": also tells the user when no door is visible to the Core. */
export function countNote(t: OpenThings): string {
  const open = t.lights.length + t.doors.length;
  const parts = [open > 0 ? `${open} açık` : "", t.unread.length > 0 ? `${t.unread.length} okunamadı` : "", t.lightsUnread ? "ışıklar okunamadı" : ""].filter(Boolean);
  return `${t.lightCount} ışık, ${t.doorCount} kapı/pencere; ${parts.join(", ") || "hepsi kapalı"}`;
}
