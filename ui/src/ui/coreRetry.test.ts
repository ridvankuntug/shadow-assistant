import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellCoreStatus } from "../platform/types.ts";
import { CoreRetry, RETRY_MIN_MS, RETRY_TIMEOUT_MS } from "./coreRetry.ts";
import { CoreScreen } from "./CoreScreen.tsx";
import { coreScreenView } from "./coreScreen.ts";

const down: ShellCoreStatus = { state: "unreachable", address: "h:1" };

describe("CoreRetry (T83.1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 2, 9, 5, 7));
  });
  afterEach(() => vi.useRealTimers());

  function setup() {
    const retry = new CoreRetry();
    const shown: ShellCoreStatus[] = [];
    const ask = vi.fn();
    return { retry, shown, ask, send: (s: ShellCoreStatus) => retry.status(s, (x) => shown.push(x)) };
  }

  it("a fast failure keeps the indicator for RETRY_MIN_MS, then shows the screen with a note", () => {
    const { retry, shown, ask, send } = setup();
    retry.start(ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(retry.view()).toEqual({ retrying: true, note: null });
    vi.advanceTimersByTime(20);
    send(down);
    vi.advanceTimersByTime(RETRY_MIN_MS - 21);
    expect(retry.view().retrying).toBe(true);
    expect(shown).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(retry.view()).toEqual({ retrying: false, note: "Yeniden denendi, yine bağlanılamadı (09:05:07)." });
    expect(shown).toEqual([down]);
    // Nothing is left to fire.
    vi.advanceTimersByTime(RETRY_TIMEOUT_MS);
    expect(shown).toHaveLength(1);
    expect(retry.view().note).toContain("yine bağlanılamadı");
  });

  it("a second press while one runs asks nothing; after the result it asks again", () => {
    const { retry, ask, send } = setup();
    retry.start(ask);
    retry.start(ask);
    expect(ask).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    send(down);
    expect(retry.view().retrying).toBe(false);
    retry.start(ask);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(retry.view()).toEqual({ retrying: true, note: null });
  });

  it("success leaves no note; of two results in the hold the last one counts", () => {
    const { retry, shown, ask, send } = setup();
    retry.start(ask);
    send(down);
    send({ state: "ok" });
    vi.advanceTimersByTime(RETRY_MIN_MS);
    expect(shown).toEqual([{ state: "ok" }]);
    expect(retry.view()).toEqual({ retrying: false, note: null });
  });

  it("without any answer the button works again after RETRY_TIMEOUT_MS; a late answer is still shown", () => {
    const { retry, shown, ask, send } = setup();
    retry.start(ask);
    vi.advanceTimersByTime(RETRY_TIMEOUT_MS);
    expect(retry.view()).toEqual({ retrying: false, note: "Denemeden yanıt gelmedi. Yeniden deneyebilirsin." });
    send({ state: "ok" });
    expect(shown).toEqual([{ state: "ok" }]);
    expect(retry.view().note).toBeNull();
  });

  it("reaching the Core runs `reached` at once, once per press; a failure or leaving the screen does not", () => {
    const { retry, ask, send } = setup();
    const reached = vi.fn();
    send({ state: "ok" });
    retry.start(ask, reached);
    send(down);
    vi.advanceTimersByTime(RETRY_MIN_MS);
    expect(reached).not.toHaveBeenCalled();
    retry.start(ask, reached);
    send({ state: "ok" });
    expect(reached).toHaveBeenCalledTimes(1); // not after RETRY_MIN_MS
    send({ state: "ok" });
    vi.advanceTimersByTime(RETRY_TIMEOUT_MS);
    send({ state: "ok" });
    expect(reached).toHaveBeenCalledTimes(1);
    // A late answer still counts; a try the user left does not.
    retry.start(ask, reached);
    vi.advanceTimersByTime(RETRY_TIMEOUT_MS);
    send({ state: "ok" });
    expect(reached).toHaveBeenCalledTimes(2);
    retry.start(ask, reached);
    retry.reset();
    send({ state: "ok" });
    expect(reached).toHaveBeenCalledTimes(2);
  });

  it("a shell that answers inside the call ends it too", () => {
    const { retry, shown, send } = setup();
    retry.start(() => send(down));
    vi.advanceTimersByTime(RETRY_MIN_MS);
    expect(shown).toEqual([down]);
    expect(retry.view().retrying).toBe(false);
  });

  it("reset ends a try: a held result does not bring the screen back", () => {
    const { retry, shown, ask, send } = setup();
    retry.start(ask);
    send(down);
    retry.reset();
    vi.advanceTimersByTime(RETRY_TIMEOUT_MS);
    expect(shown).toEqual([]);
    expect(retry.view()).toEqual({ retrying: false, note: null });
  });

  it("a status outside a try is shown at once and the note stays until the Core is reached", () => {
    const { retry, shown, ask, send } = setup();
    retry.start(ask);
    vi.advanceTimersByTime(1000);
    send({ state: "localNetwork" });
    expect(retry.view().note).toBe("Yeniden soruldu, izin hâlâ verilmedi (09:05:08).");
    send(down);
    expect(shown).toHaveLength(2);
    expect(retry.view().note).not.toBeNull();
    send({ state: "ok" });
    expect(retry.view().note).toBeNull();
  });
});

describe("CoreScreen during a retry (T83.1)", () => {
  const render = (retrying: boolean, note: string | null) =>
    renderToStaticMarkup(
      createElement(CoreScreen, { view: coreScreenView(down)!, retry: { retrying, note }, onAction: () => {} }),
    );

  it("the button is disabled with a spinner and 'Bağlanıyor…'; 'Adresi değiştir' stays usable", () => {
    const html = render(true, null);
    const buttons = html.match(/<button.*?<\/button>/gs)!;
    expect(buttons[0]).toContain("Bağlanıyor…");
    expect(buttons[0]).toContain("core-screen-spinner");
    expect(buttons[0]).toContain('aria-disabled="true"');
    expect(html).not.toContain("Tekrar dene");
    expect(buttons[1]).toContain("Adresi değiştir");
    expect(buttons[1]).not.toContain("disabled");
  });

  it("afterwards the button is back and the note says it was tried", () => {
    const html = render(false, "Yeniden denendi, yine bağlanılamadı (09:05:07).");
    expect(html).toMatch(/role="status"[^>]*>Yeniden denendi, yine bağlanılamadı/);
    expect(html).toContain(">Tekrar dene<");
    expect(html).not.toContain("core-screen-spinner");
  });
});
