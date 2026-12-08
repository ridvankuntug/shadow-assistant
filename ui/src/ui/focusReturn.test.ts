import { describe, expect, it } from "vitest";
import { returnFocus, type FocusTarget } from "./focusReturn.ts";

function el(isConnected = true): FocusTarget & { focused: number } {
  return {
    isConnected,
    focused: 0,
    focus() {
      this.focused += 1;
    },
  };
}

describe("returnFocus (T51)", () => {
  it("the closed drawer took the focus along: back to the opener", () => {
    const body = el();
    const opener = el();
    expect(returnFocus(opener, body, body)).toBe(true);
    expect(opener.focused).toBe(1);
    expect(returnFocus(opener, null, body)).toBe(true);
    expect(returnFocus(opener, el(false), body)).toBe(true); // still pointing at a removed element
  });

  it("the focus is somewhere else on the page (e.g. the next drawer): left there", () => {
    const opener = el();
    expect(returnFocus(opener, el(), el())).toBe(false);
    expect(opener.focused).toBe(0);
  });

  it("no opener, an opener gone from the page, or the body as opener: nothing", () => {
    const body = el();
    expect(returnFocus(null, body, body)).toBe(false);
    const gone = el(false);
    expect(returnFocus(gone, body, body)).toBe(false);
    expect(gone.focused).toBe(0);
    expect(returnFocus(body, body, body)).toBe(false);
    expect(body.focused).toBe(0);
  });
});
