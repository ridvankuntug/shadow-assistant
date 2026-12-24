/**
 * Where a tapped notification leads (T88.4): an inbox item that announces an answer opens that answer,
 * any other one the inbox. The item carries only the turn's id, never its text (T82.1). Pure functions.
 */
import { CATCH_UP_SUMMARY_ID, TURN_ITEM_PREFIX } from "../assistant/controller.ts";
import type { AssistantState } from "../assistant/state.ts";
import { hasFeature } from "../assistant/state.ts";
import type { NotificationInfo } from "../protocol/types.ts";

/** What a tap opens. `answer` with an empty `turnId`: which answer is not known, so the history is shown. */
export type OpenTarget = { panel: "answer"; turnId: string } | { panel: "notifications" };

/** The answer `item` announces; null when it announces none. "" for an item of a Core before T88 (no `turnId`). */
export function announcedTurn(item: NotificationInfo): string | null {
  if (item.turnId) return item.turnId;
  return item.source === "turn" && item.body === "" && item.title.startsWith("Yanıt hazır") ? "" : null;
}

/**
 * The target of the system notification of inbox item `id`; null = not known yet (no connection, or
 * the list is on its way). An item that is not listed any more was cleared or never known here: the
 * history has the answer if there is one.
 */
export function notificationTarget(state: AssistantState, id: string): OpenTarget | null {
  if (state.connection.status !== "connected") return null;
  // T60: the notification of an answer names its turn; it may have no inbox item.
  if (id.startsWith(TURN_ITEM_PREFIX)) return { panel: "answer", turnId: id.slice(TURN_ITEM_PREFIX.length) };
  if (!hasFeature(state, "notifications")) return { panel: "answer", turnId: "" };
  const { items, status } = state.notifications;
  const item = items?.find((i) => i.id === id);
  if (item) {
    const turnId = announcedTurn(item);
    return turnId === null ? { panel: "notifications" } : { panel: "answer", turnId };
  }
  // The inbox cannot be read: its panel says so.
  if (status === "error") return { panel: "notifications" };
  if (status !== "ready") return null;
  // The summary of several items is no item.
  return id === CATCH_UP_SUMMARY_ID ? { panel: "notifications" } : { panel: "answer", turnId: "" };
}
