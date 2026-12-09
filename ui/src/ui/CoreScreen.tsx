import { Button } from "./kit/Button.tsx";
import type { CoreScreenAction, CoreScreenView } from "./coreScreen.ts";
import { CORE_SCREEN_BRAND } from "./strings.ts";

/**
 * The shell's Core screen (T64.6, ui/coreScreen.ts): covers the app like the
 * connection screen does, in the theme's look. Long addresses break instead of
 * widening the page. The primary button takes the focus when the screen opens,
 * as the native panel's did.
 */
export function CoreScreen({ view, onAction }: { view: CoreScreenView; onAction: (id: CoreScreenAction) => void }) {
  return (
    <main className="connect">
      <section className="connect-card core-screen" aria-labelledby="core-screen-title">
        <p className="brand" aria-hidden="true">
          {CORE_SCREEN_BRAND}
        </p>
        <h1 id="core-screen-title" className="core-screen-title">
          {view.title}
        </h1>
        <p className="core-screen-text">{view.text}</p>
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
      </section>
    </main>
  );
}
