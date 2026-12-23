/**
 * The chat after something was lost (T88, docs/02 *Conversation restore*): a reloaded page shows the
 * device's last conversation again, and a message cut off by a lost connection becomes the whole answer
 * or is marked. Pure functions over the message list; nothing here is spoken or sent.
 */
import type { ConversationItem } from "../protocol/types.ts";
import { keyOf, MAX_MESSAGES, type ChatMessage } from "./state.ts";

/** The turn has its whole answer on screen. */
export function isAnswered(messages: readonly ChatMessage[], turnId: string): boolean {
  return messages.some((m) => m.key === keyOf(turnId, "assistant") && !m.pending && !m.unfinished && m.text !== "");
}

/** The turns whose end the Core has to tell, oldest first. */
export function turnsToAsk(messages: readonly ChatMessage[]): string[] {
  return [...new Set(messages.filter((m) => m.unfinished === "asking").map((m) => m.turnId))];
}

const lastOf = (messages: readonly ChatMessage[], turnId: string) => messages.map((m) => m.turnId).lastIndexOf(turnId);

/** The last message of `turnId` carries `mark`; the others of the turn none. */
function mark(messages: ChatMessage[], turnId: string, value: ChatMessage["unfinished"]): ChatMessage[] {
  const last = lastOf(messages, turnId);
  return messages.map((m, i) => {
    if (m.turnId !== turnId || m.unfinished === (i === last ? value : undefined)) return m;
    const next = { ...m };
    delete next.unfinished;
    return i === last && value ? { ...next, unfinished: value } : next;
  });
}

/** The connection is gone while these turns had no complete answer. */
export function markCut(messages: ChatMessage[], turnIds: Iterable<string>): ChatMessage[] {
  let out = messages;
  for (const id of new Set(turnIds)) if (!isAnswered(out, id)) out = mark(out, id, "asking");
  return out;
}

/** The turn is heard of again: nothing about it is cut off. */
export function clearCut(messages: ChatMessage[], turnId: string): ChatMessage[] {
  return messages.some((m) => m.turnId === turnId && m.unfinished) ? mark(messages, turnId, undefined) : messages;
}

/** The Core does not know how the turn ended (or did not say). */
export function markLost(messages: ChatMessage[], turnId: string): ChatMessage[] {
  return isAnswered(messages, turnId) ? messages : mark(messages, turnId, "lost");
}

function toMessage(item: ConversationItem, old?: ChatMessage): ChatMessage {
  return {
    key: keyOf(item.id, item.role),
    turnId: item.id,
    role: item.role,
    text: item.text,
    pending: false,
    tools: old?.tools ?? [],
    ...(old?.forgotten ? { forgotten: true as const } : {}),
    ...(item.state === "cancelled" ? { cancelled: true } : {}),
    ...(item.state === "unanswered" ? { unfinished: "lost" as const } : {}),
  };
}

/** What the Core stored of one turn already on screen (`turn`): the whole answer replaces the part, else it is marked. */
export function applyTurn(messages: ChatMessage[], turnId: string, items: readonly ConversationItem[], running: boolean): ChatMessage[] {
  if (!messages.some((m) => m.turnId === turnId) || isAnswered(messages, turnId)) return messages;
  const user = items.find((i) => i.role === "user");
  const answer = items.find((i) => i.role === "assistant");
  if (answer) {
    const key = keyOf(turnId, "assistant");
    const out: ChatMessage[] = [];
    for (const m of clearCut(messages, turnId)) {
      if (m.key === key) continue;
      // Speech whose words this side never got.
      out.push(m.turnId === turnId && !m.text && user ? toMessage(user, m) : m);
    }
    const at = lastOf(out, turnId);
    out.splice(at < 0 ? messages.findIndex((m) => m.key === key) : at + 1, 0, toMessage(answer, messages.find((m) => m.key === key)));
    return out;
  }
  if (running) return messages;
  // Stored, over and nothing missing (a spoken "evet" to a card, an answer without text).
  if (user && user.state !== "unanswered") return clearCut(messages, turnId);
  return markLost(messages, turnId);
}

/**
 * The device's last conversation (`conversation`) in front of what the page already shows. A message on
 * both sides appears once: the live one, unless it has no text yet. The first `forgotten` ones are
 * marked: the model does not remember them.
 */
export function restoreConversation(messages: ChatMessage[], items: readonly ConversationItem[], forgotten: number): ChatMessage[] {
  const live = new Map(messages.map((m) => [m.key, m]));
  const restored = new Map<string, ChatMessage>();
  items.forEach((item, i) => {
    const key = keyOf(item.id, item.role);
    const shown = live.get(key);
    const m = shown?.text ? shown : toMessage(item, shown);
    restored.set(key, i < forgotten ? { ...m, forgotten: true } : m);
  });
  return [...restored.values(), ...messages.filter((m) => !restored.has(m.key))].slice(-MAX_MESSAGES);
}
