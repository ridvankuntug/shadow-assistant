import { describe, expect, it } from "vitest";
import {
  CONN_MIN,
  CROWDED_FROM,
  topbarCrowded,
  topbarCrowdedByWidth,
  topbarIconCount,
  watchTopbar,
  type ResizeObserverCtor,
  type TopbarWidths,
} from "./topbar.ts";

const none = { services: false, dev: false, notifications: false, gemini: false };

describe("topbar overflow guard", () => {
  it("history, settings and the menu are always counted", () => {
    expect(topbarIconCount(none)).toBe(3);
    expect(topbarCrowded(none)).toBe(false);
  });

  it("five icons still fit beside the brand; six do not", () => {
    expect(topbarCrowded({ ...none, dev: true, notifications: true })).toBe(false);
    expect(topbarIconCount({ ...none, dev: true, notifications: true, gemini: true })).toBe(CROWDED_FROM);
    expect(topbarCrowded({ ...none, dev: true, notifications: true, gemini: true })).toBe(true);
  });

  it("every badge on plus Gemini and the menu is crowded", () => {
    const all = { services: true, dev: true, notifications: true, gemini: true };
    expect(topbarIconCount(all)).toBe(7);
    expect(topbarCrowded(all)).toBe(true);
  });
});

// A 360 px phone (index.css, up to 420 px): padding 12 + 8, gap 4, brand ~85 px.
const phone: TopbarWidths = { bar: 360, padding: 20, gap: 4, brand: 85, actions: 0 };
const room = phone.bar - phone.padding - phone.brand - 2 * phone.gap - CONN_MIN; // 239

describe("measured topbar overflow guard (T51.3)", () => {
  it("crowded only when brand, status dot and icons are wider than the bar's content box", () => {
    expect(topbarCrowdedByWidth({ ...phone, actions: room })).toBe(false);
    expect(topbarCrowdedByWidth({ ...phone, actions: room + 0.5 })).toBe(true);
  });

  it("the width decides, not the count: seven 40 px icons fit a wide bar, five wide ones crowd a narrow bar", () => {
    expect(topbarCrowdedByWidth({ ...phone, bar: 480, actions: 7 * 40 })).toBe(false);
    expect(topbarCrowdedByWidth({ ...phone, bar: 320, actions: 5 * 50 })).toBe(true);
  });

  it("the gap and the padding count", () => {
    expect(topbarCrowdedByWidth({ ...phone, actions: room, gap: 5 })).toBe(true);
    expect(topbarCrowdedByWidth({ ...phone, actions: room, padding: 21 })).toBe(true);
  });
});

type El = { name: string };
const parts = { bar: { name: "bar" }, brandProbe: { name: "brand" }, actions: { name: "actions" } };

/** A fake ResizeObserver: records the observed elements; `fire()` runs every live callback. */
function fakeObserver() {
  const live = new Set<() => void>();
  const observed: El[] = [];
  let disconnects = 0;
  const Observer: ResizeObserverCtor<El> = class {
    constructor(private readonly callback: () => void) {
      live.add(callback);
    }
    observe(target: El) {
      observed.push(target);
    }
    disconnect() {
      disconnects++;
      live.delete(this.callback);
    }
  };
  return {
    Observer,
    observed,
    fire: () => [...live].forEach((cb) => cb()),
    disconnects: () => disconnects,
  };
}

describe("watchTopbar", () => {
  it("without ResizeObserver it does nothing and leaves the icon count in charge", () => {
    const calls: boolean[] = [];
    let measured = 0;
    const stop = watchTopbar(parts, () => (measured++, phone), (c) => calls.push(c), undefined);
    expect(stop).toBeUndefined();
    expect(measured).toBe(0);
    expect(calls).toEqual([]);
  });

  it("observes the bar, the brand probe and the icons; reports at once, then only changes", () => {
    const ro = fakeObserver();
    const widths: TopbarWidths = { ...phone, actions: 200 };
    const calls: boolean[] = [];
    const stop = watchTopbar(parts, () => widths, (c) => calls.push(c), ro.Observer);
    expect(ro.observed).toEqual([parts.bar, parts.brandProbe, parts.actions]);
    expect(calls).toEqual([false]);
    ro.fire();
    expect(calls).toEqual([false]);
    widths.actions = 300; // a badge appeared
    ro.fire();
    expect(calls).toEqual([false, true]);
    widths.bar = 600; // rotated to landscape
    ro.fire();
    expect(calls).toEqual([false, true, false]);
    stop?.();
    expect(ro.disconnects()).toBe(1);
    widths.bar = 300;
    ro.fire();
    expect(calls).toEqual([false, true, false]);
  });

  it("a bar without width (not laid out) reports nothing", () => {
    const ro = fakeObserver();
    const widths: TopbarWidths = { ...phone, bar: 0, padding: 0, actions: 300 };
    const calls: boolean[] = [];
    watchTopbar(parts, () => widths, (c) => calls.push(c), ro.Observer);
    expect(calls).toEqual([]);
    widths.bar = 360;
    widths.padding = 20;
    ro.fire();
    expect(calls).toEqual([true]);
  });

  it("no oscillation: hiding the brand changes no input, so the re-measurement after the re-render agrees", () => {
    // A tiny layout: hiding the real brand (the reported decision) frees room in the bar, but the
    // measurement reads the probe, which keeps its width, and the icon group, which is flex: none.
    const ro = fakeObserver();
    let brandHidden = false;
    const probe = 85;
    const measure = (): TopbarWidths => ({ ...phone, brand: probe, actions: room + 10 });
    const calls: boolean[] = [];
    watchTopbar(
      parts,
      measure,
      (c) => {
        calls.push(c);
        brandHidden = c; // the re-render
        ro.fire(); // the resize it causes, delivered at once
      },
      ro.Observer,
    );
    expect(brandHidden).toBe(true);
    for (let i = 0; i < 5; i++) ro.fire();
    expect(calls).toEqual([true]);
  });
});
