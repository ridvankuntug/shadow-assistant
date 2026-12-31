/** What the tray's mini window shows for a state (T41.2, docs/13 §3.3). Pure; drawn by MiniApp.tsx. */
import { confirmPending, currentConfirm, derivePhase, listensWhileSpeaking, type AssistantState, type ChatMessage, type PendingConfirm } from "../assistant/state.ts";
import { CONNECTION_LABEL, MINI_JOINED_TEXT, miniNoticeText, miniOfflineText, PHASE_LABEL, sttMiniText } from "../ui/strings.ts";
import { sttStatus } from "../ui/serviceHealth.ts";
import type { TalkStatus, WakeReport } from "./miniTalk.ts";
import type { MiniView } from "./trayHost.ts";

/** An answer that is finished (speech included) stays this long, longer while the pointer is over the window. */
export const LINGER_MS = 8_000;
/** T105: one that was not spoken because of a call stays as long as it takes to read, within LINGER_MS and this. */
export const MAX_LINGER_MS = 60_000;
/** Unhurried reading, about 17 characters a second. */
const READ_MS_PER_CHAR = 60;

export type MiniInput = {
  state: AssistantState;
  talk: TalkStatus;
  /** The turn on screen (`shownTurn`); null after a new press, Esc, "Kapat" or the end of the linger time. */
  turn: string | null;
  /** The connection form was asked for: no device key yet, or "Bağlantı ayarları". */
  setup: boolean;
  /** The form was just sent: its outcome is shown. */
  joining: boolean;
};

export type MiniContent = {
  view: MiniView;
  listening: boolean;
  /** The bubble's line. */
  label: string;
  messages: ChatMessage[];
  confirm: PendingConfirm | null;
  /** An urgent item being spoken, or why nothing happened. */
  text: string | null;
  /** Offer "Bağlantı ayarları" (the Core was not reached). */
  offline: boolean;
  /** Nothing goes on any more: the window closes after `linger` (ms). */
  finished: boolean;
  linger: number;
};

/** T42: what the tray's own listener is told (trayHost.ts `wakeBusy`). `trayRecords`: the running recording is the tray's. */
export function wakeBusy(s: AssistantState, trayRecords: boolean): { busy: boolean; speaking: boolean } {
  const barred = (s.capture !== "off" && !trayRecords) || s.awaitingSpeech !== null || s.wakeTurn !== null || confirmPending(s);
  return { busy: barred || s.playing !== null, speaking: !barred && listensWhileSpeaking(s) };
}

/**
 * The turn to show: the one that runs, the "Hey Shadow" recording the Core works on (over an answer it cut off), or
 * the one that is spoken, else the one shown so far. The conversation the Core gives back
 * after a page load belongs to none, so it never opens the window.
 */
export function shownTurn(s: AssistantState, last: string | null): string | null {
  return s.activeTurn?.id ?? s.queuedTurn ?? s.wakeTurn?.id ?? s.playing ?? s.awaitingSpeech ?? last;
}

/**
 * `last` for the next `shownTurn`. Not a "Hey Shadow" recording the Core still works on: when it holds nothing, what was
 * on screen before comes back.
 */
export function keptTurn(s: AssistantState, last: string | null): string | null {
  const turn = shownTurn(s, last);
  return turn === s.wakeTurn?.id ? last : turn;
}

/**
 * T42: "Yanlış uyandı" is offered: what is on screen (`turn`: `shownTurn`) comes from the latest "Hey Shadow". Not while
 * a card waits, which is answered with its own buttons.
 */
export function offersFalseWake(s: AssistantState, report: WakeReport | null, turn: string | null): boolean {
  if (report === null || confirmPending(s)) return false;
  return report.turn === null || [turn, s.wakeTurn?.id, s.notice?.turnId].includes(report.turn);
}

export function miniContent({ state: s, talk, turn, setup, joining }: MiniInput): MiniContent {
  const status = s.connection.status;
  const none: MiniContent = { view: "hidden", listening: false, label: "", messages: [], confirm: null, text: null, offline: false, finished: false, linger: LINGER_MS };
  const recording = s.capture === "starting" || s.capture === "recording";
  // Never over an open microphone: the form shows no sign of it and Esc would not stop it.
  if (!recording && (setup || (status === "unauthorized" && (joining || talk !== "none")))) return { ...none, view: "setup" };

  const listening = talk === "waiting" || recording;
  const messages = turn === null ? [] : s.messages.filter((m) => m.turnId === turn);
  const confirm = currentConfirm(s);
  // The card stays until it is answered, also while the user answers it by voice.
  if (confirm) return { ...none, view: "panel", listening, messages, confirm, text: s.notice && miniNoticeText(s.notice) };
  if (listening) return { ...none, view: "bubble", listening, label: s.capture === "recording" ? PHASE_LABEL.listening : CONNECTION_LABEL.connecting };
  if (joining && (status === "connecting" || status === "authenticating")) return { ...none, view: "bubble", label: CONNECTION_LABEL.connecting };

  const busy = s.capture === "sending" || (turn !== null && (derivePhase(s) !== "idle" || confirmPending(s)));
  const offline = talk === "offline" || (joining && status !== "connected");
  const text = s.notice
    ? miniNoticeText(s.notice)
    : offline
      ? miniOfflineText(status)
      : talk === "stt"
        ? sttMiniText(sttStatus(s.services))
        : turn !== null && s.announcement?.id === turn
          ? s.announcement.text
          : joining
            ? MINI_JOINED_TEXT
            : null;
  if (text !== null || messages.some(readable)) return { ...none, view: "panel", messages, text, offline, finished: !busy, linger: turn !== null && s.silentAnswer === turn ? readingMs(messages) : LINGER_MS };
  return busy ? { ...none, view: "bubble", label: PHASE_LABEL.thinking } : none;
}

function readingMs(messages: ChatMessage[]): number {
  const chars = messages.reduce((n, m) => n + (m.role === "assistant" ? m.text.length : 0), 0);
  return Math.min(MAX_LINGER_MS, Math.max(LINGER_MS, chars * READ_MS_PER_CHAR));
}

/** An answer with something to read; one that only runs a tool so far is still "thinking". */
const readable = (m: ChatMessage): boolean =>
  m.role === "assistant" && (m.text.trim() !== "" || m.failed === true || m.unfinished === "lost" || m.permission !== undefined);
