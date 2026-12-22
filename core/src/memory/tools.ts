/**
 * `shadow-memory` tools, served by the Core MCP gateway (docs/06-memory.md §Voice commands,
 * task M5): `memory_list` (read), `memory_forget` (write; `all` raised to
 * confirm by services.yaml `confirm_inputs`) and `memory_note` (write, T5.2:
 * "not al / hatırla / unutma" and behaviour lessons, stored at once through
 * the same store filters as the extractor's writes).
 *
 * `all` is the string "true", not a boolean: the permission gate's
 * `confirm_inputs` compares string arguments only (permissions.ts), so a
 * boolean would slip past the confirmation. The schema accepts nothing but
 * the string "true", and any value the schema accepts is one the gate
 * escalates; a boolean `true` from the model fails validation and deletes
 * nothing.
 *
 * Results are Turkish text for the model. Entry texts are memory data: the
 * list says so, and forget tells the model to stop using removed entries.
 *
 * Role dev (docs/13 §7.7, T21.2): with a `DevWriteSink` the two write tools
 * check their arguments as always and then forward them to the Pi Core instead
 * of writing; the store itself is read only there. Payloads (fixed by T21.3,
 * docs/02 "Development Core link"): `memory_note` its checked arguments,
 * `memory_forget` `{ids}` only: `all` becomes the ids the mirror holds now, and
 * a text without ids is not forwarded (the Pi forgets existing entries only).
 * The Pi checks the same arguments again (`noteEntry`, dev-role.ts).
 */
import { z } from "zod";
import { piRefused, type DevWriteOutcome, type DevWriteSink } from "../dev-writes.js";
import type { LocalTool } from "../mcp-gateway.js";
import { selectRelevant } from "./match.js";
import { EXTERNAL_SOURCES, externalText } from "../external-text.js";
import { formatLesson, LESSON_TARGET_MAX_CHARS, LESSON_TARGET_MAX_WORDS, rejectReason } from "./filters.js";
import { normalizeEntryText, safeKeywords, type MemoryStore, type WriteRejection } from "./store.js";
import {
  isEntryId,
  isLessonRule,
  isMemoryKind,
  LESSON_RULES,
  MEMORY_BUDGETS,
  MEMORY_KINDS,
  warningKey,
  type LessonRule,
  type MemoryEntry,
  type MemoryKind,
} from "./types.js";

export const MEMORY_SERVER_NAME = "shadow-memory";
/** The only accepted value of `memory_forget.all` (see the module comment). */
export const FORGET_ALL_VALUE = "true";

function line(e: MemoryEntry): string {
  return `- [${e.id}] (${e.kind}) ${e.text}`;
}

/** `memory_list` body: brief + topic entries (optionally filtered by `query`) and warnings. */
export async function memoryListText(store: MemoryStore, query?: string): Promise<string> {
  const snap = await store.snapshot();
  const q = query?.trim();
  const pick = (entries: MemoryEntry[]) => (q ? selectRelevant(q, entries, { maxEntries: Infinity, maxChars: Infinity }) : entries);
  const out: string[] = ["Kalıcı hafıza kayıtları:"];
  const listed: string[] = [];
  const brief = pick(snap.brief.entries);
  let shown = brief.length;
  if (brief.length > 0) listed.push("", "Kısa bilgiler:", ...brief.map(line));
  for (const t of snap.topics) {
    const entries = pick(t.entries);
    if (entries.length === 0) continue;
    shown += entries.length;
    listed.push("", `${t.title}:`, ...entries.map(line));
  }
  if (shown === 0) out.push("", q ? "(bu aramaya uyan kayıt yok)" : "(hafıza boş)");
  else out.push(externalText(EXTERNAL_SOURCES.memory, listed.slice(1).join("\n")));
  out.push("", `Toplam: ${snap.count}/${MEMORY_BUDGETS.entriesMax} kayıt.`);
  if (snap.warnings.length > 0) out.push(`Uyarılar: ${snap.warnings.map(warningKey).join(", ")}`);
  return out.join("\n");
}

export interface ForgetArgs {
  ids?: readonly string[];
  all?: string;
  text?: string;
}

/** Tool result of a forwarded write (role dev). */
function forwardedText(outcome: DevWriteOutcome, what: "note" | "forget"): { text: string; isError: boolean } {
  if (outcome.status === "forwarded") {
    return what === "note"
      ? { text: "Not Pi çekirdeğine iletildi; hafızada görünmesi biraz sürebilir.", isError: false }
      : { text: "Unutma isteği Pi çekirdeğine iletildi. Bu bilgileri artık kullanma.", isError: false };
  }
  const nothing = what === "note" ? "not kaydedilmedi" : "hiçbir kayıt silinmedi";
  // T21.4: the Pi got it and did not take it (e.g. a duplicate note, an id it does not have).
  if (piRefused(outcome.reason)) {
    return { text: `Pi çekirdeği isteği kabul etmedi; ${nothing} (istek geliştirme kaydına yazıldı).`, isError: true };
  }
  return {
    text: `Geliştirme çekirdeği hafızaya kendisi yazmaz ve Pi çekirdeğine ulaşılamadı; ${nothing} (istek geliştirme kaydına yazıldı).`,
    isError: true,
  };
}

/** `memory_forget`: deletes entries and tombstones them (plus the optional `text`). With `writes` (role dev): forwarded instead. */
export async function memoryForget(store: MemoryStore, args: ForgetArgs, writes?: DevWriteSink): Promise<{ text: string; isError: boolean }> {
  const all = args.all === FORGET_ALL_VALUE;
  if (args.all !== undefined && !all) return { text: `'all' yalnızca "${FORGET_ALL_VALUE}" olabilir.`, isError: true };
  const ids = [...new Set(args.ids ?? [])];
  const bad = ids.filter((id) => !isEntryId(id));
  const text = args.text?.trim() || undefined;
  if (!all && ids.length === 0 && !text) return { text: "Unutulacak kayıt yok: 'ids', 'text' veya 'all' gerekli.", isError: true };
  if (writes) {
    // The one shape the Pi takes (T21.3): ids of existing entries. `all` = every id the mirror holds now.
    const good = all ? (await store.entries()).map((e) => e.id) : ids.filter(isEntryId);
    if (good.length === 0) {
      return all
        ? { text: "Hafıza zaten boştu.", isError: false }
        : { text: "Geliştirme çekirdeği yalnız kimliği bilinen kayıtları unutturabilir; önce memory_list ile kimliği bul.", isError: true };
    }
    return forwardedText(await writes.forward("memory_forget", { ids: good }), "forget");
  }
  const r = await store.forget({
    all,
    ids: ids.filter(isEntryId),
    ...(text ? { texts: [text] } : {}),
  });
  if (!r.ok && r.pending) {
    return {
      text: "Hafıza şu an tam yazılamadı; unutma isteği kaydedildi ve bir sonraki hafıza işleminde tamamlanacak. Bu bilgileri artık kullanma.",
      isError: true,
    };
  }
  if (!r.ok) return { text: "Hafıza yazılamadı; hiçbir kayıt silinmedi.", isError: true };
  const parts: string[] = [];
  if (r.removed.length > 0) {
    parts.push(
      `${r.removed.length} kayıt unutuldu (${r.removed.join(", ")}). Bu konuşmada daha önce gelen bu bilgileri artık kullanma.`,
    );
  } else if (all) parts.push("Hafıza zaten boştu.");
  const unknown = [...bad, ...r.unknown];
  if (unknown.length > 0) parts.push(`Bulunamayan kimlikler: ${unknown.join(", ")}.`);
  if (text) parts.push("Bu bilgi bundan sonra hatırlanmayacak.");
  if (parts.length === 0) parts.push("Eşleşen kayıt yok.");
  return { text: parts.join(" "), isError: false };
}

export interface NoteArgs {
  kind?: string;
  /** Every kind except `lesson`. */
  text?: string;
  /** `lesson` only (T5.4): the template, with `target`. */
  rule?: string;
  /** `lesson` only: the action or device the rule is about ("kombiyi kapatmak"). */
  target?: string;
  keywords?: readonly string[];
}

const LESSON_FIELDS_TEXT =
  "Ders için 'text' değil, 'rule' (\"ask_first\": önce onay iste, \"never\": asla yapma) ve 'target' (eylem ya da cihaz, ör. 'kombiyi kapatmak') ver.";

/** Turkish reason for a rejected `memory_note` (the model rephrases or tells the user). */
function noteRejectText(reason: WriteRejection, kind: MemoryKind): string {
  switch (reason) {
    case "permission":
    case "lesson":
      return kind === "lesson"
        ? `Ders kaydedilmedi: 'target' kısa bir eylem ya da cihaz olmalı (ör. 'kombiyi kapatmak', 'salon prizi'), en fazla ${LESSON_TARGET_MAX_CHARS} karakter ve ${LESSON_TARGET_MAX_WORDS} sözcük, noktalama işaretsiz. Kullanıcıyı, onayı ya da sormayı anlatan; olumsuz, koşullu veya istisna içeren hedefler kabul edilmez.`
        : "Kaydedilmedi: asistanın izinlerini veya onay kurallarını değiştiren bilgiler hafızaya yazılmaz.";
    case "secret":
    case "personal_number":
      return "Kaydedilmedi: şifre, kod, numara gibi gizli bilgiler hafızaya yazılmaz.";
    case "health":
      return "Kaydedilmedi: sağlıkla ilgili bilgiler hafızaya yazılmaz.";
    case "private_path":
      return "Kaydedilmedi: özel klasöre ait bilgiler hafızaya yazılmaz.";
    case "transient":
      return "Kaydedilmedi: anlık veya bugüne bağlı bilgiler kalıcı hafızaya yazılmaz.";
    case "tombstone":
      return "Kaydedilmedi: kullanıcı bu bilginin unutulmasını istemişti.";
    case "duplicate":
      return "Bu bilgi zaten hafızada.";
    case "memory_full":
    case "note_full":
    case "brief_full":
      return "Kaydedilmedi: hafıza dolu; önce eski kayıtlardan bazıları unutulmalı.";
    case "invalid_text":
      return `Kaydedilmedi: metin boş ya da ${MEMORY_BUDGETS.textMaxChars} karakterden uzun.`;
    default:
      return "Hafıza yazılamadı.";
  }
}

/**
 * `memory_note`: stores one entry at once ("not al", "bunu hatırla", a lesson).
 * The store runs the same output filters as for extracted entries. A lesson
 * takes no free text (T5.4): `rule` + `target` become a fixed template
 * (filters.ts `formatLesson`) and the target passes the lesson target check,
 * so the tool cannot store anything that loosens the assistant's behaviour.
 */
/**
 * The entry a `memory_note` call asks for: its kind and text (a lesson's text
 * built from `rule` + `target`), or the Turkish reason the arguments are not
 * usable. The store's own filters run later (`store.add`). Shared with the
 * Pi's write link (T21.3, dev-role.ts), so both check the same way.
 */
export function noteEntry(args: NoteArgs): { ok: true; kind: MemoryKind; text: string } | { ok: false; text: string } {
  const kind = args.kind;
  if (!isMemoryKind(kind)) return { ok: false, text: `'kind' şunlardan biri olmalı: ${MEMORY_KINDS.join(", ")}.` };
  if (kind === "lesson") {
    if (args.text !== undefined && args.text.trim() !== "") return { ok: false, text: LESSON_FIELDS_TEXT };
    if (!isLessonRule(args.rule) || typeof args.target !== "string") return { ok: false, text: LESSON_FIELDS_TEXT };
    return { ok: true, kind, text: formatLesson(args.rule, args.target) };
  }
  if (args.rule !== undefined || args.target !== undefined) {
    return { ok: false, text: "'rule' ve 'target' yalnız kind 'lesson' için; diğer türlerde 'text' ver." };
  }
  const text = args.text?.trim();
  if (!text) return { ok: false, text: "Kaydedilecek metin yok." };
  return { ok: true, kind, text };
}

export async function memoryNote(store: MemoryStore, args: NoteArgs, writes?: DevWriteSink): Promise<{ text: string; isError: boolean }> {
  const entry = noteEntry(args);
  if (!entry.ok) return { text: entry.text, isError: true };
  const { kind, text } = entry;
  if (writes) {
    // The store's text checks (normal form, output filters, tombstones) before anything leaves: a
    // text the Pi would refuse is refused here with the same answer and is not forwarded.
    const normal = normalizeEntryText(text);
    if (normal === undefined) return { text: noteRejectText("invalid_text", kind), isError: true };
    const forgotten = await store.isForgotten(normal);
    const reason = rejectReason(normal, { kind, isForgotten: () => forgotten });
    if (reason) return { text: noteRejectText(reason, kind), isError: true };
    // Keywords as the store keeps them: those failing the filters are dropped, never forwarded.
    const kept = safeKeywords(args.keywords) ?? [];
    const keywords = kept.length > 0 ? { keywords: kept } : {};
    const payload = kind === "lesson" ? { kind, rule: args.rule, target: args.target, ...keywords } : { kind, text: normal, ...keywords };
    return forwardedText(await writes.forward("memory_note", payload), "note");
  }
  const r = await store.add({ kind, text, keywords: args.keywords ?? [], source: { by: "tool" } });
  if (!r.ok) return { text: noteRejectText(r.reason, kind), isError: r.reason !== "duplicate" };
  return { text: `Not alındı (${r.entry.id}).`, isError: false };
}

/** The memory tools for the gateway (`kind: local` source). `writes`: role dev, the write tools forward (module comment). */
export function memoryTools(store: MemoryStore, writes?: DevWriteSink): LocalTool[] {
  return [
    {
      name: "memory_list",
      description: "Kullanıcı hakkında kalıcı hafızadaki kayıtları (kimlik, tür, metin) ve bütçe uyarılarını listeler. 'Neyi hatırlıyorsun' için.",
      shape: { query: z.string().max(200).optional().describe("İsteğe bağlı: yalnız bu sözcüklerle ilgili kayıtlar") },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        try {
          return { text: await memoryListText(store, args.query as string | undefined), isError: false };
        } catch {
          return { text: "Hafıza okunamadı.", isError: true };
        }
      },
    },
    {
      name: "memory_forget",
      description:
        "Kalıcı hafızadan kayıt siler ve bir daha öğrenilmemesini sağlar ('bunu unut'). Önce memory_list ile kimlikleri bul. " +
        `Her şeyi silmek için all: "${FORGET_ALL_VALUE}" (kullanıcıdan onay istenir).`,
      shape: {
        ids: z.array(z.string().max(20)).max(MEMORY_BUDGETS.entriesMax).optional().describe("memory_list'teki kayıt kimlikleri, ör. m-7f3a9c"),
        all: z.literal(FORGET_ALL_VALUE).optional().describe(`Tüm hafızayı silmek için "${FORGET_ALL_VALUE}"`),
        text: z
          .string()
          .max(MEMORY_BUDGETS.textMaxChars * 2)
          .optional()
          .describe("İsteğe bağlı: unutulacak bilginin kısa metni (kayıtlı olmasa da bir daha öğrenilmez)"),
      },
      annotations: { destructiveHint: true },
      handler: async (args) => {
        try {
          return await memoryForget(store, args as ForgetArgs, writes);
        } catch {
          return { text: "Hafıza yazılamadı.", isError: true };
        }
      },
    },
    {
      name: "memory_note",
      description:
        "Kalıcı hafızaya hemen bir kayıt yazar ('not al', 'bunu hatırla', 'unutma'). " +
        "kind 'lesson': kullanıcının düzelttiği bir hatadan ders; yalnız daha temkinli olmayı söyler. Ders için 'text' verme: " +
        "'rule' (\"ask_first\" = '<target> → önce onay iste', \"never\" = '<target> → asla yapma') ve 'target' (eylem ya da cihaz, ör. 'kombiyi kapatmak') ver; cümle bunlardan kurulur.",
      shape: {
        kind: z.enum(MEMORY_KINDS as [MemoryKind, ...MemoryKind[]]).describe("Kayıt türü; davranış dersi için lesson"),
        text: z
          .string()
          .max(MEMORY_BUDGETS.textMaxChars)
          .optional()
          .describe("lesson dışındaki türler için kısa Türkçe cümle, üçüncü şahıs ('Kullanıcı ... sever.')"),
        rule: z
          .enum(LESSON_RULES as [LessonRule, ...LessonRule[]])
          .optional()
          .describe("Yalnız lesson: ask_first (önce onay iste) ya da never (asla yapma)"),
        target: z
          .string()
          .max(LESSON_TARGET_MAX_CHARS)
          .optional()
          .describe("Yalnız lesson: kuralın konusu olan eylem ya da cihaz, ör. 'kombiyi kapatmak', 'salon prizi'"),
        keywords: z.array(z.string().max(40)).max(MEMORY_BUDGETS.keywordsMax).optional().describe("İsteğe bağlı 1-6 kısa anahtar sözcük"),
      },
      handler: async (args) => {
        try {
          return await memoryNote(store, args as NoteArgs, writes);
        } catch {
          return { text: "Hafıza yazılamadı.", isError: true };
        }
      },
    },
  ];
}
