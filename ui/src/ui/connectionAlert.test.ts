import { describe, expect, it } from "vitest";
import type { ConnectionStatus } from "../protocol/client.ts";
import { dismissOutage, nextOutage, NO_OUTAGE, outageMessageVisible, type Outage } from "./connectionAlert.ts";

/** The outage after a run of statuses, with the user's close at the `"close"` steps. */
function run(steps: (ConnectionStatus | "close")[], start: Outage = NO_OUTAGE): Outage {
  return steps.reduce((o, s) => (s === "close" ? dismissOutage(o) : nextOutage(o, s)), start);
}

const visible = (steps: (ConnectionStatus | "close")[], connectScreen = false) =>
  outageMessageVisible(run(steps), connectScreen);

describe("connection message box (T64.5)", () => {
  it("is not shown while connecting the first time or while connected", () => {
    expect(visible([])).toBe(false);
    expect(visible(["connecting", "authenticating"])).toBe(false);
    expect(visible(["connecting", "authenticating", "connected"])).toBe(false);
  });

  it("appears with the first failed attempt, before or after a first connection", () => {
    expect(visible(["connecting", "reconnecting"])).toBe(true);
    expect(visible(["connecting", "connected", "reconnecting"])).toBe(true);
  });

  it("stays through the retry attempts (no blinking)", () => {
    expect(visible(["reconnecting", "connecting"])).toBe(true);
    expect(visible(["reconnecting", "connecting", "authenticating", "reconnecting"])).toBe(true);
  });

  it("goes away by itself when the Core is back or retrying stops", () => {
    for (const end of ["connected", "closed", "unauthorized", "incompatible"] as const) {
      expect(visible(["reconnecting", "connecting", end])).toBe(false);
    }
  });

  it("stays closed for the rest of the outage once the user closes it", () => {
    expect(visible(["reconnecting", "close"])).toBe(false);
    expect(visible(["reconnecting", "close", "connecting", "reconnecting", "connecting", "reconnecting"])).toBe(false);
  });

  it("comes back at the next outage after a close", () => {
    expect(visible(["reconnecting", "close", "connected", "reconnecting"])).toBe(true);
    expect(visible(["reconnecting", "close", "closed", "connecting", "reconnecting"])).toBe(true);
  });

  it("ignores a close when nothing is shown", () => {
    expect(dismissOutage(NO_OUTAGE)).toBe(NO_OUTAGE);
    expect(visible(["close", "reconnecting"])).toBe(true);
  });

  it("is hidden while the connection screen is open, and back when it closes", () => {
    const o = run(["reconnecting"]);
    expect(outageMessageVisible(o, true)).toBe(false);
    expect(outageMessageVisible(o, false)).toBe(true);
  });

  it("returns the same object when nothing changes (safe to set during render)", () => {
    const o = run(["reconnecting"]);
    expect(nextOutage(o, "reconnecting")).toBe(o);
    expect(nextOutage(o, "connecting")).toBe(o);
    expect(nextOutage(NO_OUTAGE, "connected")).toBe(NO_OUTAGE);
    expect(nextOutage(NO_OUTAGE, "closed")).toBe(NO_OUTAGE);
    const closed = dismissOutage(o);
    expect(dismissOutage(closed)).toBe(closed);
  });
});
