import { useEffect, useRef, type ReactNode } from "react";
import type { HistoryItem } from "../protocol/types.ts";
import { QUALITIES, type Quality } from "../scene/quality.ts";
import { returnFocus } from "./focusReturn.ts";
import { ADDRESSES_HINT, QUALITY_LABEL, devOpenText, formatTime } from "./strings.ts";

/** Slide-in side panel (modal on phones, docked look on wide screens). */
export function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // The control that opened the drawer, taken before the close button gets the
  // focus (declared first, so it runs first) and only once: a re-run (React's
  // StrictMode mounts twice in development) would take the close button. On
  // close the focus goes back to it (T51). Every opener is a button; anything
  // else (Safari does not focus a clicked button, so it can be e.g. the text
  // box focused before) is not taken: refocusing it would pop up the keyboard.
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (openerRef.current === null && document.activeElement instanceof HTMLButtonElement) openerRef.current = document.activeElement;
    return () => {
      returnFocus(openerRef.current, document.activeElement as HTMLElement | null, document.body);
    };
  }, []);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>{title}</h2>
          <button ref={closeRef} type="button" className="btn btn-icon" aria-label="Kapat" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6z" />
            </svg>
          </button>
        </header>
        <div className="drawer-body">{children}</div>
      </aside>
    </div>
  );
}

export function HistoryPanel({
  items,
  loaded,
  connected,
  onRefresh,
  onClose,
}: {
  items: HistoryItem[];
  loaded: boolean;
  connected: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const sorted = [...items].sort((a, b) => b.ts - a.ts);
  return (
    <Drawer title="Son konuşmalar" onClose={onClose}>
      <button type="button" className="btn btn-ghost" disabled={!connected} onClick={onRefresh}>
        Yenile
      </button>
      {!loaded ? (
        <p className="hint">{connected ? "Yükleniyor…" : "Bağlantı yok."}</p>
      ) : sorted.length === 0 ? (
        <p className="hint">Henüz kayıtlı konuşma yok.</p>
      ) : (
        <ol className="history">
          {sorted.map((item) => (
            <li key={`${item.id}:${item.role}`} className={`history-item history-${item.role}`}>
              <span className="history-meta">
                {item.role === "user" ? "Sen" : "Shadow"} · {formatTime(item.ts)}
              </span>
              <p>{item.text}</p>
            </li>
          ))}
        </ol>
      )}
    </Drawer>
  );
}

export function SettingsPanel({
  quality,
  voiceReplies,
  reducedMotion,
  coreUrl,
  voicePicker,
  onOpenMemory,
  onOpenDev,
  devOpen = 0,
  onQuality,
  onVoiceReplies,
  onChangeConnection,
  onOpenAddresses,
  onClose,
}: {
  quality: Quality;
  voiceReplies: boolean;
  reducedMotion: boolean;
  coreUrl: string;
  /** "Ses" picker (the Core voice, on every host); absent = no picker. */
  voicePicker?: ReactNode;
  /** Opens the "Hafıza" panel; absent (section hidden) without the Core feature `memory`. */
  onOpenMemory?: () => void;
  /** Opens the "Geliştirme" panel; absent (section hidden) without the Core feature `dev`. */
  onOpenDev?: () => void;
  /** Development badge count shown on that button. */
  devOpen?: number;
  onQuality: (q: Quality) => void;
  onVoiceReplies: (v: boolean) => void;
  onChangeConnection: () => void;
  /** Opens the host's native "Adresler" dialog (Android shells that offer it); absent = no button. */
  onOpenAddresses?: () => void;
  onClose: () => void;
}) {
  return (
    <Drawer title="Ayarlar" onClose={onClose}>
      <fieldset className="field">
        <legend>Görsel kalite</legend>
        <div className="segmented" role="radiogroup" aria-label="Görsel kalite">
          {QUALITIES.map((q) => (
            <button
              key={q}
              type="button"
              role="radio"
              aria-checked={quality === q}
              className={`segment${quality === q ? " segment-on" : ""}`}
              onClick={() => onQuality(q)}
            >
              {QUALITY_LABEL[q]}
            </button>
          ))}
        </div>
        <p className="hint">
          Düşük kalite pil ve ısı için telefonda varsayılandır.
          {reducedMotion && " Sistemde azaltılmış hareket açık; animasyonlar yavaşlatıldı."}
        </p>
      </fieldset>
      <label className="switch">
        <input type="checkbox" checked={voiceReplies} onChange={(e) => onVoiceReplies(e.target.checked)} />
        <span>Cevapları sesli oku</span>
      </label>
      {voicePicker}
      {onOpenMemory && (
        <div className="field">
          <span className="field-label">Hafıza</span>
          <p className="hint">Shadow'un konuşmalardan hatırladıkları. Yanlış ya da gereksiz olanları silebilirsin.</p>
          <button type="button" className="btn btn-ghost" onClick={onOpenMemory}>
            Hafızayı göster
          </button>
        </div>
      )}
      {onOpenDev && (
        <div className="field">
          <span className="field-label">Geliştirme</span>
          <p className="hint">Shadow'un öğrendiği kural önerileri ve geliştirme notları.</p>
          <button type="button" className="btn btn-ghost" onClick={onOpenDev}>
            {devOpen > 0 ? `Geliştirmeyi göster (${devOpenText(devOpen)})` : "Geliştirmeyi göster"}
          </button>
        </div>
      )}
      <div className="field">
        <p className="hint">Çekirdek: {coreUrl || "ayarlanmadı"}</p>
        <button type="button" className="btn btn-ghost" onClick={onChangeConnection}>
          Bağlantı ayarları
        </button>
        {onOpenAddresses && (
          <>
            <p className="hint">{ADDRESSES_HINT}</p>
            <button type="button" className="btn btn-ghost" onClick={onOpenAddresses}>
              Adresler
            </button>
          </>
        )}
      </div>
    </Drawer>
  );
}
