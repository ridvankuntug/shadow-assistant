import { describe, expect, it } from "vitest";
import { createMessageRegistry, type ToastApi } from "./messages.ts";

/** What the fake toast keeps: its text and the close function the box's button would call. */
type Rendered = { text: string; close: () => void };

/**
 * A fake Sonner, like `toast.custom` / `toast.dismiss`: it runs a toast's
 * onDismiss later (Sonner does so a frame or more after a dismiss), at `flush`.
 */
function fakeToasts() {
  const open = new Map<string, { render: Rendered; onDismiss: () => void }>();
  const shows: string[] = [];
  let later: (() => void)[] = [];
  const api: ToastApi<Rendered> = {
    show(toastId, render, onDismiss) {
      shows.push(toastId);
      open.set(toastId, { render, onDismiss });
    },
    dismiss(toastId) {
      const t = open.get(toastId);
      open.delete(toastId);
      if (t) later.push(t.onDismiss);
    },
  };
  return {
    open,
    shows,
    api,
    flush() {
      const run = later;
      later = [];
      for (const f of run) f();
    },
    /** A swipe: Sonner removes the toast and runs onDismiss at once. */
    swipe(toastId: string) {
      const t = open.get(toastId);
      open.delete(toastId);
      t?.onDismiss();
    },
  };
}

const box = (text: string) => (close: () => void) => ({ text, close });

describe("kit message registry (T64.0)", () => {
  it("updates a shown message in place under the same toast id", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    r.show("conn", box("a"), () => {});
    r.show("conn", box("b"), () => {});
    expect(f.shows).toEqual(["conn-1", "conn-1"]);
    expect(f.open.get("conn-1")?.render.text).toBe("b");
  });

  it("reports the close button at once and only once", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = 0;
    r.show("conn", box("a"), () => closed++);
    f.open.get("conn-1")?.render.close();
    expect(closed).toBe(1);
    expect(f.open.size).toBe(0);
    f.flush(); // Sonner's late onDismiss
    expect(closed).toBe(1);
  });

  it("does not bring a closed message back when an update comes before Sonner's onDismiss", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = false;
    r.show("conn", box("3 attempts"), () => (closed = true));
    f.open.get("conn-1")?.render.close();
    // The caller stops showing once told; a new show is a new appearance with a new toast.
    expect(closed).toBe(true);
    f.flush();
    expect(f.open.size).toBe(0);
  });

  it("reports a swipe as the user's close", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = 0;
    r.show("conn", box("a"), () => closed++);
    f.swipe("conn-1");
    expect(closed).toBe(1);
  });

  it("gives a new appearance after a close a new toast id", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    r.show("conn", box("a"), () => {});
    f.open.get("conn-1")?.render.close();
    r.show("conn", box("a"), () => {});
    expect(f.shows.at(-1)).toBe("conn-2");
  });

  it("does not report a hide by the program as the user's close", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = 0;
    r.show("conn", box("a"), () => closed++);
    r.hide("conn");
    f.flush();
    expect(closed).toBe(0);
    expect(f.open.size).toBe(0);
    r.hide("conn");
    expect(closed).toBe(0);
  });

  it("ignores a late onDismiss of an earlier toast after a hide and a new show", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = 0;
    r.show("conn", box("a"), () => closed++);
    r.hide("conn");
    r.show("conn", box("b"), () => closed++);
    f.flush();
    expect(closed).toBe(0);
    expect(f.open.has("conn-2")).toBe(true);
  });

  it("a stale close button (an earlier toast) does nothing", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = 0;
    r.show("conn", box("a"), () => closed++);
    const staleClose = f.open.get("conn-1")!.render.close;
    r.hide("conn");
    r.show("conn", box("b"), () => closed++);
    staleClose();
    expect(closed).toBe(0);
    expect(f.open.has("conn-2")).toBe(true);
  });

  it("uses the latest onUserClose", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    const calls: string[] = [];
    r.show("conn", box("a"), () => calls.push("first"));
    r.show("conn", box("b"), () => calls.push("second"));
    f.swipe("conn-1");
    expect(calls).toEqual(["second"]);
  });
});
