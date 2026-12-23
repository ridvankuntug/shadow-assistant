import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { AssistantController } from "./assistant/controller.ts";
import type { AndroidWindow } from "./platform/android.ts";
import { selectAdapter } from "./platform/select.ts";
import { createWebAdapter } from "./platform/web.ts";
import { MessageHost } from "./ui/kit/MessageHost.tsx";
import { MESSAGES_LABEL } from "./ui/strings.ts";
import "./theme.css";
import "./index.css";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found");
}

const { adapter } = selectAdapter(window as unknown as AndroidWindow, { web: createWebAdapter });
// hello.clientVersion (T12.3): inside the Android shell the installed app's versionName (X.Y.<n>,
// the bundled UI ships with it), else this build's version.
const controller = new AssistantController({ adapter, clientVersion: adapter.app?.versionName ?? __APP_VERSION__, pageStart: adapter.app?.pageStart });

createRoot(rootElement).render(
  <StrictMode>
    <App adapter={adapter} controller={controller} />
    {/* Outside the app's grid: the kit's messages (T64.0), above every screen. */}
    <MessageHost label={MESSAGES_LABEL} />
  </StrictMode>,
);
