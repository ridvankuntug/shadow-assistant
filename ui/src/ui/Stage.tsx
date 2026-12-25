import { Component, Suspense, lazy, type ReactNode } from "react";
import type { Phase } from "../assistant/state.ts";
import type { ConnectionStatus } from "../protocol/client.ts";
import type { SceneProps } from "../scene/Scene.tsx";
import { stageLabel, stageOffline, WAKE_UI } from "./strings.ts";

// The 3D scene (three.js) is a separate chunk: the interface is usable before
// it arrives, and hosts without WebGL never download it.
const Scene = lazy(() => import("../scene/Scene.tsx"));

let webglCache: boolean | null = null;
function hasWebGL(): boolean {
  if (webglCache !== null) return webglCache;
  try {
    const canvas = document.createElement("canvas");
    webglCache = Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    webglCache = false;
  }
  return webglCache;
}

/** Hexagon (pointy top, like the reactor scene) used while the scene loads and when WebGL is unavailable. */
const HEX_POINTS = "50,4 89.84,27 89.84,73 50,96 10.16,73 10.16,27";

function FallbackOrb() {
  return (
    <svg className="orb-fallback" viewBox="0 0 100 100" aria-hidden="true">
      <polygon className="orb-fallback-body" points={HEX_POINTS} />
      <polygon className="orb-fallback-edge" points={HEX_POINTS} />
    </svg>
  );
}

class SceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(err: unknown) {
    console.warn("[shadow] 3D scene failed, using the fallback orb:", err);
  }
  render() {
    return this.state.failed ? <FallbackOrb /> : this.props.children;
  }
}

export function Stage({ status, wake, ...props }: SceneProps & { phase: Phase; status: ConnectionStatus; wake?: "listening" | "failed" }) {
  const webgl = hasWebGL();
  const offline = stageOffline(props.phase, status);
  return (
    <section className="stage" aria-label="Durum">
      <div className="stage-visual">
        {webgl ? (
          <SceneBoundary>
            <Suspense fallback={<FallbackOrb />}>
              <Scene {...props} />
            </Suspense>
          </SceneBoundary>
        ) : (
          <FallbackOrb />
        )}
      </div>
      {/* T42: the microphone is open for "Hey Shadow" (or could not be opened). Not announced: it comes and goes with every answer. */}
      {wake && (
        <p className="wake-sign">
          {wake === "listening" && <span className="dot" aria-hidden="true" />}
          {wake === "listening" ? WAKE_UI.listening : WAKE_UI.notListening}
        </p>
      )}
      {/* While offline the top bar's status already announces each retry: not twice. */}
      <p
        className={offline ? "phase-label phase-label-offline" : "phase-label"}
        role="status"
        aria-live={offline ? "off" : "polite"}
      >
        <span className="dot" aria-hidden="true" />
        {stageLabel(props.phase, status)}
      </p>
    </section>
  );
}
