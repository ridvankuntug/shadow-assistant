/**
 * Top bar overflow guard (T16.3). On a 360 px phone the brand, the connection
 * status and every icon (service health, development, inbox, history,
 * settings, Gemini, menu) do not fit: with this many icons the bar is
 * "crowded" and, up to 480 px wide (index.css), the brand text is hidden.
 * The connection status shrinks to its dot by itself (it ellipsizes).
 *
 * Widths behind the threshold (index.css): an icon is 40 px on phones, a
 * badge with a count up to ~50 px ("99+"); the brand is ~85 px with its gap.
 * Five icons (worst case two with counts, ~220 px) still fit beside the brand
 * at 360 px; from six on they do not. Between 421 and 480 px the icons are
 * 44 px and the brand ~100 px: seven icons with the brand need ~460 px, so
 * the guard reaches to 480 px; without the brand they need ~350 px.
 */
export const CROWDED_FROM = 6;

export type TopbarIcons = {
  services: boolean;
  dev: boolean;
  notifications: boolean;
  gemini: boolean;
};

/** History, settings and the menu are always there. */
const ALWAYS = 3;

export function topbarIconCount(icons: TopbarIcons): number {
  return ALWAYS + [icons.services, icons.dev, icons.notifications, icons.gemini].filter(Boolean).length;
}

export function topbarCrowded(icons: TopbarIcons): boolean {
  return topbarIconCount(icons) >= CROWDED_FROM;
}

/**
 * Measured overflow guard (T51.3): where `ResizeObserver` exists the brand gives
 * way when the bar is really too narrow, not by the icon count above (which
 * stays the fallback, also for the first frame before a measurement).
 *
 * No oscillation by construction: every input is independent of the decision.
 * The bar's width and padding do not depend on its children; the icon group
 * (`.topbar-actions`, the "⋮" menu button included) is `flex: none`, so its width
 * is its content's; the brand is read from a hidden, absolutely positioned probe
 * (`.brand-probe`) that never hides, so hiding the real brand changes no input.
 * Re-measuring after the re-render therefore gives the same answer, and only a
 * change of the answer is reported.
 */

/** The connection status may shrink to its dot (index.css `.conn-dot`, 8 px). */
export const CONN_MIN = 8;

export type TopbarWidths = {
  /** The bar's border-box width. */
  bar: number;
  /** Its left plus right padding. */
  padding: number;
  /** The flex gap between its items. */
  gap: number;
  /** The brand's natural width (the probe). */
  brand: number;
  /** The icon group, the "⋮" menu button included. */
  actions: number;
};

/** Brand, gap, the status dot, gap, the icons: crowded when that is wider than the bar's content box. */
export function topbarCrowdedByWidth(w: TopbarWidths): boolean {
  return w.brand + w.gap + CONN_MIN + w.gap + w.actions > w.bar - w.padding;
}

export type TopbarParts<E> = { bar: E; brandProbe: E; actions: E };

/** The part of `ResizeObserver` used here (a fake in the tests). */
export type ResizeObserverCtor<E> = new (callback: () => void) => { observe(target: E): void; disconnect(): void };

/**
 * Watches the bar's parts and reports whether it is crowded: once at once, then
 * on each resize only when the answer changes. A bar without width (not laid
 * out) reports nothing. Returns undefined without `ResizeObserver` (the caller
 * keeps the icon count), else an unsubscribe function.
 */
export function watchTopbar<E>(
  parts: TopbarParts<E>,
  measure: (parts: TopbarParts<E>) => TopbarWidths,
  onCrowded: (crowded: boolean) => void,
  Observer: ResizeObserverCtor<E> | undefined = typeof ResizeObserver === "undefined"
    ? undefined
    : (ResizeObserver as unknown as ResizeObserverCtor<E>),
): (() => void) | undefined {
  if (!Observer) return undefined;
  let last: boolean | undefined;
  const check = () => {
    const widths = measure(parts);
    if (!(widths.bar > 0)) return;
    const crowded = topbarCrowdedByWidth(widths);
    if (crowded === last) return;
    last = crowded;
    onCrowded(crowded);
  };
  const observer = new Observer(check);
  for (const el of [parts.bar, parts.brandProbe, parts.actions]) observer.observe(el);
  check();
  return () => observer.disconnect();
}

/** The DOM measurement behind `watchTopbar`. */
export function measureTopbar({ bar, brandProbe, actions }: TopbarParts<HTMLElement>): TopbarWidths {
  const style = getComputedStyle(bar);
  const px = (v: string) => Number.parseFloat(v) || 0;
  return {
    bar: bar.getBoundingClientRect().width,
    padding: px(style.paddingLeft) + px(style.paddingRight),
    gap: px(style.columnGap),
    brand: brandProbe.getBoundingClientRect().width,
    actions: actions.getBoundingClientRect().width,
  };
}
