import type { CoreCheck, ShellCoreStatus } from "../platform/types.ts";
import {
  CORE_ADDRESSES_LABEL,
  CORE_CHANGE_ADDRESS_LABEL,
  CORE_CLEARTEXT_TITLE,
  CORE_OPEN_SETTINGS_LABEL,
  CORE_RETRY_LABEL,
  CORE_UNREACHABLE_TITLE,
  coreCleartextText,
  coreUnreachableText,
  LOCAL_NETWORK_TEXT,
  LOCAL_NETWORK_TITLE,
  WAKE_PC_LABEL,
} from "./strings.ts";

/**
 * The shell's Core screen (T64.6): what the Android error panel showed for an
 * unreachable Core, a refused cleartext address and a missing local network
 * permission, now drawn by the page. The shell decides the state; this only
 * picks the texts and the buttons, in the panel's order.
 *
 * - `retry`: the shell asks for the permission again or checks the Core again.
 * - `wake`: the shell's wake flow for an unreachable Core (its panel stays native).
 * - `changeAddress`: back to the page, whose connection settings edit the address.
 * - `addresses`: the shell's "Adresler" dialog (only where the shell offers it).
 * - `settings`: this app's system settings (Permissions → "Yerel ağ").
 */
export type CoreScreenAction = "retry" | "wake" | "changeAddress" | "addresses" | "settings";

export type CoreScreenView = {
  title: string;
  text: string;
  /** The first one is the primary button. */
  actions: { id: CoreScreenAction; label: string }[];
};

const LABEL: Record<CoreScreenAction, string> = {
  retry: CORE_RETRY_LABEL,
  wake: WAKE_PC_LABEL,
  changeAddress: CORE_CHANGE_ADDRESS_LABEL,
  addresses: CORE_ADDRESSES_LABEL,
  settings: CORE_OPEN_SETTINGS_LABEL,
};

/** The screen for a status; null for `ok` (no screen). */
export function coreScreenView(status: ShellCoreStatus, opts: { canOpenAddresses: boolean }): CoreScreenView | null {
  const actions = (ids: (CoreScreenAction | false)[]) =>
    ids.filter((id): id is CoreScreenAction => id !== false).map((id) => ({ id, label: LABEL[id] }));
  switch (status.state) {
    case "ok":
      return null;
    case "unreachable":
      return {
        title: CORE_UNREACHABLE_TITLE,
        text: coreUnreachableText(status.address),
        // "Adresler": where the home address (and the wake settings) are entered.
        actions: actions(["retry", "wake", "changeAddress", opts.canOpenAddresses && "addresses"]),
      };
    case "cleartext":
      return {
        title: CORE_CLEARTEXT_TITLE,
        text: coreCleartextText(status.address),
        actions: actions(["retry", "changeAddress"]),
      };
    case "localNetwork":
      // Not the Core's fault: Android blocks LAN connections until the user allows "Yerel ağ".
      return { title: LOCAL_NETWORK_TITLE, text: LOCAL_NETWORK_TEXT, actions: actions(["retry", "settings"]) };
  }
}

/**
 * Follows the shell's check from a component: subscribes, then reads the current status once
 * more, so a status sent between the first render's read and the subscription is not lost.
 * Returns the unsubscribe function.
 */
export function watchCoreCheck(
  check: Pick<CoreCheck, "current" | "onChange">,
  listener: (status: ShellCoreStatus) => void,
): () => void {
  const off = check.onChange(listener);
  listener(check.current());
  return off;
}
