import type { ConnectionStatus } from "../protocol/client.ts";

/**
 * The connection message box (T64.5): when it is on screen. The top bar keeps
 * only the short status ("Bağlantı koptu" / "Bağlanılamadı"); the longer
 * explanation sits in a closable message box (ui/kit, Sonner).
 *
 * An outage runs from the first `reconnecting` until the Core is reached again
 * or retrying stops (`connected`, `closed`, `unauthorized`, `incompatible`).
 * The retry attempts inside it (`connecting`, `authenticating`) keep it going,
 * so the box does not blink at each attempt. A user's close lasts for the
 * outage: the box does not come back at the next attempt, only at the next
 * outage.
 */
export type Outage = {
  active: boolean;
  /** The user closed the box during this outage. */
  dismissed: boolean;
};

export const NO_OUTAGE: Outage = { active: false, dismissed: false };

/** The outage after a status change; the same object when nothing changes (safe to compare). */
export function nextOutage(prev: Outage, status: ConnectionStatus): Outage {
  switch (status) {
    case "reconnecting":
      return prev.active ? prev : { active: true, dismissed: false };
    case "connecting":
    case "authenticating":
      return prev;
    default:
      return prev.active || prev.dismissed ? NO_OUTAGE : prev;
  }
}

/** The user closed the box: only an outage on screen can be closed. */
export function dismissOutage(prev: Outage): Outage {
  return prev.active && !prev.dismissed ? { active: true, dismissed: true } : prev;
}

/** Shown during an outage the user has not closed, unless the connection screen is open (it says enough). */
export function outageMessageVisible(outage: Outage, connectScreen: boolean): boolean {
  return outage.active && !outage.dismissed && !connectScreen;
}
