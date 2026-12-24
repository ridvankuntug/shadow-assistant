/**
 * Where the focus goes when a drawer closes (T51): back to the control that
 * opened it (a top bar icon, the "⋮" menu button, a settings button), so a
 * keyboard or screen reader user goes on from where they were instead of
 * from the top of the page. Pure, so it is unit-tested without a DOM.
 */

/** The part of an element this needs (an `HTMLElement` in the app). */
export type FocusTarget = { readonly isConnected: boolean; focus(): void };

/**
 * Called right before `leaving` is removed from the page (T93, the permission buttons): the focus moves to `to`,
 * a place that stays, but only when it is inside `leaving` now; anywhere else it is left alone.
 */
export function moveFocusOut<T>(leaving: { contains(node: T): boolean } | null, active: T, to: { focus(o: FocusOptions): void } | null | undefined): boolean {
  if (!to || !leaving?.contains(active)) return false;
  to.focus({ preventScroll: true });
  return true;
}

/**
 * Called when a drawer goes away. `opener` is what had the focus when it
 * opened, `active` what has it now (`document.activeElement`). The focus goes
 * back only when the opener is still on the page and the focus is nowhere
 * else: the closed drawer took it along (`active` is the body, null or
 * detached). When another drawer replaces this one it focuses its own close
 * button after this runs, so it is not overridden.
 */
export function returnFocus(opener: FocusTarget | null, active: FocusTarget | null, body: FocusTarget | null): boolean {
  if (!opener || !opener.isConnected || opener === body) return false;
  if (active && active !== body && active.isConnected) return false;
  opener.focus();
  return true;
}
