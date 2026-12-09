import type { ReactNode } from "react";
import { Button } from "./kit/Button.tsx";
import { CORE_SCREEN_BRAND } from "./strings.ts";
import type { UpdateAction, UpdateScreenView } from "./updateScreen.ts";

/**
 * The shell's update screen (T64.6, ui/updateScreen.ts): an overlay over the whole app, the
 * Core screen included, in the Core screen's look. Long version names and messages break
 * instead of widening the page. The primary button takes the focus when buttons appear
 * (the caller remounts the screen on each state).
 */
export function UpdateScreen({ view, onAction }: { view: UpdateScreenView; onAction: (id: UpdateAction) => void }) {
  return (
    <main className="connect core-screen-overlay update-screen-overlay">
      <section className="connect-card core-screen" aria-labelledby="update-screen-title">
        <p className="brand" aria-hidden="true">
          {CORE_SCREEN_BRAND}
        </p>
        <h1 id="update-screen-title" className="core-screen-title">
          {view.title}
        </h1>
        <p className="core-screen-text" role="status">
          {view.text}
        </p>
        {view.progress !== null &&
          (view.progress === "indeterminate" ? (
            <progress className="update-progress" aria-label={view.text} />
          ) : (
            <progress className="update-progress" max={100} value={view.progress} aria-label={view.text} />
          ))}
        {view.actions.length > 0 && (
          <div className="core-screen-actions">
            {view.actions.map((a, i) => (
              <Button
                key={a.id}
                className={i === 0 ? "kit-button-primary" : undefined}
                autoFocus={i === 0}
                onClick={() => onAction(a.id)}
              >
                {a.label}
              </Button>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}

/**
 * The page with the update screen over it (T64.6). Like CoreScreenHost: the page stays mounted
 * underneath, inert while the screen is up; the wrapper is always there, so nothing remounts.
 * `screenKey` remounts the screen itself on each state, so its primary button gets the focus.
 */
export function UpdateScreenHost({
  view,
  screenKey,
  onAction,
  children,
}: {
  view: UpdateScreenView | null;
  screenKey: string;
  onAction: (id: UpdateAction) => void;
  children?: ReactNode;
}) {
  return (
    <>
      <div className="core-screen-under" inert={view !== null}>
        {children}
      </div>
      {view && <UpdateScreen key={screenKey} view={view} onAction={onAction} />}
    </>
  );
}
