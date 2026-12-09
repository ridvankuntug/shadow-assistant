import type { ReactElement } from "react";
import { toast } from "sonner";
import { MessageBox, type MessageContent } from "./MessageBox.tsx";
import { createMessageRegistry } from "./messages.ts";

/**
 * Multi-line, closable messages (T64.0) on Sonner. Mount one `MessageHost`
 * for the app; show and hide messages here.
 */

const registry = createMessageRegistry<(toastId: string | number) => ReactElement>({
  show: (toastId, render, onDismiss) => {
    toast.custom(render, { id: toastId, duration: Infinity, onDismiss });
  },
  dismiss: (toastId) => {
    toast.dismiss(toastId);
  },
});

/**
 * Shows the message `key`, or updates it in place. `onUserClose` runs once when
 * the user closes it (the button or a swipe), never on `hideMessage`.
 */
export function showMessage(key: string, content: MessageContent, onUserClose: () => void): void {
  registry.show(key, (toastId) => <MessageBox {...content} onClose={() => toast.dismiss(toastId)} />, onUserClose);
}

/** Hides the message `key` if it is shown. */
export function hideMessage(key: string): void {
  registry.hide(key);
}
