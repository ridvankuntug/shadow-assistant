/**
 * What is open in the home (docs/19 D9): a pure sort of Home Assistant's live context into lights
 * and doors / windows / locks. Used by both jobs.
 *
 * Nothing is called closed on a guess. A state this file does not know, a door that is
 * unavailable, and a door sensor without its kind (`device_class`) are `unread`. Whether the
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
const SENSORS_UNREAD = "kapı ve pencere sensörleri";

const MAX_NAMES = 6;
const MAX_NAME_CHARS = 60;

const DOOR_SENSOR_CLASSES = new Set(["door", "window", "garage_door", "opening"]);
const DOOR_COVER_CLASSES = new Set(["door", "garage", "gate", "window"]);
/** Word beginnings (folded) that make an entity without `device_class` a possible door. */
const DOOR_WORDS = ["kapi", "pencere", "garaj", "door", "window", "gate", "garage"];

type State = "open" | "closed" | "unread";
const UNAVAILABLE = new Set(["unavailable", "unknown", ""]);

const COVER_STATES: Record<string, State> = { open: "open", opening: "open", closed: "closed", closing: "closed" };
const LOCK_STATES: Record<string, State> = {
  locked: "closed",
  locking: "closed",
  unlocked: "open",
  unlocking: "open",
  open: "open",
  opening: "open",
  jammed: "open",
};
const ON_OFF: Record<string, State> = { on: "open", off: "closed" };

const stateIn = (table: Record<string, State>, state: string): State => (Object.hasOwn(table, state) ? (table[state] as State) : "unread");
const words = (name: string): string[] => fold(cleanTurkish(name)).split(" ");

export interface OpenThings {
  /** Names as Home Assistant has them, cleaned; not cut to a number yet. */
  lights: string[];
  doors: string[];
  unread: string[];
  /** How many of each group are visible at all. */
  lightCount: number;
  doorCount: number;
}

/** One line of plain text: names are written in Home Assistant, by whoever set it up. */
export function cleanName(name: string): string {
  return clipText(name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/ +/g, " "), MAX_NAME_CHARS) || "Adsız cihaz";
}

/** `undefined`: not a door. A door-like name without `device_class` counts, its sensor state does not. */
function doorState(e: LiveEntity, state: string): State | undefined {
  if (e.domain === "lock") return stateIn(LOCK_STATES, state);
  if (e.domain !== "cover" && e.domain !== "binary_sensor") return undefined;
  const cls = deviceClass(e);
  if (cls === undefined) {
    if (!e.names.some((n) => words(n).some((w) => DOOR_WORDS.some((d) => w.startsWith(d))))) return undefined;
    // `open` / `closed` say the same for every cover; `on` / `off` mean nothing without the kind.
    return e.domain === "cover" ? stateIn(COVER_STATES, state) : "unread";
  }
  if (e.domain === "cover") return DOOR_COVER_CLASSES.has(cls) ? stateIn(COVER_STATES, state) : undefined;
  return DOOR_SENSOR_CLASSES.has(cls) ? stateIn(ON_OFF, state) : undefined;
}

function deviceClass(e: LiveEntity): string | undefined {
  const v = e.attributes.device_class;
  return typeof v === "string" && v.trim() !== "" ? v.trim().toLowerCase() : undefined;
}

export function sortOpenThings(entities: readonly LiveEntity[], lightWords: readonly string[]): OpenThings {
  const lightSet = new Set(lightWords.map((w) => fold(cleanTurkish(w))));
  const out: OpenThings = { lights: [], doors: [], unread: [], lightCount: 0, doorCount: 0 };
  for (const e of entities) {
    const name = cleanName(e.names[0] ?? "");
    const state = e.state.trim().toLowerCase();
    const isLight = e.domain === "light" || (e.domain === "switch" && e.names.some((n) => words(n).some((w) => lightSet.has(w))));
    if (isLight) {
      out.lightCount++;
      if (UNAVAILABLE.has(state)) continue; // its wall switch is off
      const s = stateIn(ON_OFF, state);
      if (s === "open") out.lights.push(name);
      else if (s === "unread") out.unread.push(name);
      continue;
    }
    const door = doorState(e, state);
    if (door === undefined) continue;
    out.doorCount++;
    if (door === "open") out.doors.push(name);
    else if (door === "unread") out.unread.push(name);
  }
  // Binary sensors, but not one with a kind: this Home Assistant does not send it, so a door could be any of them.
  const sensors = entities.filter((e) => e.domain === "binary_sensor");
  if (sensors.length > 0 && sensors.every((e) => deviceClass(e) === undefined)) out.unread.push(SENSORS_UNREAD);
  return out;
}

/** The text of `LIVE_CONTEXT_READ`, sorted. Throws JobFailure when it is not one, or shows no light and no door. */
export function readOpenThings(text: string, lightWords: readonly string[]): OpenThings {
  let entities: LiveEntity[];
  try {
    entities = parseLiveContext(text);
  } catch (err) {
    if (err instanceof LiveContextError) throw new JobFailure(HOME_UNREAD);
    throw err;
  }
  const things = sortOpenThings(entities, lightWords);
  if (things.lightCount + things.doorCount === 0) throw new JobFailure(HOME_EMPTY);
  return things;
}

/** "A, B" / "A, B, C, D, E, F ve 3 tane daha". */
export function nameList(names: readonly string[]): string {
  const more = names.length - MAX_NAMES;
  return names.slice(0, MAX_NAMES).join(", ") + (more > 0 ? ` ve ${more} tane daha` : "");
}

/** "12 ışık, 3 kapı/pencere; 1 açık": also tells the user when no door is visible to the Core. */
export function countNote(t: OpenThings): string {
  const open = t.lights.length + t.doors.length;
  const parts = [open > 0 ? `${open} açık` : "", t.unread.length > 0 ? `${t.unread.length} okunamadı` : ""].filter(Boolean);
  return `${t.lightCount} ışık, ${t.doorCount} kapı/pencere; ${parts.join(", ") || "hepsi kapalı"}`;
}
