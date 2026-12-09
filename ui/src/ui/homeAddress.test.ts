/**
 * The Core's home address (T65.2): a field of the connect screen with an Android shell that offers
 * it (`AppInfo.homeAddress`); the native "Adresler" dialog and its buttons are gone.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HomeAddress } from "../platform/types.ts";
import { ConnectScreen } from "./ConnectScreen.tsx";
import { SettingsPanel } from "./Panels.tsx";
import {
  AWAY_ADDRESS_HINT,
  AWAY_ADDRESS_LABEL,
  CORE_ADDRESS_LABEL,
  HOME_ADDRESS_HINT,
  HOME_ADDRESS_LABEL,
} from "./strings.ts";

const noop = () => {};

const home = (url: string): HomeAddress => ({ current: () => url, check: () => null, set: () => null });

const connect = (homeAddress?: HomeAddress) =>
  renderToStaticMarkup(createElement(ConnectScreen, { initialUrl: "", initialToken: "", onSubmit: noop, homeAddress }));

describe("Core home address", () => {
  it("connect screen: the field with the stored address, only with the capability", () => {
    const html = connect(home("ws://192.168.1.20:8700/ws"));
    expect(html).toContain(HOME_ADDRESS_LABEL);
    expect(html).toContain(HOME_ADDRESS_HINT.replace("'", "&#x27;"));
    expect(html).toContain('value="ws://192.168.1.20:8700/ws"');
    // Below the away address and the token.
    expect(html.indexOf("Cihaz anahtarı")).toBeLessThan(html.indexOf(HOME_ADDRESS_LABEL));
    expect(connect(home(""))).toContain(HOME_ADDRESS_LABEL);
    const web = connect(undefined);
    expect(web).not.toContain(HOME_ADDRESS_LABEL);
    expect(web).not.toContain(">Adresler</button>");
  });

  it("connect screen headings (T64.1): away address with its 'when' on Android, plain Core address on the web", () => {
    const android = connect(home(""));
    expect(android).toContain(`>${AWAY_ADDRESS_LABEL}</label>`);
    expect(android).toContain(AWAY_ADDRESS_HINT);
    expect(AWAY_ADDRESS_HINT).toContain("Tailscale");
    expect(HOME_ADDRESS_HINT).toContain("Wi-Fi");
    expect(android).not.toContain(`>${CORE_ADDRESS_LABEL}</label>`);
    // The away hint sits under the away field, before the token.
    expect(android.indexOf(AWAY_ADDRESS_HINT)).toBeLessThan(android.indexOf("Cihaz anahtarı"));
    const web = connect(undefined);
    expect(web).toContain(`>${CORE_ADDRESS_LABEL}</label>`);
    expect(web).not.toContain(AWAY_ADDRESS_LABEL);
    expect(web).not.toContain(AWAY_ADDRESS_HINT);
  });

  it("connect screen (T64.1): the away field shows the stored away address, not the one in use", () => {
    const inUse = "ws://192.168.1.20:8700/ws";
    const away = "wss://box.example.ts.net/ws";
    const render = (homeAddress: HomeAddress) =>
      renderToStaticMarkup(createElement(ConnectScreen, { initialUrl: inUse, initialToken: "", onSubmit: noop, homeAddress }));
    const withAway = render({ ...home(inUse), away: () => away });
    expect(withAway).toContain(`value="${away}"`);
    // The home field keeps the home address.
    expect(withAway.indexOf(`value="${away}"`)).toBeLessThan(withAway.indexOf(`value="${inUse}"`));
    // Only a home address stored, or an older shell without away(): the address in use, as before.
    for (const h of [{ ...home(inUse), away: () => "" }, home(inUse)]) {
      expect(render(h).split(`value="${inUse}"`).length - 1).toBe(2);
    }
  });

  it("settings: no Adresler button any more, the connection settings stay", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        quality: "low",
        voiceReplies: false,
        reducedMotion: false,
        coreUrl: "wss://core.example/ws",
        onQuality: noop,
        onVoiceReplies: noop,
        onChangeConnection: noop,
        onClose: noop,
      }),
    );
    expect(html).toContain("Bağlantı ayarları");
    expect(html).not.toContain("Adresler");
  });
});
