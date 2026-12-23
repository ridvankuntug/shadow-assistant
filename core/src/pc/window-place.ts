/**
 * Where the window of a PC command is (docs/11 T92): `data.window` of the tray's answer, as the tray
 * checked it; `none` (`pc_focus_app` only): the app runs without a window. Absent from a tray older than T92 and while the PC is locked: then nothing is said about it.
 */
export type PcWindowPlace = "front" | "behind" | "unknown" | "none";

export function windowPlace(data: unknown): PcWindowPlace | undefined {
  const w = typeof data === "object" && data !== null ? (data as { window?: unknown }).window : undefined;
  return w === "front" || w === "behind" || w === "unknown" || w === "none" ? w : undefined;
}

/** For the model, after a `done` whose window is not in front: the user must hear it. */
export const NOT_IN_FRONT_NOTE = "Tell the user this too; do not say the window is in front. Do not call the tool again for it.";
