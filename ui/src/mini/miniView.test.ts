import { describe, expect, it } from "vitest";
import { initialState, reducer, type Action, type AssistantState } from "../assistant/state.ts";
import type { ServerMessage } from "../protocol/types.ts";
import { MINI_JOINED_TEXT, miniOfflineText } from "../ui/strings.ts";
import { keptTurn, LINGER_MS, MAX_LINGER_MS, miniContent, offersFalseWake, shownTurn, wakeBusy, type MiniInput } from "./miniView.ts";

const srv = (msg: ServerMessage): Action => ({ type: "server", msg });
const connected: Action = { type: "status", ev: { status: "connected", attempt: 0 } };

/** Runs the actions as the window does: the turn on screen follows the state. */
function run(actions: Action[], opts: Partial<Omit<MiniInput, "state">> = {}) {
  let state: AssistantState = initialState;
  let turn: string | null = opts.turn ?? null;
  for (const a of [connected, ...actions]) {
    state = reducer(state, a);
    turn = shownTurn(state, turn);
  }
  return miniContent({ state, talk: "none", setup: false, joining: false, ...opts, turn });
}

const asked: Action[] = [{ type: "audio_sent", id: "t1" }, srv({ type: "state", state: "thinking" }), srv({ type: "transcript", id: "t1", text: "ışığı aç" })];
const answered: Action[] = [...asked, srv({ type: "assistant_delta", id: "t1", text: "Açtım." })];
const done: Action[] = [...answered, srv({ type: "assistant_done", id: "t1", text: "Açtım." }), srv({ type: "state", state: "idle" })];
const card: Action[] = [
  ...asked,
  srv({ type: "state", state: "awaiting_confirm" }),
  srv({ type: "confirm_request", id: "t1", requestId: "r1", tool: "lock", summary: "Kapı açılsın mı?", expiresAt: 1 }),
];

describe("mini window view", () => {
  it("shows nothing while idle, also with the conversation given back after a load", () => {
    expect(run([]).view).toBe("hidden");
    const restored = run([
      { type: "restore_requested", id: "c1" },
      srv({ type: "conversation", id: "c1", items: [{ id: "old", ts: 1, role: "assistant", text: "Eski cevap." }], forgotten: 0 }),
    ]);
    expect(restored.view).toBe("hidden");
  });

  it("a bubble while waiting, listening and thinking; Esc is wanted only until it is sent", () => {
    expect(run([], { talk: "waiting" })).toMatchObject({ view: "bubble", listening: true });
    expect(run([{ type: "capture", state: "recording" }])).toMatchObject({ view: "bubble", listening: true, label: "Dinliyorum" });
    expect(run([{ type: "capture", state: "sending" }])).toMatchObject({ view: "bubble", listening: false });
    expect(run(asked)).toMatchObject({ view: "bubble", listening: false, finished: false });
    expect(run([...asked, srv({ type: "tool", id: "t1", name: "light", status: "started" })]).view).toBe("bubble");
  });

  it("grows with the answer; finished only when the turn and its speech are over", () => {
    expect(run(answered)).toMatchObject({ view: "panel", finished: false });
    expect(run([...done, { type: "playback_started", id: "t1" }])).toMatchObject({ view: "panel", finished: false });
    const end = run([...done, { type: "playback_started", id: "t1" }, { type: "playback_ended", id: "t1" }]);
    expect(end).toMatchObject({ view: "panel", finished: true });
    expect(end.messages.map((m) => m.text)).toEqual(["ışığı aç", "Açtım."]);
  });

  it("an answer that a call kept silent stays as long as it takes to read, within bounds; others as before (T105)", () => {
    const answer = (chars: number, silent: string | null) =>
      run([
        ...asked,
        srv({ type: "assistant_done", id: "t1", text: "a".repeat(chars) }),
        srv({ type: "state", state: "idle" }),
        ...(silent ? [{ type: "answer_silent", id: silent } as const] : []),
      ]);
    expect(answer(500, "t1")).toMatchObject({ finished: true, linger: 30_000 });
    expect(answer(10, "t1").linger).toBe(LINGER_MS);
    expect(answer(5_000, "t1").linger).toBe(MAX_LINGER_MS);
    expect(answer(500, null).linger).toBe(LINGER_MS);
    expect(answer(500, "t0").linger).toBe(LINGER_MS);
  });

  it("a new recording shrinks it; a cancelled one leaves nothing", () => {
    expect(run([...done, { type: "capture", state: "recording" }]).view).toBe("bubble");
    let state = [connected, ...done].reduce(reducer, initialState);
    state = reducer(reducer(state, { type: "capture", state: "recording" }), { type: "capture", state: "off" });
    expect(miniContent({ state, talk: "none", turn: null, setup: false, joining: false }).view).toBe("hidden");
  });

  it("a card stays until it is answered, also while it is answered by voice", () => {
    expect(run(card)).toMatchObject({ view: "panel", finished: false, confirm: { requestId: "r1" } });
    expect(run([...card, { type: "capture", state: "recording" }])).toMatchObject({ view: "panel", listening: true, confirm: { requestId: "r1" } });
    expect(run([...card, srv({ type: "confirm_resolved", requestId: "r1", approved: true, by: "button" })]).confirm).toBeNull();
  });

  it("shows an urgent item while it is spoken, not the answer before it", () => {
    const spoken = run([...done, { type: "speech_requested", id: "a1", announcement: "Kapı açık." }, { type: "playback_started", id: "a1" }]);
    expect(spoken).toMatchObject({ view: "panel", text: "Kapı açık.", messages: [], finished: false });
  });

  it("says why nothing happened, then may close", () => {
    expect(run([{ type: "notice", notice: { code: "too_short" } }])).toMatchObject({ view: "panel", finished: true, offline: false });
    expect(run([], { talk: "stt" })).toMatchObject({ view: "panel", finished: true });
    expect(run([{ type: "status", ev: { status: "reconnecting", attempt: 1 } }], { talk: "offline" })).toMatchObject({
      view: "panel",
      text: miniOfflineText("reconnecting"),
      offline: true,
      finished: true,
    });
  });

  it("an open microphone always has the listening view, whatever else is up", () => {
    const refused: Action = { type: "status", ev: { status: "unauthorized", attempt: 0 } };
    for (const state of ["starting", "recording"] as const) {
      for (const before of [[], done, card, [refused]]) {
        for (const setup of [false, true]) {
          for (const joining of [false, true]) {
            const c = run([...before, { type: "capture", state }], { setup, joining });
            expect(c).toMatchObject({ listening: true, finished: false, view: before === card ? "panel" : "bubble" });
          }
        }
      }
    }
  });

  it("the connection form: when asked for, or when the key is refused after a press or a submit", () => {
    const refused: Action = { type: "status", ev: { status: "unauthorized", attempt: 0 } };
    expect(run([], { setup: true }).view).toBe("setup");
    expect(run([refused], { talk: "waiting" }).view).toBe("setup");
    expect(run([refused], { joining: true }).view).toBe("setup");
    expect(run([refused]).view).toBe("hidden"); // never by itself
    expect(run([{ type: "status", ev: { status: "connecting", attempt: 0 } }], { joining: true }).view).toBe("bubble");
    expect(run([], { joining: true })).toMatchObject({ view: "panel", text: MINI_JOINED_TEXT, finished: true });
  });
});

it("“Hey Shadow”: thinking while the Core has not answered yet, also with nothing running (T42)", () => {
  const state = { ...initialState, wakeTurn: { id: "t1", over: null } };
  expect(shownTurn(state, null)).toBe("t1");
  expect(miniContent({ state: { ...state, connection: { status: "connected" } as AssistantState["connection"] }, talk: "none", turn: "t1", setup: false, joining: false })).toMatchObject({ view: "bubble", finished: false });
});

it("“Hey Shadow” while an answer is spoken: listening, thinking, then the answer again or the new one; never hidden", () => {
  const messages = [{ key: "1", turnId: "t1", role: "assistant", text: "Uzun bir cevap." }] as unknown as AssistantState["messages"];
  const speaking = { ...initialState, connection: { ...initialState.connection, status: "connected" }, messages, playing: "t1" } as AssistantState;
  const view = (patch: Partial<AssistantState>) => {
    const state = { ...speaking, ...patch };
    const { view, listening } = miniContent({ state, talk: "none", turn: shownTurn(state, "t1"), setup: false, joining: false });
    return [view, listening];
  };
  expect(view({})).toEqual(["panel", false]);
  expect(view({ capture: "recording" })).toEqual(["bubble", true]);
  expect(view({ wakeTurn: { id: "t2", over: "t1" } })).toEqual(["bubble", false]);
  expect(view({ playing: null, wakeTurn: null })).toEqual(["panel", false]);
});

it("“Yanlış uyandı” is offered only for what the latest wake led to, and not over a card", () => {
  const s = { ...initialState, wakeTurn: { id: "w1", over: "t1" } } as AssistantState;
  expect(offersFalseWake(initialState, null, "t1")).toBe(false);
  expect(offersFalseWake(initialState, { turn: null }, "t1")).toBe(true); // recorded over an older answer
  expect(offersFalseWake(s, { turn: "w1" }, "t1")).toBe(true); // the Core listens to it, the older turn runs on
  expect(offersFalseWake(initialState, { turn: "w1" }, "w1")).toBe(true);
  expect(offersFalseWake(initialState, { turn: "w1" }, "t1")).toBe(false); // the older answer again, or a pressed turn
  expect(offersFalseWake(initialState, { turn: "w1" }, null)).toBe(false);
  expect(offersFalseWake({ ...initialState, notice: { code: "stt_failed", turnId: "w1" } }, { turn: "w1" }, null)).toBe(true);
  expect(offersFalseWake({ ...initialState, serverState: "awaiting_confirm" }, { turn: "w1" }, "w1")).toBe(false);
  // The running turn asks while the next wake is still being recorded.
  expect(offersFalseWake({ ...initialState, serverState: "awaiting_confirm" }, { turn: null }, "t1")).toBe(false);
});

it("the tray listens while Shadow speaks only when that is wanted and nothing else forbids it", () => {
  const s = { ...initialState, playing: "t1", wakewordWhileSpeaking: true, messages: [{ key: "1", turnId: "t1", role: "assistant", text: "Her şey yolunda." }] } as unknown as AssistantState;
  const busy = (patch: object, trayRecords = false) => wakeBusy({ ...s, ...patch }, trayRecords);
  expect(busy({})).toEqual({ busy: true, speaking: true });
  expect(busy({ capture: "recording" }, true)).toEqual({ busy: true, speaking: true });
  expect(busy({ playing: null })).toEqual({ busy: false, speaking: false });
  for (const patch of [
    { wakewordWhileSpeaking: false },
    { wakewordWhileSpeaking: undefined }, // an older Core
    { capture: "recording" },
    { serverState: "awaiting_confirm" },
    { wakeTurn: { id: "t2", over: "t1" } },
    { messages: [{ turnId: "t1", role: "assistant", text: "Bana “Hey Shadow” de." }] },
    { announcement: { id: "t1", text: "Shadow güncellendi." } },
    { messages: [] }, // a voice sample: its text is in no message
    { messages: [{ turnId: "t1", role: "assistant", text: "Her şey", partial: true }] },
    { clipAgain: "t1" }, // after a wake that led to nothing
  ]) {
    expect(busy(patch), JSON.stringify(patch)).toEqual({ busy: true, speaking: false });
  }
  expect(busy({ clipAgain: "t0" }).speaking).toBe(true);
  // Another turn's words, and the user's own, do not count.
  expect(busy({ messages: [...s.messages, { turnId: "t0", role: "assistant", text: "Hey!" }, { turnId: "t1", role: "user", text: "hey shadow" }] }).speaking).toBe(true);
});

it("a spoken notification cut off by a wake that led to nothing is on screen again", () => {
  let last: string | null = null;
  const at = (patch: Partial<AssistantState>) => {
    const state = { ...initialState, connection: { ...initialState.connection, status: "connected" }, announcement: { id: "n1", text: "Kapı açık kaldı." }, ...patch } as AssistantState;
    const turn = shownTurn(state, last);
    last = keptTurn(state, last);
    return miniContent({ state, talk: "none", turn, setup: false, joining: false });
  };
  expect(at({ playing: "n1" }).text).toBe("Kapı açık kaldı.");
  expect(at({ capture: "recording" }).view).toBe("bubble"); // its only clip has ended
  expect(at({ wakeTurn: { id: "t2", over: null } })).toMatchObject({ view: "bubble", listening: false });
  expect(at({})).toMatchObject({ view: "panel", text: "Kapı açık kaldı.", finished: true });
  // A command: from then on its own answer.
  at({ wakeTurn: { id: "t3", over: null } });
  at({ activeTurn: { id: "t3", seen: false } });
  expect(last).toBe("t3");
});
