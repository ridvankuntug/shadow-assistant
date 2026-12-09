/**
 * Which kit message is on screen, kept apart from Sonner so it can be tested
 * (T64.0). A caller names a message by a stable key and shows, updates or hides
 * it; this layer maps the key to a toast id and tells a user's close (button or
 * swipe) apart from a hide by the program.
 *
 * Why the extra layer: Sonner calls a toast's `onDismiss` both when the user
 * closes it and when the program dismisses it. Only the first is the user's
 * choice ("do not show this again for now"); the second must not be reported.
 * A hide forgets the key first, so the `onDismiss` that follows finds nothing
 * and is ignored. Each new appearance gets a fresh toast id, so a late callback
 * from an earlier, hidden toast can never close the current one.
 *
 * The close button does not wait for Sonner's `onDismiss` (it comes a frame or
 * more later): it forgets the key and reports at once. Otherwise an update in
 * between (new text) would find the key still shown and bring the toast back.
 */

/** The part of Sonner used here (a fake in the tests). */
export type ToastApi<R> = {
  /** Show or update the toast `toastId`; `onDismiss` runs when it goes away for any reason. */
  show(toastId: string, render: R, onDismiss: () => void): void;
  dismiss(toastId: string): void;
};

export type MessageRegistry<R> = {
  /**
   * Show the message `key`, or update it in place when it is already shown.
   * `render` gets the close function for the message's own close button.
   */
  show(key: string, render: (close: () => void) => R, onUserClose: () => void): void;
  /** Hide the message `key` (no `onUserClose`); nothing when it is not shown. */
  hide(key: string): void;
};

export function createMessageRegistry<R>(api: ToastApi<R>): MessageRegistry<R> {
  const shown = new Map<string, { toastId: string; onUserClose: () => void }>();
  let seq = 0;
  return {
    show(key, render, onUserClose) {
      let entry = shown.get(key);
      if (entry) {
        entry.onUserClose = onUserClose;
      } else {
        entry = { toastId: `${key}-${++seq}`, onUserClose };
        shown.set(key, entry);
      }
      const { toastId } = entry;
      // True when this toast is still the one shown under `key`, which it then forgets.
      const forget = () => {
        const current = shown.get(key);
        // Hidden by the program (forgotten) or replaced by a newer toast: not the user's close.
        if (current?.toastId !== toastId) return undefined;
        shown.delete(key);
        return current;
      };
      // The close button: forget and report now, then let Sonner remove it.
      const close = () => {
        const current = forget();
        if (!current) return;
        api.dismiss(toastId);
        current.onUserClose();
      };
      // Sonner's onDismiss: a swipe (reported) or the late echo of a close or a hide (ignored).
      api.show(toastId, render(close), () => forget()?.onUserClose());
    },
    hide(key) {
      const entry = shown.get(key);
      if (!entry) return;
      shown.delete(key);
      api.dismiss(entry.toastId);
    },
  };
}
