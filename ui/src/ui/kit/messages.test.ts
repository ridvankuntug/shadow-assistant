import { describe, expect, it } from "vitest";
import { createMessageRegistry } from "./messages.ts";

/** A fake Sonner: remembers the shown toasts and their onDismiss, like `toast.custom` / `toast.dismiss`. */
function fakeToasts() {
  const open = new Map<string, { render: string; onDismiss: () => void }>();
  const shows: string[] = [];
  return {
    open,
    shows,
    api: {
      show(toastId: string, render: string, onDismiss: () => void) {
        shows.push(toastId);
        open.set(toastId, { render, onDismiss });
      },
      // Sonner runs onDismiss on a program's dismiss too.
      dismiss(toastId: string) {
        const t = open.get(toastId);
        open.delete(toastId);
        t?.onDismiss();
      },
    },
    /** The user closes (button or swipe): Sonner removes it and runs onDismiss. */
    userClose(toastId: string) {
      const t = open.get(toastId);
      open.delete(toastId);
      t?.onDismiss();
    },
  };
}

describe("kit message registry (T64.0)", () => {
  it("updates a shown message in place under the same toast id", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    r.show("conn", "a", () => {});
    r.show("conn", "b", () => {});
    expect(f.shows).toEqual(["conn-1", "conn-1"]);
    expect(f.open.get("conn-1")?.render).toBe("b");
  });

  it("reports a user's close once, and a new show then gets a new toast", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = 0;
    r.show("conn", "a", () => closed++);
    f.userClose("conn-1");
    expect(closed).toBe(1);
    f.open.set("conn-1", { render: "a", onDismiss: () => {} });
    r.hide("conn"); // already forgotten: nothing to dismiss
    expect(f.open.has("conn-1")).toBe(true);
    r.show("conn", "a", () => closed++);
    expect(f.shows.at(-1)).toBe("conn-2");
  });

  it("does not report a hide by the program as the user's close", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    let closed = 0;
    r.show("conn", "a", () => closed++);
    r.hide("conn");
    expect(closed).toBe(0);
    expect(f.open.size).toBe(0);
    r.hide("conn");
    expect(closed).toBe(0);
  });

  it("ignores a late onDismiss of an earlier toast after a hide and a new show", () => {
    const f = fakeToasts();
    let lateDismiss: () => void = () => {};
    const r = createMessageRegistry<string>({
      show(toastId, render, onDismiss) {
        if (toastId === "conn-1") lateDismiss = onDismiss;
        f.api.show(toastId, render, onDismiss);
      },
      // Sonner runs onDismiss later (after a frame), not at once.
      dismiss(toastId) {
        f.open.delete(toastId);
      },
    });
    let closed = 0;
    r.show("conn", "a", () => closed++);
    r.hide("conn");
    r.show("conn", "b", () => closed++);
    lateDismiss();
    expect(closed).toBe(0);
    expect(f.open.has("conn-2")).toBe(true);
  });

  it("uses the latest onUserClose", () => {
    const f = fakeToasts();
    const r = createMessageRegistry(f.api);
    const calls: string[] = [];
    r.show("conn", "a", () => calls.push("first"));
    r.show("conn", "b", () => calls.push("second"));
    f.userClose("conn-1");
    expect(calls).toEqual(["second"]);
  });
});
