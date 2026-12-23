import type { ReactNode } from "react";
import { Button } from "./kit/Button.tsx";
import type { CoreRetryView } from "./coreRetry.ts";
import type { CoreScreenAction, CoreScreenView } from "./coreScreen.ts";
import { CORE_RETRYING_LABEL, CORE_SCREEN_BRAND } from "./strings.ts";

/**
 * The shell's Core screen (T64.6, ui/coreScreen.ts): an overlay over the whole
 * app (which stays mounted underneath, App.tsx), in the theme's look. Long addresses break instead of
 * widening the page. The primary button takes the focus when the screen opens,
 * as the native panel's did. While a retry runs its button is disabled but keeps the focus (T83.1).
 */
export function CoreScreen({
  view,
  retry,
  onAction,
}: {
  view: CoreScreenView;
  retry?: CoreRetryView;
  onAction: (id: CoreScreenAction) => void;
}) {
  return (
    <main className="connect core-screen-overlay">
      <section className="connect-card core-screen" aria-labelledby="core-screen-title">
        <p className="brand" aria-hidden="true">
          {CORE_SCREEN_BRAND}
        </p>
        <h1 id="core-screen-title" className="core-screen-title">
          {view.title}
        </h1>
        <p className="core-screen-text">{view.text}</p>
        {/* Always there, so a screen reader hears the note when it comes. */}
        <p className="core-screen-note" role="status">
          {retry?.note}
        </p>
        <div className="core-screen-actions">
          {view.actions.map((a, i) => {
            const busy = a.id === "retry" && retry?.retrying === true;
            return (
              <Button
                key={a.id}
                className={i === 0 ? "kit-button-primary" : undefined}
                autoFocus={i === 0}
                disabled={busy}
                focusableWhenDisabled={a.id === "retry"}
                onClick={() => onAction(a.id)}
              >
                {busy && <span className="core-screen-spinner" aria-hidden="true" />}
                {busy ? CORE_RETRYING_LABEL : a.label}
              </Button>
            );
          })}
        </div>
      </section>
    </main>
  );
}

/**
 * The page with the Core screen over it (T64.6). The page stays mounted underneath, inert while
 * the screen is up, as it did under the native panel: the connection form keeps a draft. The
 * wrapper is always there (display: contents), so the screen coming and going never remounts it.
 */
export function CoreScreenHost({
  view,
  retry,
  onAction,
  children,
}: {
  view: CoreScreenView | null;
  retry?: CoreRetryView;
  onAction: (id: CoreScreenAction) => void;
  children?: ReactNode;
}) {
  return (
    <>
      <div className="core-screen-under" inert={view !== null}>
        {children}
      </div>
      {view && <CoreScreen view={view} retry={retry} onAction={onAction} />}
    </>
  );
}
