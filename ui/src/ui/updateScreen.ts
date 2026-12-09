import type { ShellUpdateState, UpdateFlow } from "../platform/types.ts";
import {
  UPDATE_ABORTED,
  UPDATE_BUSY,
  UPDATE_BUTTON_CANCEL,
  UPDATE_BUTTON_CLOSE,
  UPDATE_BUTTON_INSTALL,
  UPDATE_BUTTON_RETRY,
  UPDATE_BUTTON_SETTINGS,
  UPDATE_CHECKING,
  UPDATE_DONE,
  UPDATE_FAILED,
  UPDATE_INSTALLING,
  UPDATE_NEED_INSTALL_ACCESS,
  UPDATE_NEED_INSTALL_ACCESS_MANUAL,
  UPDATE_TITLE,
  UPDATE_WAITING_CONFIRM,
  updateAvailableText,
  updateDownloadingText,
  updateFailedInstallText,
  updateUpToDateText,
} from "./strings.ts";

/**
 * The shell's update screen (T64.6): what the Android app's own update dialog (UpdateActivity)
 * showed, now drawn by the page. The shell runs the flow and decides the state; this only picks
 * the text, the progress bar and the buttons, in the dialog's states.
 *
 * - `install`: "Güncelle" (download, verify, install: all in the shell).
 * - `settings`: Android's "install unknown apps" page for this app.
 * - `retry`: repeats the failed step (a new check, or the download/install).
 * - `cancel` / `close`: closes the screen.
 */
export type UpdateAction = "install" | "settings" | "retry" | "cancel" | "close";

export type UpdateScreenView = {
  title: string;
  text: string;
  /** A percentage, `indeterminate` (a spinner-like bar), or null (no bar). */
  progress: number | "indeterminate" | null;
  /** The first one is the primary button; none while a step runs. */
  actions: { id: UpdateAction; label: string }[];
};

const LABEL: Record<UpdateAction, string> = {
  install: UPDATE_BUTTON_INSTALL,
  settings: UPDATE_BUTTON_SETTINGS,
  retry: UPDATE_BUTTON_RETRY,
  cancel: UPDATE_BUTTON_CANCEL,
  close: UPDATE_BUTTON_CLOSE,
};

/** The screen for a state; null for `idle` (no screen). */
export function updateScreenView(s: ShellUpdateState): UpdateScreenView | null {
  const view = (text: string, ids: UpdateAction[], progress: UpdateScreenView["progress"] = null): UpdateScreenView => ({
    title: UPDATE_TITLE,
    text,
    progress,
    actions: ids.map((id) => ({ id, label: LABEL[id] })),
  });
  switch (s.state) {
    case "idle":
      return null;
    case "checking":
      return view(UPDATE_CHECKING, [], "indeterminate");
    case "upToDate":
      return view(updateUpToDateText(s.installed), ["close"]);
    case "available":
      return view(updateAvailableText(s.version, s.installed), ["install", "cancel"]);
    case "needInstallAccess":
      return view(UPDATE_NEED_INSTALL_ACCESS, ["settings", "cancel"]);
    case "needInstallAccessManual":
      return view(UPDATE_NEED_INSTALL_ACCESS_MANUAL, ["close"]);
    case "downloading":
      return view(updateDownloadingText(s.percent), [], s.percent);
    case "installing":
      return view(UPDATE_INSTALLING, [], "indeterminate");
    case "waiting":
      // Closable: the result still opens the screen when it arrives.
      return view(UPDATE_WAITING_CONFIRM, ["close"], "indeterminate");
    case "done":
      return view(UPDATE_DONE, ["close"]);
    case "aborted":
      return view(UPDATE_ABORTED, ["close"]);
    case "busy":
      return view(UPDATE_BUSY, ["close"]);
    case "failed": {
      const text = s.error === "install" ? updateFailedInstallText(s.status ?? -1) : UPDATE_FAILED[s.error];
      return view(text, s.retry ? ["retry", "close"] : ["close"]);
    }
  }
}

/** Sends a button to the shell; `retry` repeats the step the failed state names. */
export function runUpdateAction(flow: UpdateFlow, state: ShellUpdateState, id: UpdateAction): void {
  if (id === "install") flow.install();
  else if (id === "settings") flow.openInstallSettings();
  else if (id === "retry") {
    if (state.state === "failed" && state.retry === "install") flow.install();
    else flow.check();
  } else flow.cancel();
}

/**
 * Follows the shell's update flow from a component: subscribes, then reads the current state
 * once more, so a state sent between the first render's read and the subscription is not lost.
 */
export function watchUpdate(
  flow: Pick<UpdateFlow, "current" | "onChange">,
  listener: (state: ShellUpdateState) => void,
): () => void {
  const off = flow.onChange(listener);
  listener(flow.current());
  return off;
}
