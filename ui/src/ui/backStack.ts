/**
 * The page's one Back stack (T64.7): every overlay, panel and screen that Back (Android's Back
 * key/gesture, or Escape) should close registers here while it is open. Back closes the top one;
 * with nothing open the host keeps its own Back (Android: the app goes to the background).
 *
 * Order: the highest [BackLevel] first, then the latest opened (LIFO). The level is the screen's
 * place in the page's stacking: the update screen is drawn over the Core screen, which is drawn
 * over the page and its panels, whatever order they opened in (a Core status can arrive while
 * the update screen is already up).
 *
 * [BackStack.back] only asks the top layer to close; the layer leaves the stack when its owner
 * unregisters it (the component's cleanup). So a layer whose close moves to another screen of the
 * same layer (Hafıza → Ayarlar) stays registered, with the new close.
 *
 * Pure (no React, no DOM), so it can be tested; ui/backLayer.ts binds it to components and to
 * the host.
 */

/** Where a layer is drawn: a higher level is on top whatever opened last. */
export const BackLevel = {
  /** The page's own overlays: the "⋮" menu, the side panels, the connection message. */
  page: 0,
  /** The shell's Core screen (T64.6), over the whole page. */
  coreScreen: 1,
  /** The shell's update screen (T64.6), over the Core screen too. */
  updateScreen: 2,
} as const;

export type BackStack = {
  /** Registers an open layer; returns the function that removes it (safe to call twice). */
  push(close: () => void, level?: number): () => void;
  /** Back: closes the top layer. False when nothing is open (the host keeps its own Back). */
  back(): boolean;
  /** Whether any layer is open. */
  has(): boolean;
  /** Called with [has] whenever it changes. Returns an unsubscribe function. */
  subscribe(listener: (has: boolean) => void): () => void;
};

export function createBackStack(): BackStack {
  type Entry = { close: () => void; level: number; seq: number };
  const entries: Entry[] = [];
  const listeners = new Set<(has: boolean) => void>();
  let seq = 0;
  const emit = (before: boolean) => {
    const now = entries.length > 0;
    if (now !== before) for (const l of listeners) l(now);
  };
  const top = (): Entry | undefined =>
    entries.reduce<Entry | undefined>(
      (best, e) => (!best || e.level > best.level || (e.level === best.level && e.seq > best.seq) ? e : best),
      undefined,
    );
  return {
    push(close, level = BackLevel.page) {
      const entry: Entry = { close, level, seq: ++seq };
      const before = entries.length > 0;
      entries.push(entry);
      emit(before);
      return () => {
        const i = entries.indexOf(entry);
        if (i < 0) return;
        const was = entries.length > 0;
        entries.splice(i, 1);
        emit(was);
      };
    },
    back() {
      const entry = top();
      if (!entry) return false;
      entry.close();
      return true;
    },
    has: () => entries.length > 0,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The host side of Back (Android shells from T64.7 on; absent in a browser). */
export type HostBack = {
  /** Tells the host whether the page has an open layer (so its Back comes to the page). */
  report(has: boolean): void;
  /** The host's Back while the page said it has a layer. Returns an unsubscribe function. */
  onBack(listener: () => void): () => void;
};

/**
 * Connects the stack to the host: reports the current state and each change, and closes the
 * top layer on the host's Back. A Back that finds nothing open (the page closed its last layer
 * and the report is still on its way) does nothing. Returns the disconnect function, which also
 * reports "no layers" to the host.
 */
export function connectHostBack(stack: BackStack, host: HostBack): () => void {
  host.report(stack.has());
  const offState = stack.subscribe((has) => host.report(has));
  const offBack = host.onBack(() => {
    stack.back();
  });
  return () => {
    offState();
    offBack();
    // The page is going away (or the host changes): the host must not keep a stale "has layers"
    // and swallow its Back for a page that no longer answers.
    host.report(false);
  };
}

/**
 * Escape closes the top layer (keyboards on the web and on Android). Handled keys are consumed,
 * so nothing else closes a second layer with the same press.
 */
export function backOnEscape(stack: BackStack, e: { key: string; defaultPrevented: boolean; preventDefault(): void }): void {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (stack.back()) e.preventDefault();
}
