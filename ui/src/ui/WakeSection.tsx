import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AssistantController } from "../assistant/controller.ts";
import type { PlatformAdapter } from "../platform/types.ts";
import type { WakewordHead, WakewordKind, WakewordModel } from "../protocol/types.ts";
import { fits } from "../wake/head.ts";
import type { ListenerStatus } from "../wake/listener.ts";
import { FEWEST_PHRASES, WakeStudio } from "../wake/studio.ts";
import { WAKE_KIND, WAKE_UI, wakeHeadText, wakeListTitle, wakeMessageLines, wakeRowText, wakeWorkText } from "./strings.ts";

type Props = {
  adapter: PlatformAdapter;
  controller: AssistantController;
  /** The personal head the Core keeps. */
  head: WakewordHead | null;
  /** The model installed on the Core; null: none. `undefined`: not known (yet). */
  model: WakewordModel | null | undefined;
  /** "Konuşurken de dinle", kept on the Core for all devices; `undefined`: a Core that does not know it. */
  whileSpeaking: boolean | undefined;
  connected: boolean;
  /** The switch of this device; absent where the page does not listen (a PC: the tray does). */
  here?: { on: boolean; status: ListenerStatus; onChange(on: boolean): void };
};

const KINDS: readonly WakewordKind[] = ["phrase", "other"];
const LEAST = 0.02;
const MOST = 0.9;

/**
 * "Hey Shadow" in the settings (T42, docs/20): the switch of this device, the examples the Core keeps, training the
 * personal head with them in the page, the sensitivity and a live trial. The logic is in wake/studio.ts; the models
 * are loaded with the first training or trial. Without a model on the Core it says so and offers nothing that needs one. The caller renders it only with the Core feature `wakeword`.
 */
export function WakeSection({ adapter, controller, head, model, whileSpeaking, connected, here }: Props) {
  const headRef = useRef(head);
  const modelRef = useRef(model);
  useEffect(() => {
    headRef.current = head;
    modelRef.current = model;
  }, [head, model]);
  const [studio] = useState(
    () =>
      new WakeStudio({
        api: controller.wakeword,
        head: () => headRef.current,
        model: () => modelRef.current ?? null,
        load: async () => (await import("../wake/tools.ts")).studioTools(controller.wakeword),
        // The app's page may only use the microphone once the app has its permission; starting the app's own recorder asks for it.
        ...(adapter.kind === "android"
          ? {
              askPermission: async () => {
                await adapter.mic.start();
                adapter.mic.cancel();
                // The answer comes while the dialog still covers the page, which gets no microphone until it is in front.
                await inFront(adapter);
              },
            }
          : {}),
        visible: () => adapter.isVisible(),
        play: (clip) => adapter.playback.play(clip),
        stopPlaying: () => adapter.playback.stop(),
      }),
  );
  const { recordings, work, message } = useSyncExternalStore(studio.subscribe, studio.getState);
  useEffect(() => {
    // The microphone of a trial or a recording is of no use any more.
    if (model === null) studio.hide();
  }, [studio, model]);
  useEffect(() => {
    if (!connected) return;
    void studio.open();
    return () => studio.close();
  }, [studio, connected]);

  // At once, not with the next drawing: a page in the background may draw no more.
  useEffect(() => adapter.onVisibilityChange((visible) => void (visible || studio.hide())), [adapter, studio]);

  const [kind, setKind] = useState<WakewordKind>("phrase");
  /** What "Silinsin mi?" is asked about: a recording, or all of them. */
  const [asking, setAsking] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const idle = connected && work === null;
  const canRecord = adapter.mic.available !== false;
  const phrases = recordings?.filter((r) => r.kind === "phrase").length ?? 0;
  const threshold = model && fits(model, head) ? head.threshold : (model?.threshold ?? 0.5);

  return (
    <section className="field" aria-label={WAKE_UI.title}>
      <span className="field-label">{WAKE_UI.title}</span>
      <p className="hint">{WAKE_UI.intro}</p>
      {model === null && WAKE_UI.noModel.map((line) => <p key={line} className="hint">{line}</p>)}
      {model !== null && here && (
        <>
          <label className="switch">
            <input type="checkbox" role="switch" checked={here.on} onChange={(e) => here.onChange(e.target.checked)} />
            <span>{WAKE_UI.enable}</span>
          </label>
          <p className="hint">{WAKE_UI.enableHint}</p>
          {here.on && (here.status === "blocked" || here.status === "unusable" || here.status === "failed") && <p className="hint memory-error">{WAKE_UI[here.status]}</p>}
        </>
      )}
      {model !== null && !here && <p className="hint">{WAKE_UI.pcHint}</p>}
      {model && whileSpeaking !== undefined && (
        <>
          <label className="switch">
            <input type="checkbox" role="switch" checked={whileSpeaking} disabled={!idle} onChange={(e) => void studio.setWhileSpeaking(e.target.checked)} />
            <span>{WAKE_UI.whileSpeaking}</span>
          </label>
          <p className="hint">{WAKE_UI.whileSpeakingHint}</p>
        </>
      )}
      {!connected && <p className="hint">{WAKE_UI.offline}</p>}

      {model && <p className="hint">{wakeHeadText(model, head, fits(model, head))}</p>}
      {model && <Sensitivity key={threshold} value={1 - threshold} disabled={!idle} onChange={(s) => void studio.setThreshold(Number((1 - s).toFixed(2)))} />}
      {model && (
        <>
          {canRecord && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={work?.type !== "try" && !idle}
              onClick={() => (work?.type === "try" ? studio.stopTrial() : void studio.startTrial())}
            >
              {work?.type === "try" ? WAKE_UI.tryStop : WAKE_UI.try}
            </button>
          )}
          {work?.type === "try" && (
            <>
              <p className="hint">{WAKE_UI.tryHint}</p>
              <div className="wake-meter" role="meter" aria-label="Benzerlik" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(work.score * 100)}>
                <span style={{ width: `${work.score * 100}%` }} />
                <i style={{ left: `${threshold * 100}%` }} />
              </div>
              <p role="status">{work.heard > 0 ? `Duyuldu (${work.heard})` : "Bekleniyor…"}</p>
            </>
          )}

          <span className="field-label">{WAKE_UI.examples}</span>
          <p className="hint">{WAKE_UI.examplesHint}</p>
          <div className="segmented wake-kinds" role="radiogroup" aria-label={WAKE_UI.kindGroup}>
            {KINDS.map((k) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} className={`segment${kind === k ? " segment-on" : ""}`} onClick={() => setKind(k)}>
                {WAKE_KIND[k]}
              </button>
            ))}
          </div>
          {canRecord &&
            (work?.type === "record" ? (
              <button type="button" className="btn btn-ghost" onClick={() => studio.finishRecording()}>
                {WAKE_UI.recordStop}
              </button>
            ) : (
              <button type="button" className="btn btn-ghost" disabled={!idle} onClick={() => void studio.record(kind)}>
                {WAKE_UI.record}
              </button>
            ))}
          <button type="button" className="btn btn-ghost" disabled={!idle} onClick={() => file.current?.click()}>
            {WAKE_UI.upload}
          </button>
          <input
            ref={file}
            type="file"
            hidden
            multiple
            accept="audio/*,.m4a"
            aria-label={WAKE_UI.upload}
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = ""; // the same files can be chosen again
              if (files.length > 0) void studio.upload(files, kind);
            }}
          />

          <button type="button" className="btn btn-ghost" disabled={!idle || phrases < FEWEST_PHRASES} onClick={() => void studio.train()}>
            {WAKE_UI.train}
          </button>
          {recordings && phrases < FEWEST_PHRASES && <p className="hint">{WAKE_UI.trainHint}</p>}
        </>
      )}
      {work && work.type !== "try" && work.type !== "play" && (
        <p className="hint" role="status">
          {wakeWorkText(work)}
        </p>
      )}
      {message && (
        <div role={message.type === "error" ? "alert" : "status"}>
          {wakeMessageLines(message).map((line) => (
            <p key={line} className={message.type === "error" ? "hint memory-error" : "hint"}>
              {line}
            </p>
          ))}
        </div>
      )}
      {head && (
        <button type="button" className="btn btn-ghost" disabled={!idle} onClick={() => void studio.forgetHead()}>
          {WAKE_UI.forget}
        </button>
      )}

      {recordings && recordings.length > 0 && (
        <details className="wake-list">
          <summary>{wakeListTitle(phrases, recordings.length - phrases)}</summary>
          <ul className="memory-list">
            {recordings.map((r) => {
              const text = wakeRowText(r);
              const playing = work?.type === "play" && work.recordingId === r.recordingId;
              return (
                <li key={r.recordingId} className="memory-entry">
                  <p>{text}</p>
                  <div className="memory-actions">
                    {asking === r.recordingId ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={!idle}
                          onClick={() => {
                            setAsking(null);
                            void studio.remove(r.recordingId);
                          }}
                        >
                          {WAKE_UI.yes}
                        </button>
                        <button type="button" className="btn btn-ghost" onClick={() => setAsking(null)}>
                          {WAKE_UI.cancel}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={!playing && !idle}
                          aria-label={`${playing ? WAKE_UI.stop : WAKE_UI.play}: ${text}`}
                          onClick={() => (playing ? studio.stopPlaying() : void studio.play(r.recordingId))}
                        >
                          {playing ? WAKE_UI.stop : WAKE_UI.play}
                        </button>
                        <button type="button" className="btn btn-ghost" disabled={!idle} aria-label={`${WAKE_UI.remove}: ${text}`} onClick={() => setAsking(r.recordingId)}>
                          {WAKE_UI.remove}
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {asking === "all" ? (
            <div className="memory-actions" role="group" aria-label={WAKE_UI.clear}>
              <span className="hint">{WAKE_UI.clearAsk}</span>
              <button
                type="button"
                className="btn btn-danger"
                disabled={!idle}
                onClick={() => {
                  setAsking(null);
                  void studio.clear();
                }}
              >
                {WAKE_UI.yes}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setAsking(null)}>
                {WAKE_UI.cancel}
              </button>
            </div>
          ) : (
            <button type="button" className="btn btn-ghost" disabled={!idle} onClick={() => setAsking("all")}>
              {WAKE_UI.clear}
            </button>
          )}
        </details>
      )}
    </section>
  );
}

const IN_FRONT_MS = 3_000;

function inFront(adapter: PlatformAdapter): Promise<void> {
  if (adapter.isVisible()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      off();
      resolve();
    };
    const timer = setTimeout(done, IN_FRONT_MS);
    const off = adapter.onVisibilityChange((visible) => void (visible && done()));
  });
}

/** Sent when the slider is let go, not for every step on the way. */
function Sensitivity({ value, disabled, onChange }: { value: number; disabled: boolean; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState(value);
  const send = () => {
    if (Math.abs(draft - value) > 0.001) onChange(draft);
  };
  return (
    <label className="slider">
      <span className="field-label">{WAKE_UI.sensitivity}</span>
      <output>%{Math.round(draft * 100)}</output>
      <input
        type="range"
        min={LEAST}
        max={MOST}
        step={0.01}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(Number(e.target.value))}
        onPointerUp={send}
        onKeyUp={send}
        onBlur={send}
        aria-description={WAKE_UI.sensitivityHint}
      />
    </label>
  );
}
