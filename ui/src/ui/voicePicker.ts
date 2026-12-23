/**
 * Voice picker logic (pure, tested): what the "Ses" select shows for the
 * Core's voice list and the voice stored on this device.
 */
import type { VoiceCatalog, VoicePreview } from "../assistant/state.ts";
import type { SpeechTuning, Voice } from "../protocol/types.ts";

/** Select value for "no choice": `speak` goes without `voice` (Core default). */
export const DEFAULT_VOICE_VALUE = "";

/**
 * The selected option. A stored voice the Core no longer lists shows as the
 * default — which is also what the Core uses for an unknown voice.
 */
export function pickerValue(catalog: VoiceCatalog, chosen: string | null): string {
  if (!chosen) return DEFAULT_VOICE_VALUE;
  if (catalog.status === "ready" && !catalog.voices.some((v) => v.id === chosen)) return DEFAULT_VOICE_VALUE;
  return chosen;
}

const QUALITY_TEXT: Record<string, string> = {
  x_low: "çok düşük kalite",
  low: "düşük kalite",
  medium: "orta kalite",
  high: "yüksek kalite",
};

/** Option text: the label, plus the quality when the Core sent one. */
export function voiceOptionLabel(v: Voice): string {
  if (!v.quality) return v.label;
  return `${v.label} (${QUALITY_TEXT[v.quality] ?? v.quality})`;
}

/** Text of the "no choice" option, naming the Core's default when known. */
export function defaultOptionLabel(catalog: VoiceCatalog): string {
  const id = catalog.defaultVoice;
  if (!id) return "Varsayılan";
  const v = catalog.voices.find((x) => x.id === id);
  return `Varsayılan (${v ? v.label : id})`;
}

/** "Konuşma hızı" and "Kalite" sliders; the Core and tts-svc clamp to the same limits. `normal` is stored and sent as absent. */
export const SPEED_RANGE = { min: 0.7, max: 1.5, step: 0.1, normal: 1 } as const;
export const STEPS_RANGE = { min: 5, max: 12, step: 1, normal: 8 } as const;
type TuningRange = typeof SPEED_RANGE | typeof STEPS_RANGE;

/** The setting for a slider or stored value: clamped, and absent for the normal value or anything that is not a number. */
export function tuningValue(raw: string | null, range: TuningRange): number | undefined {
  const n = raw === null || raw.trim() === "" ? NaN : Number(raw);
  if (Number.isNaN(n)) return undefined;
  const v = Math.min(range.max, Math.max(range.min, n));
  return v === range.normal ? undefined : v;
}

/** The voice that speaks now takes the quality setting (a Supertonic voice, chosen or the Core's default). */
export function takesSteps(catalog: VoiceCatalog, chosen: string | null): boolean {
  const id = pickerValue(catalog, chosen) || catalog.defaultVoice;
  return catalog.voices.some((v) => v.id === id && v.engine === "supertonic");
}

/** Slider value as text: "Normal", "1,2×". */
export function speedText(tuning: SpeechTuning): string {
  return tuning.speed === undefined ? "Normal" : `${tuning.speed.toLocaleString("tr-TR", { maximumFractionDigits: 2 })}×`;
}

export function stepsText(tuning: SpeechTuning): string {
  return tuning.steps === undefined ? `${STEPS_RANGE.normal} (normal)` : String(tuning.steps);
}

/** Short line under the select for the list state (null = nothing to say). */
export function catalogNote(catalog: VoiceCatalog, chosen: string | null, connected: boolean): string | null {
  if (!connected) return "Ses listesi için çekirdeğe bağlı olmalısın.";
  switch (catalog.status) {
    case "idle":
    case "loading":
      return "Sesler yükleniyor…";
    case "unavailable":
      return chosen
        ? "Ses listesi şu an alınamıyor; kayıtlı seçimin korunuyor."
        : "Ses listesi şu an alınamıyor; varsayılan ses kullanılıyor.";
    case "ready":
      return catalog.voices.length === 0 ? "Çekirdek hiç ses bildirmedi; varsayılan ses kullanılıyor." : null;
  }
}

/** State of the "Dene" sample for the line next to the button. */
export function previewNote(preview: VoicePreview | null, awaitingSpeech: string | null, playing: string | null): string | null {
  if (!preview) return null;
  if (preview.failed) return "Örnek seslendirilemedi.";
  if (awaitingSpeech === preview.id) return "Örnek hazırlanıyor…";
  if (playing === preview.id) return "Örnek çalıyor…";
  return null;
}
