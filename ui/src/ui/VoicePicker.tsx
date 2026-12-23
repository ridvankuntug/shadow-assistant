import type { VoiceCatalog, VoicePreview } from "../assistant/state.ts";
import type { SpeechTuning } from "../protocol/types.ts";
import { SPEECH_QUALITY_HINT, SPEECH_QUALITY_LABEL, SPEECH_SPEED_LABEL } from "./strings.ts";
import {
  DEFAULT_VOICE_VALUE,
  SPEED_RANGE,
  STEPS_RANGE,
  catalogNote,
  defaultOptionLabel,
  pickerValue,
  previewNote,
  speedText,
  stepsText,
  takesSteps,
  tuningValue,
  voiceOptionLabel,
} from "./voicePicker.ts";

type Props = {
  catalog: VoiceCatalog;
  /** Voice stored on this device; null = the Core's default. */
  chosen: string | null;
  connected: boolean;
  /** A sample may be played now (no turn in flight). */
  canPreview: boolean;
  preview: VoicePreview | null;
  awaitingSpeech: string | null;
  playing: string | null;
  onChange: (voice: string | null) => void;
  onPreview: (voice: string | null) => void;
  onRetry: () => void;
  /** Speed and quality stored on this device; absent = no sliders (a Core without `speech_tuning`). */
  tuning?: SpeechTuning;
  onTuning: (tuning: SpeechTuning) => void;
};

/**
 * "Ses" setting (core TTS mode only): which tts-svc voice speaks the replies
 * on this device, with a "Dene" sample, and how: speed, and quality for the
 * voices that take it. The sample uses the current values.
 */
export function VoicePicker({ catalog, chosen, connected, canPreview, preview, awaitingSpeech, playing, onChange, onPreview, onRetry, tuning, onTuning }: Props) {
  const ready = connected && catalog.status === "ready";
  const value = pickerValue(catalog, chosen);
  const note = catalogNote(catalog, chosen, connected);
  const sample = previewNote(preview, awaitingSpeech, playing);
  const sampleBusy = preview !== null && !preview.failed && (awaitingSpeech === preview.id || playing === preview.id);

  return (
    <div className="field">
      <label htmlFor="voice-select" className="field-label">
        Ses
      </label>
      <div className="voice-row">
        <select
          id="voice-select"
          className="select"
          value={value}
          disabled={!ready}
          onChange={(e) => onChange(e.target.value === DEFAULT_VOICE_VALUE ? null : e.target.value)}
        >
          <option value={DEFAULT_VOICE_VALUE}>{defaultOptionLabel(catalog)}</option>
          {ready &&
            catalog.voices.map((v) => (
              <option key={v.id} value={v.id}>
                {voiceOptionLabel(v)}
              </option>
            ))}
        </select>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={!ready || !canPreview || sampleBusy}
          onClick={() => onPreview(value === DEFAULT_VOICE_VALUE ? null : value)}
        >
          Dene
        </button>
      </div>
      {note && (
        <p className="hint">
          {note}
          {connected && catalog.status === "unavailable" && (
            <>
              {" "}
              <button type="button" className="link-btn" onClick={onRetry}>
                Yeniden dene
              </button>
            </>
          )}
        </p>
      )}
      {sample && (
        <p className="hint" role="status">
          {sample}
        </p>
      )}
      {tuning && (
        <label className="slider">
          <span className="field-label">{SPEECH_SPEED_LABEL}</span>
          <output>{speedText(tuning)}</output>
          <input
            type="range"
            min={SPEED_RANGE.min}
            max={SPEED_RANGE.max}
            step={SPEED_RANGE.step}
            value={tuning.speed ?? SPEED_RANGE.normal}
            aria-valuetext={speedText(tuning)}
            onChange={(e) => onTuning({ ...tuning, speed: tuningValue(e.target.value, SPEED_RANGE) })}
          />
        </label>
      )}
      {tuning && takesSteps(catalog, chosen) && (
        <>
          <label className="slider">
            <span className="field-label">{SPEECH_QUALITY_LABEL}</span>
            <output>{stepsText(tuning)}</output>
            <input
              type="range"
              min={STEPS_RANGE.min}
              max={STEPS_RANGE.max}
              step={STEPS_RANGE.step}
              value={tuning.steps ?? STEPS_RANGE.normal}
              aria-valuetext={stepsText(tuning)}
              onChange={(e) => onTuning({ ...tuning, steps: tuningValue(e.target.value, STEPS_RANGE) })}
            />
          </label>
          <p className="hint">{SPEECH_QUALITY_HINT}</p>
        </>
      )}
    </div>
  );
}
