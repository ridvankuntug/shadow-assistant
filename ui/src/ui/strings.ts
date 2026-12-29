/** User-facing Turkish strings. */
import type { StudioMessage } from "../wake/studio.ts";
import type { Notice, PcPermissionGroupKey, Phase } from "../assistant/state.ts";
import type { ConnectionStatus } from "../protocol/client.ts";
import type { DevAction, DevRuleInfo, DevRuleResults, DeviceNameItem, MemoryWarning, NotificationAction } from "../protocol/types.ts";
import type { HealthSyncError, ShellUpdateError } from "../platform/types.ts";
import type { Quality } from "../scene/quality.ts";
import type { SttStatus } from "./serviceHealth.ts";

export const PHASE_LABEL: Record<Phase, string> = {
  idle: "Hazır",
  listening: "Dinliyorum",
  thinking: "Düşünüyorum",
  speaking: "Konuşuyorum",
  awaiting_confirm: "Onay bekliyor",
};

export const CONNECTION_LABEL: Record<ConnectionStatus, string> = {
  connecting: "Bağlanıyor…",
  authenticating: "Kimlik doğrulanıyor…",
  connected: "Bağlı",
  reconnecting: "Bağlantı koptu",
  unauthorized: "Cihaz anahtarı reddedildi",
  incompatible: "Sürüm uyumsuz",
  closed: "Bağlı değil",
};

/**
 * The top bar's connection status (T44): a retry before the first welcome
 * says "Bağlanılamadı", not "Bağlantı koptu" (nothing was ever connected).
 */
export function connectionLabel(status: ConnectionStatus, connectedOnce: boolean): string {
  return status === "reconnecting" && !connectedOnce ? "Bağlanılamadı" : CONNECTION_LABEL[status];
}

/**
 * The chat's notice while waiting to reconnect, with the countdown that used
 * to sit in the top bar and widened it on a phone (T63).
 */
export function reconnectNoticeText(retryInMs?: number): string {
  return retryInMs === undefined
    ? "Çekirdeğe ulaşılamıyor."
    : `Çekirdeğe ulaşılamıyor; ${Math.ceil(retryInMs / 1000)} sn içinde yeniden denenecek.`;
}

/** The message area's accessible name (ui/kit MessageHost, T64.0). */
export const MESSAGES_LABEL = "Bildirimler";
/** A message box's close button (T64.0). */
export const MESSAGE_CLOSE_LABEL = "Kapat";

export type ConnectionMessageInfo = {
  /** The app reached the Core at least once since it was set up (T44). */
  connectedOnce: boolean;
  /** The Core address being tried. */
  coreUrl: string;
  /** Failed attempts in a row (`StatusEvent.attempt`). */
  attempt: number;
};

/**
 * The connection message box (T64.5): the short status as its title, then why,
 * what the app is doing and what the user can do, one paragraph per line. Only
 * what the app knows; the countdown stays in the chat's notice (T63), which
 * also has the "Şimdi dene" button.
 */
export function connectionMessage(info: ConnectionMessageInfo): { title: string; text: string } {
  const why = info.connectedOnce
    ? "Çekirdekle bağlantı kesildi. Bilgisayar kapalı ya da uykuda olabilir, ya da bu cihaz ona ağdan ulaşamıyor."
    : "Çekirdeğe bağlanılamadı. Bilgisayar kapalı ya da uykuda olabilir, adres yanlış olabilir ya da bu cihaz ona ağdan ulaşamıyor.";
  const trying =
    info.attempt > 0
      ? `${info.attempt} deneme başarısız oldu; kendiliğinden yeniden deneniyor.`
      : "Kendiliğinden yeniden deneniyor.";
  const todo = [
    "Beklemeden denemek için sohbetteki “Şimdi dene”ye dokun.",
    "Adres yanlışsa Ayarlar › Bağlantı ayarları'ndan düzelt.",
  ].join(" ");
  return {
    title: connectionLabel("reconnecting", info.connectedOnce),
    text: [why, `Adres: ${info.coreUrl}`, trying, todo].join("\n"),
  };
}

/** The stage label while the Core is not connected and nothing runs locally. */
const OFFLINE_STAGE_LABEL: Record<Exclude<ConnectionStatus, "connected">, string> = {
  connecting: "Bağlanıyor…",
  authenticating: "Bağlanıyor…",
  reconnecting: "Bağlanılamadı",
  unauthorized: "Bağlanılamadı",
  incompatible: "Sürüm uyumsuz",
  closed: "Bağlı değil",
};

/**
 * The stage's main status line. "Hazır" only with a connected Core: while
 * disconnected an idle stage shows the connection state instead (the talk and
 * send buttons are disabled then, so "ready" would be wrong). A phase that is
 * running (e.g. a reply still playing) keeps its own label.
 */
export function stageLabel(phase: Phase, status: ConnectionStatus): string {
  return stageOffline(phase, status) ? OFFLINE_STAGE_LABEL[status] : PHASE_LABEL[phase];
}

/** True when [stageLabel] shows the connection state rather than a phase (styled muted). */
export function stageOffline(phase: Phase, status: ConnectionStatus): status is Exclude<ConnectionStatus, "connected"> {
  return phase === "idle" && status !== "connected";
}

export const QUALITY_LABEL: Record<Quality, string> = {
  high: "Yüksek",
  medium: "Orta",
  low: "Düşük",
};

const NOTICE_TEXT: Record<string, string> = {
  unauthorized: "Cihaz anahtarı geçersiz. Bağlantı ayarlarını kontrol et.",
  bad_request: "Çekirdek isteği anlamadı.",
  stt_unavailable: "Sesli komut kullanılamıyor: ses tanıma servisine ulaşılamıyor. Yazarak devam edebilirsin.",
  tts_unavailable: "Seslendirme servisine ulaşılamıyor; cevap yalnızca yazılı.",
  model_error: "Model bir hata verdi. Tekrar dener misin?",
  busy: "Shadow şu an başka bir isteği işliyor.",
  usage_limit: "Kullanım limitine ulaşıldı.",
  internal: "Çekirdekte beklenmeyen bir hata oluştu.",
  incompatible: "Çekirdek bu arayüzün protokol sürümünü desteklemiyor. Arayüzü ya da çekirdeği güncelle.",
  confirm_pending: "Önce onay kartını yanıtla: düğmeyle ya da sesle (“evet” / “hayır”).",
  not_an_answer: "Onay için yalnızca “evet” ya da “hayır” de; istersen düğmeleri kullan.",
  not_connected: "Çekirdeğe bağlı değil.",
  too_short: "Konuşmak için düğmeye basılı tut ya da bir kez dokunup konuş, sonra tekrar dokun.",
  mic_permission_denied: "Mikrofon izni verilmedi. Tarayıcı ayarlarından izin ver.",
  mic_not_supported: "Bu ortamda mikrofon kullanılamıyor (tarayıcıda https ya da localhost gerekir).",
  mic_busy: "Mikrofon başka bir uygulama tarafından kullanılıyor.",
  mic_timeout: "Mikrofon yanıt vermedi.",
  mic_capture_aborted: "Uygulama arka plana geçtiği için kayıt durduruldu; ses gönderilmedi.",
  mic_unknown: "Mikrofon kaydı başarısız oldu.",
  // T97.1: speech to text on the phone. Nothing else is tried after any of these.
  confirm_buttons: "Bilgisayardaki ses tanıma kapalıyken onay sesle verilemez. Karttaki düğmeleri kullan.",
  speech_permission_denied: "Sesli komut kullanılamıyor: mikrofon izni yok. Telefonun uygulama ayarlarından izin ver.",
  speech_not_supported: "Sesli komut kullanılamıyor: bu telefonda cihaz üstü ses tanıma yok. Yazarak devam edebilirsin.",
  speech_language_unavailable:
    "Sesli komut kullanılamıyor: telefonda cihaz üstü ses tanımanın Türkçe dil paketi yok. Yazarak devam edebilirsin.",
  speech_busy: "Sesli komut şu an kullanılamıyor: mikrofon ya da telefonun ses tanıması meşgul. Biraz sonra yeniden dene.",
  speech_no_speech: "Ne dediğini anlayamadım. Yeniden dene ya da yaz.",
  speech_capture_aborted: "Uygulama arka plana geçtiği için dinleme durduruldu; bir şey gönderilmedi.",
  speech_failed: "Sesli komut kullanılamıyor: telefonun ses tanıması yanıt vermedi. Yazarak devam edebilirsin.",
  playback_failed: "Ses çalınamadı.",
  tts_failed: "Cevap seslendirilemedi.",
  gemini_failed: "Gemini açılamadı: cihazda Gemini uygulaması ya da bir tarayıcı bulunamadı.",
  announcements_dropped: "Bazı acil bildirimler sesli okunmadı (sırada çok fazla vardı); Bildirimler panelinde duruyorlar.",
};

/** Spoken once after the queued urgent items: how many were not read aloud (T48.3). */
export function announcementsOverflowText(count: number): string {
  return `${count} acil uyarı daha var`;
}

/**
 * Note under the mic button for the speech-to-text health (null = none).
 * `off`/`loading` come with a disabled mic; `failed` keeps the mic usable so
 * the user can retry the model load; `idle` is only a soft hint.
 */
export function sttNote(status: SttStatus): { text: string; soft: boolean } | null {
  switch (status) {
    case "off":
      return { text: "Sesli komut kullanılamıyor — yazarak devam edebilirsin.", soft: false };
    case "loading":
      return { text: "Ses tanıma hazırlanıyor — şimdilik yazarak devam edebilirsin.", soft: false };
    case "failed":
      return { text: "Ses tanıma modeli yüklenemedi — tekrar denemek için basabilirsin.", soft: false };
    case "idle":
      return { text: "İlk sesli mesajın çözülmesi birkaç saniye sürebilir.", soft: true };
    default:
      return null;
  }
}

/** The note while the phone recognizes speech itself (T97.1); `confirm`: a card is open, which this voice cannot answer. */
export function deviceSpeechNote(confirm: boolean): { text: string; soft: boolean } {
  return confirm
    ? { text: "Bilgisayardaki ses tanıma kapalı — onayı karttaki düğmelerle ver.", soft: false }
    : { text: "Bilgisayardaki ses tanıma kapalı — konuşman telefonda yazıya çevrilir, ses telefondan çıkmaz.", soft: true };
}

/**
 * `retryAt`: only used for `usage_limit` (the reset time, epoch ms); `now` is
 * for tests.
 */
export function noticeText(code: string, message?: string, retryAt?: number, now = Date.now()): string {
  if (code === "usage_limit") return usageLimitText(retryAt, now);
  return NOTICE_TEXT[code] ?? (message ? `Hata: ${message}` : `Beklenmeyen hata (${code}).`);
}

/** The text of a notice card, with everything the notice carries (e.g. a usage_limit reset time). */
export function noticeMessage(notice: Notice, now = Date.now()): string {
  return noticeText(notice.code, notice.message, notice.retryAt, now);
}

// Locative suffix (-da/-de/-ta/-te) after a clock time, from the last number
// word as it is read aloud: "14:30" -> otuz -> 'da, "14:00" -> dört -> 'te.
const UNIT_SUFFIX = ["da", "de", "de", "te", "te", "te", "da", "de", "de", "da"]; // sıfır, bir … dokuz
const TENS_SUFFIX = ["", "da", "de", "da", "ta", "de"]; // on, yirmi, otuz, kırk, elli

/** `'da` / `'de` / `'ta` / `'te` for a time `hour:minute` (hour 0-23, minute 0-59). */
export function timeLocativeSuffix(hour: number, minute: number): string {
  const n = minute === 0 ? hour : minute;
  if (n === 0) return "'da";
  return `'${n % 10 !== 0 ? UNIT_SUFFIX[n % 10] : TENS_SUFFIX[Math.floor(n / 10) % 10]}`;
}

/**
 * "Kullanım limitine ulaşıldı; 14:30'da sıfırlanır." The date is added when the
 * reset is not today; without a usable future `retryAt` only the first part.
 */
export function usageLimitText(retryAt: number | undefined, now = Date.now()): string {
  const base = NOTICE_TEXT.usage_limit;
  if (retryAt === undefined || !Number.isFinite(retryAt) || retryAt <= now) return base;
  const d = new Date(retryAt);
  if (Number.isNaN(d.getTime())) return base;
  const h = d.getHours();
  const m = d.getMinutes();
  const hhmm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const when = sameDay ? hhmm : `${d.toLocaleDateString("tr-TR", { day: "numeric", month: "long" })} ${hhmm}`;
  return `${base.slice(0, -1)}; ${when}${timeLocativeSuffix(h, m)} sıfırlanır.`;
}

export function toolStatusText(status: "started" | "done" | "denied" | "error"): string {
  switch (status) {
    case "started":
      return "çalışıyor";
    case "done":
      return "tamam";
    case "denied":
      return "reddedildi";
    case "error":
      return "hata";
  }
}

export function resolvedText(approved: boolean, by: "button" | "voice" | "timeout"): string {
  if (by === "timeout") return "Onay süresi doldu; işlem yapılmadı.";
  const how = by === "voice" ? "sesle" : "düğmeyle";
  return approved ? `Onaylandı (${how}).` : `Reddedildi (${how}).`;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("tr-TR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

// ---------------------------------------------------------------- memory panel

/**
 * A memory warning for the panel. `topic` (or the older `code:<topic>` form)
 * is shown with its title when `titles` knows it; unknown codes as free text.
 */
export function memoryWarningText(w: MemoryWarning, titles: Record<string, string> = {}): string {
  const [code, inlineTopic] = w.code.split(":", 2);
  const topic = w.topic ?? inlineTopic;
  const name = topic ? `“${titles[topic] ?? topic}”` : "Bir";
  switch (code) {
    case "brief_over_budget":
      return "Kısa özet önerilen boyutu aştı.";
    case "brief_truncated":
      return "Kısa özet çok uzun; Shadow yalnızca baş kısmını kullanıyor.";
    case "note_over_budget":
      return `${name} notu önerilen boyutu aştı.`;
    case "note_full":
      return `${name} notu dolu; bu konuya yeni bilgi eklenmiyor.`;
    case "memory_full":
      return "Hafıza dolu; yeni bilgi eklenmiyor. Gereksiz kayıtları silebilirsin.";
    default:
      return topic && !inlineTopic ? `Uyarı: ${w.code} (${topic})` : `Uyarı: ${w.code}`;
  }
}

/** Why the last memory request failed (`timeout` / `connection` are local codes). */
export function memoryErrorText(code: string, message?: string | null): string {
  switch (code) {
    case "timeout":
      return "Çekirdek hafıza isteğine yanıt vermedi.";
    case "connection":
      return "Bağlantı koptu; hafıza alınamadı.";
    case "bad_request":
      return "Çekirdek isteği reddetti: kayıt artık yok ya da hafıza kapalı. Listeyi yenile.";
    default:
      return noticeText(code, message ?? undefined);
  }
}

/** "412 / 800 karakter" */
export function memoryCharsText(chars: number, budget?: number): string {
  return budget ? `${chars} / ${budget} karakter` : `${chars} karakter`;
}

// ------------------------------------------------------- development panel

export const DEV_ACTION_LABEL: Record<DevAction, string> = {
  add_rule: "Kuralı ekle",
  ignore: "Yok say",
  fixed: "Düzeltildi",
  remove_rule: "Kaldır",
  accept: "Kabul",
  // T28.3: the cause buttons of a voice `misunderstood` note (the selected one is shown pressed).
  cause_stt: "Ses tanıma",
  cause_understanding: "Anlama",
};

/** Button label for an action on an item: `add_rule` on a suspended rule is "Yeniden aç". */
export function devActionLabel(action: DevAction, status: string): string {
  return action === "add_rule" && status === "suspended" ? "Yeniden aç" : DEV_ACTION_LABEL[action];
}

/** The question asked before an action that changes how the home is controlled; null = no question. */
export function devConfirmText(action: DevAction, status: string): { question: string; yes: string; label: string } | null {
  if (action === "add_rule" && status === "suspended") {
    return {
      question: "Bu kural yeniden etkinleşsin mi? Hata sayacı sıfırlanır; bu kalıba uyan cümleler yine modele sorulmadan doğrudan çalışır.",
      yes: "Evet, yeniden aç",
      label: "Kuralı yeniden açma onayı",
    };
  }
  if (action === "add_rule") {
    return {
      question: "Bu kural etkinleşsin mi? Bu kalıba uyan cümleler artık modele sorulmadan doğrudan çalışır.",
      yes: "Evet, ekle",
      label: "Kural ekleme onayı",
    };
  }
  if (action === "remove_rule") {
    return {
      question: "Bu kural kaldırılsın mı? Bu kalıba uyan cümleler yine modele sorulur ve bu kalıp bir daha önerilmez.",
      yes: "Evet, kaldır",
      label: "Kural kaldırma onayı",
    };
  }
  return null;
}

const DEV_STATUS: Record<string, string> = {
  candidate: "aday",
  active: "etkin",
  suspended: "askıya alındı",
  rejected: "reddedildi",
  open: "açık",
  ignored: "yok sayıldı",
  fixed: "düzeltildi",
};

/** Item status in Turkish; unknown values as-is (docs/02 *Development*). */
export function devStatusText(status: string): string {
  return DEV_STATUS[status] ?? status;
}

const DEV_KIND: Record<string, string> = {
  learned_rule: "Öğrenilen kural",
  new_tool: "Yeni araç",
  tool_added: "Araç eklendi",
  tool_removed: "Araç kaldırıldı",
  tool_changes: "Araç listesi değişti",
  rule_unmatched: "Kurala uymayan araç",
  missing_capability: "Eksik yetenek",
  wandering: "Uzayan tur",
  tool_error: "Araç hatası",
  rule_suspended: "Askıya alınan kural",
  unknown_name: "Bilinmeyen ad",
  ha_urgency: "Ev uyarısı aciliyet önerisi",
  misunderstood: "Yanlış anlaşılan komut",
};

/** Note kind heading; unknown kinds as-is. */
export function devKindText(kind: string): string {
  return DEV_KIND[kind] ?? kind;
}

const DEV_TOOL: Record<string, string> = {
  intent__HassTurnOn: "aç",
  intent__HassTurnOff: "kapat",
  light__HassLightSet: "parlaklık ayarla",
  pc_open_app: "bilgisayarda uygulama aç",
  pc_play_game: "bilgisayarda oyun aç",
  pc_open_site: "bilgisayarda site aç",
};

/** What a learned rule does, as a Turkish label; unknown tools by name. */
export function devToolText(tool: string): string {
  return DEV_TOOL[tool] ?? tool;
}

const DEV_DOMAIN: Record<string, string> = {
  light: "ışık",
  switch: "priz / anahtar",
  media_player: "medya oynatıcı",
};

/** "ışık, medya oynatıcı"; unknown domains as-is. */
export function devDomainsText(domains: readonly string[]): string {
  return domains.map((d) => DEV_DOMAIN[d] ?? d).join(", ");
}

const DEV_SLOT: Record<string, string> = { "<ad>": "‹cihaz›", "<sayi>": "‹sayı›", "<hedef>": "‹hedef›" };

/** The rule pattern with its slots: `[<ad>, yüzde, <sayi>, yap]` → "‹cihaz› yüzde ‹sayı› yap". */
export function devPatternText(tokens: readonly string[]): string {
  return tokens.map((t) => DEV_SLOT[t] ?? t).join(" ");
}

/** T75: results of a rule's uses, and the hit rate once the Core has enough of them. */
function devResultLines(r: DevRuleResults, hitRate: number | undefined): string[] {
  const known = r.worked + r.mixed + r.failed;
  if (known + r.unknown === 0) return ["Sonuç: henüz kayıt yok"];
  return [
    `Sonuç: ${r.worked} işe yaradı, ${r.mixed} karışık, ${r.failed} olmadı, ${r.unknown} bilinmiyor`,
    hitRate === undefined ? `İsabet: az veri (bilinen ${known} sonuç), oran için erken` : `İsabet: %${hitRate} (bilinen ${known} sonuç)`,
  ];
}

/** T75: shown on an active rule with a low hit rate; the user decides. */
export const DEV_LOW_HIT_RATE = "Öneri: bu kuralın isabeti düşük. Gözden geçir; istersen kaldır. Sen karar vermeden değişmez.";

/** How far a rule generalizes, shown before "Kuralı ekle". */
export function devRuleDetails(rule: DevRuleInfo): string[] {
  const lines = [`Eylem: ${devToolText(rule.tool)}`];
  if (rule.domains.length > 0) lines.push(`Cihaz türü: ${devDomainsText(rule.domains)}`);
  if (rule.numberRange) lines.push(`Sayı aralığı: ${rule.numberRange.min}–${rule.numberRange.max}`);
  lines.push(`${rule.observations} kez görüldü`);
  if (rule.results) lines.push(...devResultLines(rule.results, rule.hitRate));
  return lines;
}

/** Badge / button label: "3 açık öğe". */
export function devOpenText(open: number): string {
  return `${open} açık öğe`;
}

export const DEV_TITLE = "Geliştirme";

export const DEV_INTRO = "Öğrenilen kurallar ve geliştirme notları; bildirim gönderilmez.";

export const DEV_CANNOT_MANAGE =
  "Bu cihaz kural ekleyemez veya kaldıramaz. Çekirdekte CORE_DEV_DEVICES ayarına bu cihazın adı eklenmeli.";

export const DEV_EMPTY = "Geliştirme öğesi yok.";

export const DEV_RULES_HEADING = "Öğrenilen kurallar";

/** T28.3: section of the turns the user flagged with "yanlış anladın". */
export const DEV_MISUNDERSTOOD_HEADING = "Yanlış anlaşılan komutlar";

/** T28.3: sub-list titles by error source, in display order. */
export const DEV_CAUSE_TITLE = {
  unknown: "Belirlenmedi",
  stt: "Ses tanıma hatası",
  understanding: "Anlama hatası",
} as const;

/** T28.3: how the flagged turn was entered. */
/** Sliders under the voice picker (T59.2). */
export const SPEECH_SPEED_LABEL = "Konuşma hızı";
export const SPEECH_QUALITY_LABEL = "Kalite";
export const SPEECH_QUALITY_HINT = "Yüksek değer daha iyi ses verir ama cevap daha geç başlar.";
export const DEV_INPUT_LABEL = { voice: "Sesli", text: "Yazılı" } as const;

/** T28.3: the recognized text of a flagged turn; the Core may have cut it (ends with "…"). */
export function devRecognizedText(text: string): string {
  return `tanınan metin: “${text}”${text.endsWith("…") ? " (kısaltılmış olabilir)" : ""}`;
}

/** T28.3: "katman 0 · kural lights_on"; only the parts that exist, "" if neither. */
export function devRouteText(tier?: number, route?: string): string {
  return [tier !== undefined ? `katman ${tier}` : "", route ? `kural ${route}` : ""].filter(Boolean).join(" · ");
}

/** Fixed texts of the development panel (buttons and states). */
export const DEV_UI = {
  refresh: "Yenile",
  offline: "Bağlantı yok.",
  loading: "Yükleniyor…",
  acting: "İşleniyor…",
  cancel: "Vazgeç",
} as const;

/** Meta line of a dev-note: "açık · 3 kez · son: 12:30" (`seen` empty → no "son" part). */
export function devNoteMetaText(status: string, count: number, seen: string): string {
  return `${devStatusText(status)} · ${count} kez${seen ? ` · son: ${seen}` : ""}`;
}

/**
 * A command that produced a dev-note (T69): `son komut: “…” (zaman)` for the
 * newest, `önceki: “…” (zaman)` for the older ones; no time part without one.
 */
export function devCommandText(text: string, when: string, newest: boolean): string {
  return `${newest ? "son komut" : "önceki"}: “${text}”${when ? ` (${when})` : ""}`;
}

/** Collapsed list title of a `tool_changes` note (T27): "Eklenen araçlar (51)" / "Kaybolan araçlar (1)". */
export function devChangesTitle(which: "added" | "removed", count: number): string {
  return `${which === "added" ? "Eklenen araçlar" : "Kaybolan araçlar"} (${count})`;
}

/** Why the last Development request failed (`timeout` / `connection` are local codes). */
export function devErrorText(code: string, message?: string | null): string {
  switch (code) {
    case "timeout":
      return "Çekirdek geliştirme isteğine yanıt vermedi.";
    case "connection":
      return "Bağlantı koptu; geliştirme listesi alınamadı.";
    case "unknown_item":
      return "Bu öğe artık listede yok. Listeyi yenile.";
    case "not_allowed":
      return "Bu işlem bu öğe için geçerli değil ya da bu cihazın yetkisi yok.";
    case "bad_request":
      return "Çekirdek isteği reddetti. Listeyi yenile.";
    default:
      return noticeText(code, message ?? undefined);
  }
}

// ------------------------------------------------------- notification inbox

export const NOTIFICATION_ACTION_LABEL: Record<NotificationAction, string> = {
  read: "Okundu",
  unread: "Okunmadı",
  delete: "Gördüm",
  suppress: "Tekrar gösterme",
  urgent_yes: "Bu acildi",
  urgent_no: "Acil değildi",
};

/** Shown on an item after its urgency signal was sent (the Core suggests a change after three). */
export const NOTIFICATION_FEEDBACK_SENT: Record<"urgent_yes" | "urgent_no", string> = {
  urgent_yes: "Kaydedildi: acildi. Üç kez aynı yönde olunca Geliştirme'de öneri çıkar.",
  urgent_no: "Kaydedildi: acil değildi. Üç kez aynı yönde olunca Geliştirme'de öneri çıkar.",
};

/**
 * Short hints of the two ways to clear an inbox item (button tooltip and the
 * confirm question): "Gördüm" records nothing, so a lasting condition may come
 * back once after a Core restart; "Tekrar gösterme" keeps it hidden while it lasts.
 */
export const NOTIFICATION_DISMISS_HINT: Record<"delete" | "suppress", string> = {
  delete: "Tüm cihazlardan kalkar. Durum sürüyorsa Core yeniden başlayınca bir kez daha gelebilir.",
  suppress: "Tüm cihazlardan kalkar ve durum sürdükçe gösterilmez. Durum düzelip yeniden olursa tekrar gelir.",
};

const NOTIFICATION_SOURCE: Record<string, string> = {
  service: "Servis",
  backup: "Yedekleme",
  ha: "Ev",
  "device-state": "Cihaz durumu",
  turn: "Yanıt",
  job: "Zamanlanmış iş",
  decision: "Karar bekleyen",
  "claude-login": "Claude girişi",
  "vault-sync": "Vault eşitleme",
  "pc-wake": "Bilgisayarı uyandırma",
  test: "Deneme",
};

/** Producer name in Turkish; unknown sources as-is (docs/02 *Notifications*). */
export function notificationSourceText(source: string): string {
  return NOTIFICATION_SOURCE[source] ?? source;
}

/** Badge / heading label: "3 okunmamış bildirim". */
export function notificationsUnreadText(unread: number): string {
  return `${unread} okunmamış bildirim`;
}

/** Why the last inbox request failed (`timeout` / `connection` are local codes). */
export function notificationsErrorText(code: string, message?: string | null): string {
  switch (code) {
    case "timeout":
      return "Çekirdek bildirim isteğine yanıt vermedi.";
    case "connection":
      return "Bağlantı koptu; bildirimler alınamadı.";
    case "unknown_item":
      return "Bu bildirim artık yok. Listeyi yenile.";
    case "bad_request":
      return "Çekirdek isteği reddetti. Listeyi yenile.";
    case "notifications_unavailable":
      return "Bildirimler okunamadı.";
    default:
      return noticeText(code, message ?? undefined);
  }
}

// ------------------------------------------------------- PC permission page ("İzinler", docs/11 D3)

export const PC_PERMISSIONS_TITLE = "İzinler";

/** The verb shown after the target ("Steam · aç"). The Core sends only the target name, so no case suffix is ever built. */
const PC_ACTION_VERB: Record<string, string> = {
  open_app: "aç",
  focus_app: "öne getir",
  close_app: "kapat",
  force_close_app: "zorla kapat",
  open_site: "aç",
  web_search: "ara",
  media_search: "ara",
  volume: "değiştir",
  media: "oynat / duraklat",
  lock: "kilitle",
  sleep: "uyut",
  shutdown: "kapat",
  restart: "yeniden başlat",
  play_game: "başlat",
  game_mode_on: "aç",
  game_mode_off: "kapat",
};

/** Row label: "‹target› · ‹verb›"; an unknown action shows the target with the action as-is. */
export function pcPermissionLabel(label: string, action: string): string {
  return `${label} · ${PC_ACTION_VERB[action] ?? action}`;
}

/** The buttons on a refused PC command (T93) and the quiet line that takes their place. */
export const PERMISSION_OFFER_LABEL = { once: "Bir kez izin ver", always: "Her zaman izin ver" } as const;
export const PERMISSION_OFFER_DONE = {
  sent: "Gönderiliyor…",
  once: "Bir kez izin verildi",
  always: "Her zaman izin verildi",
  expired: "İzin düğmelerinin süresi doldu",
} as const;

/** "3 kez istendi"; a row that is on from the start (T91, game mode) may never have been asked for. */
export function pcPermissionRequestsText(requests: number): string {
  if (requests === 0) return "henüz istenmedi";
  return `${requests} kez istendi`;
}

/** The İzinler count in words, for screen readers: "2 yeni izin satırı". */
export function pcPermissionsUnseenText(unseen: number): string {
  return `${unseen} yeni izin satırı`;
}

/** The page's headings (T35.1), by the Core's `rows[].group`; a heading without rows is not shown. */
export const PC_PERMISSIONS_GROUP: Record<PcPermissionGroupKey, string> = {
  power: "Güç ve kilit",
  apps: "Uygulamalar",
  games: "Oyunlar",
  sites: "Siteler",
  search: "Arama",
  watch: "Dizi ve film",
  audio: "Ses ve medya",
  other: "Diğer",
};

/** The mark of a row added by a refused request and not yet seen (it is listed first under its heading). */
export const PC_PERMISSION_NEW = "yeni";

/** "Kaldır" on a row (T39) and its confirmation. */
export const PC_PERMISSION_DELETE = {
  button: "Kaldır",
  acting: "Kaldırılıyor…",
  question: "Bu satır silinsin mi? Bir sonraki istekte kapalı olarak yeniden eklenir.",
  yes: "Evet, kaldır",
  cancel: "Vazgeç",
  label: "İzin satırı silme onayı",
} as const;

export const PC_PERMISSIONS_INTRO =
  "Shadow'un bilgisayarda yapabilecekleri. Her şey kapalı başlar; izinli olmayan bir komut istendiğinde satır kapalı olarak buraya eklenir. Anahtarları yalnız buradan sen değiştirirsin; ses ya da model değiştiremez.";

export const PC_PERMISSIONS_EMPTY = "Henüz izin satırı yok.";

export const PC_PERMISSIONS_CANNOT_MANAGE =
  "Bu cihaz izinleri değiştiremez. Çekirdekte CORE_PC_PERMISSION_DEVICES ayarına bu cihazın adı eklenmeli.";

export const PC_PERMISSIONS_UNAVAILABLE =
  "İzin listesi okunamadı; bilgisayar komutları kapalı. Dosya elle geri yüklenip Çekirdek yeniden başlatılmalı.";

/** Shown under a risky row that is on (shut down, restart, sleep, force-close). */
export const PC_PERMISSION_RISKY_NOTE = "Açık olsa da her seferinde onay sorulur.";

/** Why the last request of the page failed (`timeout` / `connection` are local codes). */
export function pcPermissionsErrorText(code: string, message?: string | null): string {
  switch (code) {
    case "timeout":
      return "Çekirdek izin isteğine yanıt vermedi.";
    case "connection":
      return "Bağlantı koptu; izin listesi alınamadı.";
    case "unknown_item":
      return "Bu satır artık listede yok. Listeyi yenile.";
    case "not_allowed":
      return "Bu cihaz izinleri değiştiremez.";
    case "pc_permissions_unavailable":
      return PC_PERMISSIONS_UNAVAILABLE;
    case "bad_request":
      return "Çekirdek isteği reddetti. Listeyi yenile.";
    default:
      return noticeText(code, message ?? undefined);
  }
}

// ------------------------------------------------ the Core's home address (Android shell, T65.2)

/** The connect screen's main address field; on the web it is the only address, so no "home/away" wording. */
export const CORE_ADDRESS_LABEL = "Çekirdek adresi";
/** The same field where the shell also offers a home address (Android): the away address (T64.1). */
export const AWAY_ADDRESS_LABEL = "Çekirdeğin dış adresi";
export const AWAY_ADDRESS_HINT =
  "Dışarıdayken (Tailscale) kullanılır; evde, ev adresi boşsa ya da yanıt vermezse de bu adres denenir.";
/** The connect screen's optional field (only where the shell offers it; the Android app picks home or away). */
export const HOME_ADDRESS_LABEL = "Çekirdeğin ev adresi (isteğe bağlı)";
export const HOME_ADDRESS_HINT =
  "Evde Wi-Fi'dayken önce bu adres denenir (ör. ws://192.168.1.20:8700/ws); yanıt vermezse dış adres kullanılır. Şifresiz (ws://) yalnız ev ağındaki bir IPv4 adresine izinli.";
export const HOME_ADDRESS_INVALID = "Geçerli bir ev adresi gir: ws://adres:port/ws ya da wss://adres/ws.";
export const HOME_ADDRESS_CLEARTEXT =
  "Şifresiz bağlantı yalnız ev ağındaki bir IPv4 adresine (10.x.x.x, 172.16–31.x.x, 192.168.x.x) izinli; başka bir adres için wss:// kullan.";

// ------------------------------------------- confirm card "Evet, hep bu" (docs/14 Decision 7)

/** The three answers of a card that offers `remember`. */
export const CONFIRM_REMEMBER_LABEL = { no: "Hayır", once: "Evet", always: "Evet, hep bu" } as const;

/** What the user said and which device it means: "“bahçe pompasnı” → Bahçe Pompası". */
export function confirmRememberText(spoken: string, target: string): string {
  return `“${spoken}” → ${target}`;
}

export const CONFIRM_REMEMBER_HINT =
  "“Evet” yalnız bu seferlik. “Evet, hep bu”: bu söz bu cihaz için kaydedilir, bir dahaki sefere sorulmaz.";

export const CONFIRM_REMEMBER_VOICE_HINT = "Sesle de cevap verebilirsin: “evet”, “evet hep bu” ya da “hayır”.";

// ------------------------------------------------ scheduled jobs in the settings (docs/19 D11)

export const JOBS_TITLE = "Zamanlanmış işler";
export const JOBS_INTRO = "Günde bir kez, belirlenen saatte çalışır; yalnız bilgi verir, evde bir şey değiştirmez.";
export const JOBS_CANNOT_MANAGE = "Bu cihaz zamanlanmış işleri değiştiremez. Çekirdekte CORE_DEV_DEVICES ayarına bu cihazın adı eklenmeli.";

/** Office days of a job (T84.1); the index + 1 is the weekday of the protocol. */
export const WEEKDAYS = ["Pzt", "Sal", "Çar", "Per", "Cum", "Cmt", "Paz"] as const;
export const JOB_OFFICE_DAYS = "Ofis günleri";
export const JOB_OFFICE_TIME = "Ofis günü saati";
export const JOB_OTHER_TIME = "Diğer günlerin saati";
export const JOB_NO_OFFICE_DAY = "Ofis günü işaretli değil: her gün diğer günlerin saatinde çalışır.";

/** A whole `HH:MM`, as the Core takes it. */
export const isJobTime = (time: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

/** What an outcome says before the note; `done` and `clear` say nothing, the note is enough. */
const JOB_OUTCOME: Record<string, string> = {
  started: "çalışıyor",
  failed: "yapılamadı",
  timeout: "yapılamadı",
  interrupted: "yarıda kaldı",
  cancelled: "durduruldu",
  skipped: "atlandı",
  suppressed: "Kart gizli",
};

/** "Son çalışma: 22.12, 12 ışık, 3 kapı/pencere; 1 açık"; undefined while it never ran. */
export function jobLastText(last: { day: string; outcome: string; note?: string } | undefined): string | undefined {
  if (!last) return undefined;
  const [, month, day] = last.day.split("-");
  const outcome = Object.hasOwn(JOB_OUTCOME, last.outcome) ? JOB_OUTCOME[last.outcome] : undefined;
  return `Son çalışma: ${[day && month ? `${day}.${month}` : last.day, outcome, last.note].filter(Boolean).join(", ")}`;
}

/** Why the last request of the section failed (`timeout` / `connection` are local codes). */
export function jobsErrorText(code: string, message?: string | null): string {
  switch (code) {
    case "timeout":
      return "Çekirdek zamanlanmış işler isteğine yanıt vermedi.";
    case "connection":
      return "Bağlantı koptu; zamanlanmış işler alınamadı.";
    case "not_allowed":
      return "Bu cihaz zamanlanmış işleri değiştiremez.";
    case "unknown_item":
    case "bad_request":
      return "Çekirdek isteği reddetti. Listeyi yenile.";
    case "internal":
      return "Zamanlanmış işler okunamadı ya da kaydedilemedi.";
    default:
      return noticeText(code, message ?? undefined);
  }
}

// ------------------------------------------------ health data in the settings (docs/21 D6)

export const HEALTH_TITLE = "Sağlık";
export const HEALTH_INTRO = "Telefonundaki Health Connect verileri. Kapalı türün yeni verisi kaydedilmez.";
export const HEALTH_CANNOT_MANAGE = "Bu cihaz sağlık ayarlarını değiştiremez. Çekirdekte CORE_DEV_DEVICES ayarına bu cihazın adı eklenmeli.";

/** The part only the Android app shows. */
export const HEALTH_PHONE = {
  oldApp: "Bu bölüm için uygulamayı güncelle.",
  unreadable: "Health Connect'in durumu okunamadı.",
  unsupported: "Bu telefon Health Connect'i desteklemiyor (Android 14 gerekli).",
  background: "Arka planda okuma izni yok: veriler yalnız uygulama açıkken gelir.",
  history: "Geçmiş izni yok: eski veriler gelmez.",
  routes: "Rotalar için Health Connect'te Uygulama izinleri → Shadow → 'Egzersiz rotaları'na izin ver.",
  allow: "İzin ver",
  settings: "Health Connect ayarlarını aç",
  sync: "Şimdi eşitle",
  syncing: "Eşitleniyor…",
  typeMissing: "Bu telefonda yok",
} as const;

export const healthMissingText = (count: number): string => `${count} veri türü için izin yok.`;

const HEALTH_SYNC_ERROR: Record<HealthSyncError, string> = {
  network: "Çekirdeğe ulaşılamadı.",
  forbidden: "Çekirdek bu telefondan veri kabul etmiyor.",
  no_core: "Çekirdek sağlık verisi almıyor.",
  hc: "Health Connect okunamadı.",
  unknown: "Bilinmeyen bir hata oldu.",
};
export const healthSyncErrorText = (error: HealthSyncError): string => `Son deneme başarısız: ${HEALTH_SYNC_ERROR[error]}`;

export const HEALTH_NEVER = "Telefondan henüz veri gelmedi.";
export const HEALTH_BACKFILL = "Geçmiş aktarılıyor…";

/** "son: 28.12", with the year when it is not this one. */
export function healthLastText(last: string | undefined, now = new Date()): string {
  if (!last) return "veri yok";
  const [year, month, day] = last.split("-");
  return `son: ${day}.${month}${year === String(now.getFullYear()) ? "" : `.${year}`}`;
}

/** The delete button and its question; the type's name stands before `question`. */
export const HEALTH_DELETE = {
  button: "Geçmişi sil",
  question: " verileri silinsin mi? Notlardan da çıkar. Notların eski sürümlerinde (git) ve yedeklerde kalan kopyalar silinmez.",
  yes: "Sil",
  cancel: "Vazgeç",
  acting: "Siliniyor…",
} as const;

/** Why the last request of the section failed (`timeout` / `connection` are local codes). */
export function healthErrorText(code: string, message?: string | null): string {
  switch (code) {
    case "timeout":
      return "Çekirdek sağlık isteğine yanıt vermedi.";
    case "connection":
      return "Bağlantı koptu; sağlık isteği yanıtsız kaldı.";
    case "not_allowed":
      return "Bu cihaz sağlık ayarlarını değiştiremez.";
    case "unknown_item":
    case "bad_request":
      return "Çekirdek isteği reddetti. Listeyi yenile.";
    case "internal":
      return "Sağlık verileri okunamadı ya da kaydedilemedi.";
    default:
      return noticeText(code, message ?? undefined);
  }
}

// ------------------------------------------------ device names panel ("Cihaz adları", docs/14 Decision 8)

export const NAMES_TITLE = "Cihaz adları";

export const NAMES_INTRO =
  "Onay kartında “Evet, hep bu” dediğin cihaz adları. Shadow bu sözleri sormadan aynı cihaza bağlar. Yanlış ya da gereksiz olanları silebilirsin.";

/** Fixed texts of the panel (buttons, states, the delete question). */
export const NAMES_UI = {
  refresh: "Yenile",
  offline: "Bağlantı yok.",
  loading: "Yükleniyor…",
  deleting: "Siliniyor…",
  remove: "Sil",
  ask: "Silinsin mi?",
  yes: "Evet, sil",
  cancel: "Vazgeç",
  askGroup: "Silme onayı",
} as const;

/** Screen-reader label of a row's Sil button. */
export function nameDeleteLabel(rowText: string): string {
  return `Sil: ${rowText}`;
}

export const NAMES_EMPTY = "Henüz kayıtlı cihaz adı yok. Onay kartında “Evet, hep bu” dediğinde buraya eklenir.";

/** "bahçe pompasnı → Bahçe Pompası (Bahçe)"; no parentheses without an area. */
export function nameRowText(item: Pick<DeviceNameItem, "spoken" | "target">): string {
  const areas = item.target.areas.filter((a) => a.trim());
  return `${item.spoken} → ${item.target.name}${areas.length > 0 ? ` (${areas.join(", ")})` : ""}`;
}

/**
 * The status label of a row: "Pasif" for a passive entry, "Bulunamadı" for an
 * active one missing from the live context, nothing for an active one that is
 * seen; an unknown status is shown as-is.
 */
export function nameStatusText(item: Pick<DeviceNameItem, "status" | "missingSince">): string | null {
  if (item.status === "passive") return "Pasif";
  if (item.status === "active") return item.missingSince ? "Bulunamadı" : null;
  return item.status || null;
}

/** Shown under a row with a status label: what the status means. */
export function nameStatusHint(item: Pick<DeviceNameItem, "status" | "missingSince">): string | undefined {
  if (item.status === "passive") return "30 gündür bulunamadı; artık kullanılmıyor. Silebilir ya da onay kartında yeniden “Evet, hep bu” diyebilirsin.";
  if (item.status === "active" && item.missingSince) return "Cihaz şu an evde görünmüyor; dönene kadar bu ad kullanılmıyor.";
  return undefined;
}

/** Why the last request of the panel failed (`timeout` / `connection` are local codes). */
export function namesErrorText(code: string, message?: string | null): string {
  switch (code) {
    case "timeout":
      return "Çekirdek cihaz adları isteğine yanıt vermedi.";
    case "connection":
      return "Bağlantı koptu; cihaz adları alınamadı.";
    case "bad_request":
      return "Çekirdek isteği reddetti: cihaz adları kapalı olabilir. Listeyi yenile.";
    case "internal":
      return "Cihaz adları okunamadı ya da kaydedilemedi. Biraz sonra yeniden dene.";
    default:
      return noticeText(code, message ?? undefined);
  }
}

// ------------------------------------------------ rehearsal band (T11.5, docs/02 "Features" `rehearsal`)

export const REHEARSAL_BAND = "Prova kipi: bildirimler ve sesli acil uyarı kapalı";

// ------------------------------------------------ development Core band (T21.1, docs/02 "Features" `dev_core`)

export const DEV_CORE_BAND = "dev · Geliştirme Core'u: sesli acil uyarı kapalı";

// ------------------------------------------------ development Core link band (T21.4, docs/02 `dev_link`, docs/13 §7.7 M7)

export const DEV_LINK_DOWN_BAND = "[dev] Pi'ye ulaşılamıyor, yazmalar yerelde kaydediliyor";

// ------------------------------------------------ PC band (T13.4, docs/13 §2.2 "UI band / phone panel")

export const PC_BAND_TEXT: Record<"off" | "no_session" | "dev", string> = {
  off: "Bilgisayar kapalı",
  no_session: "Bilgisayar açık, oturum yok",
  dev: "Bilgisayar geliştirme kipinde",
};

/** "Bilgisayarı uyandır" (T65.2, the Core wakes the PC): the PC band (`off`) and the "⋮" menu; also the message's title. */
export const WAKE_PC_LABEL = "Bilgisayarı uyandır";

/** The game mode band and its button (T91); the label is also the message's title. */
export const GAME_MODE_BAND = "Oyun modu açık: sesli komut çalışmıyor";
export const GAME_MODE_OFF_LABEL = "Oyun modunu kapat";
export const GAME_MODE_OFF_PENDING = "Kapatılıyor…";

/** The message after the button: the Core's own text; without one, the app's text for the outcome. */
export function gameModeOffText(shown: { kind: string; message: string }): string {
  if (shown.message) return shown.message;
  switch (shown.kind) {
    case "done":
      return "Oyun modu kapatıldı.";
    case "offline":
      return "Çekirdeğe bağlı değil; istek gönderilmedi. Bağlantı gelince tekrar dene.";
    case "no_answer":
      return "Çekirdek zamanında yanıt vermedi; oyun modunun kapanıp kapanmadığı bilinmiyor.";
    case "connection_lost":
      return "Çekirdekle bağlantı kesildi; oyun modunun kapanıp kapanmadığı bilinmiyor.";
    default:
      return "Oyun modu kapatılamadı.";
  }
}

/** "45 saniye" / "3 dakika" (whole minutes, rounded up, from 60 s on), as the Core writes it. */
export function waitText(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} saniye`;
  return `${Math.ceil(seconds / 60)} dakika`;
}

/**
 * The wake message's text (T65.2, ui/kit message box). The Core's own text when it sent one
 * (it already names the wait); else the app's text for the outcome, with `retryAfterS` / `waitS`.
 */
export function pcWakeText(shown: {
  kind: string;
  message: string;
  retryAfterS?: number;
  waitS?: number;
}): string {
  if (shown.message) return shown.message;
  const retry = shown.retryAfterS;
  switch (shown.kind) {
    case "sending":
      return "Uyandırma isteği çekirdeğe gönderildi; yanıt bekleniyor…";
    case "offline":
      return "Çekirdeğe bağlı değil. Bilgisayarı uyandırma çekirdek üzerinden yapılır; önce çekirdeğe bağlanılmalı.";
    case "no_answer":
      return "Çekirdek uyandırma isteğine zamanında yanıt vermedi; sonuç bilinmiyor. Biraz sonra tekrar dene.";
    case "connection_lost":
      return "Çekirdekle bağlantı kesildi; uyandırma isteğinin sonucu bilinmiyor.";
    case "sent":
      return `Uyandırma isteği gönderildi. Bilgisayarın açılması birkaç dakika sürebilir${
        shown.waitS !== undefined ? ` (en fazla yaklaşık ${waitText(shown.waitS)})` : ""
      }.`;
    case "locked":
      return (
        "Uyandırma servisi çekirdeği yanlış anahtar denemeleri yüzünden geçici olarak kilitledi; istek gönderilmedi." +
        (retry !== undefined ? ` Yaklaşık ${waitText(retry)} sonra tekrar denenebilir.` : "")
      );
    case "rate_limited":
      return retry !== undefined
        ? `Az önce bir uyandırma isteği gönderildi; bilgisayar açılıyor olabilir. Yeni bir istek yaklaşık ${waitText(retry)} sonra gönderilebilir.`
        : "Az önce bir uyandırma isteği gönderildi; bilgisayar açılıyor olabilir, biraz bekle.";
    case "unreachable":
      return "Uyandırma servisine ulaşılamadı; bilgisayar uyandırılamadı.";
    case "not_configured":
      return "Bu çekirdekte bilgisayarı uyandırma ayarlı değil.";
    case "rejected":
      return "Uyandırma servisi çekirdeğin anahtarını kabul etmedi; çekirdeğin uyandırma ayarı kontrol edilmeli.";
    case "read_only":
      return "Çekirdek salt okunur kipte; uyandırma isteği gönderilmedi.";
    default:
      return "Uyandırma isteği gönderilemedi.";
  }
}

// ------------------------------------------------ the chat after a lost connection or a reload (T88)

/** T88.5: a message whose answer was cut off by a lost connection and is not in the Core's records. */
export const UNFINISHED_TEXT = "Yarım kaldı";
/** T88.6: empties the chat and starts a new conversation; the history keeps the old one. */
export const NEW_CONVERSATION_LABEL = "Yeni sohbet";

/** T88.1: under restored messages the model does not have any more. */
export const FORGOTTEN_TEXT = "Shadow buradan öncesini hatırlamıyor.";

// ------------------------------------------------ the shell's Core screens (T64.6)

/*
 * Moved word for word from the Android error panel (android res/values/strings.xml).
 * Only in the Android app: the shell checks the Core and sends the result
 * (`AppInfo.coreCheck`); a browser never shows these.
 */
export const CORE_SCREEN_BRAND = "SHADOW";
export const CORE_RETRY_LABEL = "Tekrar dene";
/** T83.1: on the button while the shell checks again. */
export const CORE_RETRYING_LABEL = "Bağlanıyor…";
export const CORE_RETRY_NO_ANSWER_TEXT = "Denemeden yanıt gelmedi. Yeniden deneyebilirsin.";
/** T83.1: under a screen that came back after "Tekrar dene"; the time tells two tries apart. */
export function coreRetryFailedText(state: "unreachable" | "cleartext" | "localNetwork", at: Date): string {
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  return state === "localNetwork"
    ? `Yeniden soruldu, izin hâlâ verilmedi (${time}).`
    : `Yeniden denendi, yine bağlanılamadı (${time}).`;
}
export const CORE_CHANGE_ADDRESS_LABEL = "Adresi değiştir";
export const CORE_OPEN_SETTINGS_LABEL = "Ayarları aç";
export const CORE_UNREACHABLE_TITLE = "Çekirdeğe ulaşılamıyor";
export const CORE_CLEARTEXT_TITLE = "Şifresiz bağlantıya izin yok";
export const LOCAL_NETWORK_TITLE = "Yerel ağ izni gerekli";
export const LOCAL_NETWORK_TEXT =
  "Evdeyken çekirdeğe ev ağındaki adresi üzerinden bağlanılıyor; Android bunun için \"Yerel ağ\" izni istiyor. İzin verilmeden çekirdeğe bağlanılamaz. Tekrar dene ile izni yeniden iste ya da Ayarları aç → İzinler bölümünden \"Yerel ağ\" iznini aç.";

export function coreUnreachableText(address: string): string {
  return `${address} adresine bağlanılamadı. Evdeysen Bağlantı ayarlarında çekirdeğin ev adresinin girili olduğundan, dışarıdaysan telefonda Tailscale'in bağlı olduğundan; her zaman açık kutunun ve Shadow çekirdeğinin çalıştığından emin ol.`;
}

export function coreCleartextText(host: string): string {
  return `${host} adresine şifresiz (ws://) bağlanılamaz: şifresiz bağlantı yalnız ev ağındaki bir IPv4 adresine (10.x.x.x, 172.16–31.x.x, 192.168.x.x) izinli. Adresi değiştir ya da wss:// kullan.`;
}

// ------------------------------------------------ version band (T12.3, docs/13 §6.1 M3 `version_base`)

/** `X.Y` of `X.Y` / `X.Y.Z`; anything else is shown as "?" (only the bases differ, patches are never compared). */
function shownBase(version: string | null): string {
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(version?.trim() ?? "");
  return m ? `${Number(m[1])}.${Number(m[2])}` : "?";
}

export function versionBaseBandText(uiVersion: string, coreVersion: string | null): string {
  return `Sürüm uyuşmuyor: arayüz ${shownBase(uiVersion)}, çekirdek ${shownBase(coreVersion)} — güncelleyin`;
}

// ------------------------------------------------ update screen (T64.6; word for word from the Android app's former UpdateActivity strings)

export const UPDATE_TITLE = "Shadow güncellemesi";
export const UPDATE_CHECKING = "Güncelleme denetleniyor…";
export const UPDATE_NEED_INSTALL_ACCESS =
  'Güncellemeyi kurmak için Shadow\'a bir kez "Bilinmeyen uygulamaları yükle" izni vermen gerekiyor. Ayarları aç, izni ver ve geri dön.';
export const UPDATE_NEED_INSTALL_ACCESS_MANUAL =
  'Ayarlar ekranı açılamadı. Ayarlar → Uygulamalar → Shadow → "Bilinmeyen uygulamaları yükle" iznini verip tekrar dene.';
export const UPDATE_INSTALLING = "Doğrulandı, kurulum hazırlanıyor…";
export const UPDATE_WAITING_CONFIRM = "Android'in kurulum onayını bekliyor…";
export const UPDATE_DONE = "Güncelleme kuruldu.";
export const UPDATE_ABORTED = "Kurulum iptal edildi.";
export const UPDATE_BUSY = "Bir güncelleme işlemi zaten sürüyor.";
export const UPDATE_BUTTON_INSTALL = "Güncelle";
export const UPDATE_BUTTON_CANCEL = "Vazgeç";
export const UPDATE_BUTTON_CLOSE = "Kapat";
export const UPDATE_BUTTON_RETRY = "Tekrar dene";
export const UPDATE_BUTTON_SETTINGS = "Ayarları aç";

/** The failure messages by the shell's error kind; `install` carries the installer's code (`updateFailedInstallText`). */
export const UPDATE_FAILED: Record<Exclude<ShellUpdateError, "install">, string> = {
  network: "GitHub'a ulaşılamadı. İnternet bağlantını kontrol edip tekrar dene.",
  noRelease: "Henüz yayımlanmış bir sürüm yok.",
  badRelease: "Son sürüm beklenen biçimde değil (update.json ya da APK eksik veya hatalı); kurulmadı.",
  blocked: "İzin verilmeyen bir adrese yönlendirildi; güncelleme durduruldu.",
  tooLarge: "Güncelleme dosyası izin verilen boyutu aşıyor; kurulmadı.",
  hash: "İndirilen dosyanın SHA-256 özeti update.json ile uyuşmuyor; kurulmadı.",
  package: "İndirilen APK bu uygulamaya ya da duyurulan sürüme ait değil; kurulmadı.",
  notNewer: "İndirilen sürüm yüklü sürümden yeni değil; kurulmadı.",
  signer:
    "İmza uyuşmuyor: güncelleme yüklü uygulamayla aynı anahtarla imzalanmamış (telefonda debug derlemesi olabilir). Hiçbir şey değişmedi; çözüm için android/README.md.",
  conflict: "Android güncellemeyi reddetti (imza ya da sürüm uyuşmuyor). Uygulama ve verileri olduğu gibi duruyor.",
  storage: "Kurulum için yeterli depolama alanı yok.",
  generic: "Güncelleme kurulamadı. Tekrar dene.",
};

export function updateUpToDateText(installed: string): string {
  return `Shadow güncel (${installed}).`;
}

export function updateAvailableText(version: string, installed: string): string {
  return `${version} sürümü mevcut (yüklü: ${installed}). Güncellensin mi? Ayarlar ve izinler korunur.`;
}

export function updateDownloadingText(percent: number): string {
  return `İndiriliyor… %${percent}`;
}

export function updateFailedInstallText(status: number): string {
  return `Kurulum tamamlanamadı (durum ${status}).`;
}

/** The tray's mini window (T41.2, ui/src/mini). */
export const MINI_JOINED_TEXT = "Bağlandı. Konuşmak için kısayol tuşuna yeniden bas.";
export const MINI_ENLARGE_LABEL = "Büyüt";
export const MINI_CONNECTION_LABEL = "Bağlantı ayarları";
export const MINI_FALSE_WAKE_LABEL = "Yanlış uyandı";

/** Notices that name a button or a browser setting the mini window does not have. */
const MINI_NOTICE_TEXT: Record<string, string> = {
  too_short: "Kayıt çok kısaydı. Kısayol tuşuna bas, konuş, göndermek için yeniden bas.",
  mic_permission_denied: "Mikrofon açılamadı. Windows Ayarları › Gizlilik ve güvenlik › Mikrofon bölümünde masaüstü uygulamalarına izin ver.",
  mic_not_supported: "Mikrofon bulunamadı.",
  stt_unavailable: "Sesli komut kullanılamıyor: ses tanıma servisine ulaşılamıyor.",
};

export function miniNoticeText(notice: Notice, now = Date.now()): string {
  return MINI_NOTICE_TEXT[notice.code] ?? noticeMessage(notice, now);
}

/** A press that started nothing because the Core was not reached. */
export function miniOfflineText(status: ConnectionStatus): string {
  return status === "incompatible" ? noticeText("incompatible") : "Çekirdeğe bağlanılamadı. Biraz sonra yeniden dene.";
}

/** A press that started nothing because speech-to-text is not ready. */
export function sttMiniText(status: SttStatus): string {
  return status === "loading" ? "Ses tanıma hazırlanıyor. Biraz sonra yeniden dene." : MINI_NOTICE_TEXT.stt_unavailable;
}

// ------------------------------------------------ "Hey Shadow" (T42, docs/20)

export const WAKE_UI = {
  title: "Hey Shadow",
  intro: "“Hey Shadow” deyip ne istediğini tek nefeste söyle: “Hey Shadow, ışığı kapat.”",
  enable: "Hey Shadow ile uyandır",
  enableHint: "Yalnız uygulama ekrandayken dinler; ayarlar açıkken dinlemez. Dinlerken Android mikrofon işaretini gösterir.",
  whileSpeaking: "Konuşurken de dinle",
  whileSpeakingHint: "Shadow konuşurken “Hey Shadow” dersen susar ve seni dinler; bir şey demezsen kaldığı cümleden devam eder. Tüm cihazlarda ortak.",
  pcHint: "Bilgisayarda tepsideki Shadow dinler; açıp kapatmak tepsi menüsünde. Kayıtlar ve hassasiyet tüm cihazlarda ortak.",
  noModel: [
    "“Hey Shadow” modeli kurulu değil, bu yüzden hiçbir cihaz dinlemiyor. Shadow'un geri kalanı bundan etkilenmez.",
    "Kendi modelini kullanmak için hey_shadow.onnx, hey_shadow.json ve negatives.i8 dosyalarını çekirdeğin veri klasöründeki wakeword/model klasörüne koy ve çekirdeği yeniden başlat (docs/20).",
  ],
  blocked: "Mikrofon izni yok. Bir kez düğmeyle konuş ya da aşağıda bir örnek kaydet; izin sorulur.",
  unusable: "Çekirdekteki “Hey Shadow” modeli bu cihazda çalışmıyor, bu yüzden dinlenmiyor. Modeli değiştirip çekirdeği yeniden başlat.",
  failed: "Dinleme başlatılamadı. Kendiliğinden yeniden denenir.",
  offline: "Kayıtlar için çekirdeğe bağlı olmak gerekir.",
  examples: "Ses örnekleri",
  examplesHint: "Kendi sesinle örnekler tanımayı iyileştirir. “Hey Shadow değil” örnekleri (sohbet, televizyon) yanlış uyanmayı azaltır. Kayıtlar yalnız senin çekirdeğinde durur.",
  kindGroup: "Örneğin türü",
  record: "Kaydet",
  recordStop: "Bitir",
  upload: "Ses dosyası yükle",
  play: "Dinle",
  stop: "Durdur",
  remove: "Sil",
  yes: "Evet, sil",
  cancel: "Vazgeç",
  clear: "Tüm kayıtları sil",
  clearAsk: "Tüm kayıtlar ve kişisel eğitim silinsin mi?",
  train: "Yeniden eğit",
  trainHint: "Eğitim için en az 3 “Hey Shadow” örneği gerekir.",
  forget: "Kişisel eğitimi kaldır",
  sensitivity: "Hassasiyet",
  sensitivityHint: "Yüksek: daha kolay uyanır, daha sık yanlış uyanabilir.",
  try: "Dene",
  tryStop: "Denemeyi bitir",
  tryHint: "“Hey Shadow” de; çubuk çizgiyi geçince duyulmuş sayılır.",
  listening: "“Hey Shadow” dinleniyor",
  notListening: "“Hey Shadow” dinlenemiyor",
} as const;

export const WAKE_KIND = { phrase: "Hey Shadow", other: "Hey Shadow değil" } as const;

export const wakeListTitle = (phrases: number, others: number): string => `Kayıtlar: ${phrases} “Hey Shadow”, ${others} değil`;

const seconds = (s: number): string => (s < 90 ? `${s.toFixed(s < 10 ? 1 : 0).replace(".", ",")} sn` : `${Math.round(s / 60)} dk`);

export const wakeRowText = (r: { kind: "phrase" | "other"; durationMs: number; addedAt: number }): string =>
  `${WAKE_KIND[r.kind]} · ${seconds(r.durationMs / 1000)} · ${new Date(r.addedAt).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`;

/** The state of the personal head: `other` = it was trained for another model. */
export function wakeHeadText(model: { version: string }, head: { version: string; trainedAt: string; recordings: number } | null, fitting: boolean): string {
  if (!head) return `Kişisel eğitim yok; hazır model kullanılıyor (sürüm ${model.version}).`;
  if (!fitting) return `Model yenilendi (sürüm ${model.version}); kişisel eğitim eskisi içindi ve şu an kullanılmıyor. Yeniden eğitmen gerekir.`;
  if (head.recordings === 0) return `Kişisel eğitim yok, yalnız hassasiyet ayarlı (model sürümü ${model.version}).`;
  return `Kişisel eğitim: ${new Date(head.trainedAt).toLocaleDateString("tr-TR")}, ${head.recordings} kayıtla (model sürümü ${model.version}).`;
}

const WAKE_ERROR: Record<string, string> = {
  not_connected: "Çekirdeğe bağlı değil.",
  timeout: "Çekirdek cevap vermedi.",
  no_permission: "Mikrofon izni verilmedi.",
  no_microphone: "Mikrofon kapandı (çıkarıldı ya da başka uygulama aldı). Tekrar dene.",
  full: "Yer kalmadı: bazı kayıtları sil.",
  bad_request: "Çekirdek kaydı kabul etmedi (en az 0,3 saniye olmalı).",
  unknown_item: "Bu kayıt artık yok.",
};

const names = (files: readonly string[]): string => (files.length > 3 ? `${files.slice(0, 3).join(", ")} ve ${files.length - 3} dosya daha` : files.join(", "));

/** Lines for what happened last in the section. */
export function wakeMessageLines(m: StudioMessage): string[] {
  if (m.type === "error") return m.code === "closed" ? [] : [WAKE_ERROR[m.code] ?? "Yapılamadı. Tekrar dener misin?"];
  if (m.type === "uploaded") {
    return [
      `${m.added} dosya eklendi.`,
      ...(m.asOther.length > 0 ? [`Uzun olduğu için “Hey Shadow değil” sayıldı: ${names(m.asOther)}`] : []),
      ...(m.unreadable.length > 0 ? [`Okunamadı: ${names(m.unreadable)}`] : []),
    ];
  }
  const { before, after } = m;
  return [
    `Tanınan örnek: önce ${before.heard}/${before.phrases}, şimdi ${after.heard}/${after.phrases}.`,
    ...(after.otherSeconds > 0
      ? [`“Hey Shadow değil” kayıtlarında (${seconds(after.otherSeconds)}) yanlış uyanma: önce ${before.falseAlarms}, şimdi ${after.falseAlarms}.`]
      : []),
  ];
}

export function wakeWorkText(w: { type: string; done?: number; total?: number }): string {
  switch (w.type) {
    case "record":
      return "Kaydediliyor…";
    case "upload":
      return `Yükleniyor: ${Math.min((w.done ?? 0) + 1, w.total ?? 0)}/${w.total}`;
    case "train":
      return w.done === w.total ? "Eğitiliyor…" : `Kayıtlar inceleniyor: ${(w.done ?? 0) + 1}/${w.total}`;
    default:
      return "Bekle…";
  }
}
