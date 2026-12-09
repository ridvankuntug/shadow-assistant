/**
 * The shell's Core screen (T64.6): moved from the Android error panel. Texts word for
 * word, buttons in the panel's order, only with an Android shell that sends the check.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createAndroidAdapter, parseCoreStatus, type ShadowAndroidBridge } from "../platform/android.ts";
import type { ShellCoreStatus } from "../platform/types.ts";
import { createWebAdapter } from "../platform/web.ts";
import { ConnectScreen } from "./ConnectScreen.tsx";
import { CoreScreen, CoreScreenHost } from "./CoreScreen.tsx";
import { coreScreenView, watchCoreCheck } from "./coreScreen.ts";

const ids = (v: ReturnType<typeof coreScreenView>) => v?.actions.map((a) => a.id);

describe("coreScreenView", () => {
  it("no screen while the shell finds the Core fine", () => {
    expect(coreScreenView({ state: "ok" }, { canOpenAddresses: true })).toBeNull();
  });

  it("unreachable: the panel's text with the address, and its four buttons", () => {
    const v = coreScreenView({ state: "unreachable", address: "192.168.1.10:8700" }, { canOpenAddresses: true });
    expect(v?.title).toBe("Çekirdeğe ulaşılamıyor");
    expect(v?.text).toBe(
      "192.168.1.10:8700 adresine bağlanılamadı. Evdeysen Adresler'de çekirdeğin ev adresinin girili olduğundan, dışarıdaysan telefonda Tailscale'in bağlı olduğundan; her zaman açık kutunun ve Shadow çekirdeğinin çalıştığından emin ol.",
    );
    expect(ids(v)).toEqual(["retry", "wake", "changeAddress", "addresses"]);
    expect(v?.actions.map((a) => a.label)).toEqual(["Tekrar dene", "Bilgisayarı uyandır", "Adresi değiştir", "Adresler"]);
    // "Adresler" only where the shell offers its dialog.
    expect(ids(coreScreenView({ state: "unreachable", address: "h:1" }, { canOpenAddresses: false }))).toEqual([
      "retry",
      "wake",
      "changeAddress",
    ]);
  });

  it("cleartext: the panel's text with the host; retry and change address", () => {
    const v = coreScreenView({ state: "cleartext", address: "example.org" }, { canOpenAddresses: true });
    expect(v?.title).toBe("Şifresiz bağlantıya izin yok");
    expect(v?.text).toBe(
      "example.org adresine şifresiz (ws://) bağlanılamaz: şifresiz bağlantı yalnız ev ağındaki bir IPv4 adresine (10.x.x.x, 172.16–31.x.x, 192.168.x.x) izinli. Adresi değiştir ya da wss:// kullan.",
    );
    expect(v?.actions.map((a) => a.label)).toEqual(["Tekrar dene", "Adresi değiştir"]);
  });

  it("local network: the home addresses are the reason, not Tailscale (T46); retry and settings", () => {
    const v = coreScreenView({ state: "localNetwork" }, { canOpenAddresses: true });
    expect(v?.title).toBe("Yerel ağ izni gerekli");
    expect(v?.text).toContain("ev ağındaki adresleri");
    expect(v?.text).not.toContain("Tailscale");
    expect(v?.text).toBe(
      'Evdeyken çekirdeğe ve uyandırma cihazına ev ağındaki adresleri üzerinden bağlanılıyor; Android bunun için "Yerel ağ" izni istiyor. İzin verilmeden çekirdeğe bağlanılamaz. Tekrar dene ile izni yeniden iste ya da Ayarları aç → İzinler bölümünden "Yerel ağ" iznini aç.',
    );
    expect(v?.actions.map((a) => a.label)).toEqual(["Tekrar dene", "Ayarları aç"]);
  });
});

describe("CoreScreen", () => {
  it("renders the title as the heading, the text, and the first button as primary with focus", () => {
    const view = coreScreenView({ state: "cleartext", address: "example.org" }, { canOpenAddresses: false })!;
    const html = renderToStaticMarkup(createElement(CoreScreen, { view, onAction: () => {} }));
    expect(html).toContain("Şifresiz bağlantıya izin yok</h1>");
    expect(html).toContain("example.org adresine şifresiz");
    expect(html).toMatch(/class="kit-button kit-button-primary"[^>]*>Tekrar dene</);
    expect(html).toMatch(/class="kit-button"[^>]*>Adresi değiştir</);
  });
});

describe("parseCoreStatus", () => {
  it("accepts the four states; an address is required where it is shown", () => {
    expect(parseCoreStatus({ state: "ok" })).toEqual({ state: "ok" });
    expect(parseCoreStatus({ state: "localNetwork" })).toEqual({ state: "localNetwork" });
    expect(parseCoreStatus({ state: "unreachable", address: "h:1" })).toEqual({ state: "unreachable", address: "h:1" });
    expect(parseCoreStatus({ state: "cleartext", address: "h" })).toEqual({ state: "cleartext", address: "h" });
    expect(parseCoreStatus({ state: "unreachable" })).toBeNull();
    expect(parseCoreStatus({ state: "cleartext", address: 5 })).toBeNull();
    expect(parseCoreStatus({ state: "other" })).toBeNull();
    expect(parseCoreStatus({})).toBeNull();
  });
});

function bridge(overrides: Partial<ShadowAndroidBridge> = {}): ShadowAndroidBridge {
  return {
    getInfo: () => JSON.stringify({ bridgeVersion: 1 }),
    startCapture: vi.fn(),
    stopCapture: vi.fn(),
    cancelCapture: vi.fn(),
    getInputLevel: () => 0,
    playAudio: vi.fn(),
    stopAudio: vi.fn(),
    getOutputLevel: () => 0,
    speak: vi.fn(),
    stopSpeaking: vi.fn(),
    vibrate: vi.fn(),
    notify: vi.fn(),
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
    ...overrides,
  };
}

describe("coreCheck: only in the Android shell that offers it", () => {
  it("absent in a browser", () => {
    expect(createWebAdapter().app?.coreCheck).toBeUndefined();
  });

  it("absent with an older shell, or one that offers only some of the buttons", () => {
    expect(createAndroidAdapter({ ShadowAndroid: bridge() }).app?.coreCheck).toBeUndefined();
    const half = bridge({ retryConnection: vi.fn(), openAppSettings: vi.fn() });
    expect(createAndroidAdapter({ ShadowAndroid: half }).app?.coreCheck).toBeUndefined();
  });

  it("follows the shell's coreStatus events, keeps the last one, and calls the bridge without arguments", () => {
    const retryConnection = vi.fn();
    const openAppSettings = vi.fn();
    const wakeCore = vi.fn(() => {
      throw new Error("broken shell");
    });
    const win: Parameters<typeof createAndroidAdapter>[0] = {
      ShadowAndroid: bridge({ retryConnection, openAppSettings, wakeCore }),
    };
    const check = createAndroidAdapter(win).app?.coreCheck;
    expect(check?.current()).toEqual({ state: "ok" });
    const seen: unknown[] = [];
    const off = check?.onChange((s) => seen.push(s));
    win.__shadowAndroidEvent?.("coreStatus", '{"state":"unreachable","address":"h:1"}');
    // A repeat is passed on too (it brings a closed screen back).
    win.__shadowAndroidEvent?.("coreStatus", { state: "unreachable", address: "h:1" });
    win.__shadowAndroidEvent?.("coreStatus", '{"state":"bogus"}');
    win.__shadowAndroidEvent?.("coreStatus", "not json");
    expect(seen).toEqual([
      { state: "unreachable", address: "h:1" },
      { state: "unreachable", address: "h:1" },
    ]);
    expect(check?.current()).toEqual({ state: "unreachable", address: "h:1" });
    off?.();
    win.__shadowAndroidEvent?.("coreStatus", '{"state":"ok"}');
    expect(seen).toHaveLength(2);
    expect(check?.current()).toEqual({ state: "ok" });

    check?.retry();
    check?.openAppSettings();
    expect(() => check?.wake()).not.toThrow();
    expect(retryConnection).toHaveBeenCalledWith();
    expect(openAppSettings).toHaveBeenCalledWith();
    expect(wakeCore).toHaveBeenCalledWith();
  });
});

describe("watchCoreCheck", () => {
  it("reads the status again after subscribing: one sent before the subscription is not lost", () => {
    let status: ShellCoreStatus = { state: "ok" };
    const listeners: ((s: ShellCoreStatus) => void)[] = [];
    const check = {
      current: () => status,
      onChange: (l: (s: ShellCoreStatus) => void) => {
        listeners.push(l);
        return () => listeners.splice(listeners.indexOf(l), 1);
      },
    };
    // The first render read "ok"; the shell sent "unreachable" before the effect subscribed.
    status = { state: "unreachable", address: "h:1" };
    const seen: ShellCoreStatus[] = [];
    const off = watchCoreCheck(check, (s) => seen.push(s));
    expect(seen).toEqual([{ state: "unreachable", address: "h:1" }]);
    // Later statuses still arrive, until unsubscribed.
    listeners.forEach((l) => l({ state: "localNetwork" }));
    expect(seen).toHaveLength(2);
    off();
    expect(listeners).toHaveLength(0);
  });
});

describe("CoreScreenHost", () => {
  const render = (status: ShellCoreStatus) =>
    renderToStaticMarkup(
      createElement(
        CoreScreenHost,
        { view: coreScreenView(status, { canOpenAddresses: false }), onAction: () => {} },
        createElement(ConnectScreen, { initialUrl: "", initialToken: "", onSubmit: () => {} }),
      ),
    );

  it("draws the screen over the connection form, which stays mounted (inert) so its draft is kept", () => {
    const html = render({ state: "unreachable", address: "h:1" });
    expect(html.startsWith('<div class="core-screen-under" inert=""><main class="connect"><form class="connect-card"')).toBe(
      true,
    );
    expect(html.indexOf('class="connect core-screen-overlay"')).toBeGreaterThan(html.indexOf("</form>"));
    expect(html).toContain("Çekirdeğe ulaşılamıyor</h1>");
  });

  it("without a screen the same wrapper holds the form, not inert, and there is no overlay", () => {
    const html = render({ state: "ok" });
    expect(html.startsWith('<div class="core-screen-under"><main class="connect"><form class="connect-card"')).toBe(true);
    expect(html).not.toContain("core-screen-overlay");
  });
});
