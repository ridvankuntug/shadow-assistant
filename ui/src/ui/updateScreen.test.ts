/**
 * The shell's update screen (T64.6): moved from the Android app's UpdateActivity. Texts word
 * for word (the strings.xml values it used, XML escapes resolved), buttons in the dialog's
 * states, and only with an Android shell that offers all four update methods.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createAndroidAdapter, parseUpdateState, type ShadowAndroidBridge } from "../platform/android.ts";
import type { ShellUpdateState, UpdateFlow } from "../platform/types.ts";
import { createWebAdapter } from "../platform/web.ts";
import { UpdateScreen, UpdateScreenHost } from "./UpdateScreen.tsx";
import { runUpdateAction, updateScreenView, watchUpdate } from "./updateScreen.ts";

const view = (s: ShellUpdateState) => updateScreenView(s);
const text = (s: ShellUpdateState) => view(s)?.text;
const labels = (s: ShellUpdateState) => view(s)?.actions.map((a) => a.label);

describe("updateScreenView: the former UpdateActivity texts, word for word", () => {
  it("no screen while idle", () => {
    expect(view({ state: "idle" })).toBeNull();
  });

  it("every state has the dialog's title", () => {
    expect(view({ state: "checking" })?.title).toBe("Shadow güncellemesi");
  });

  it("check: checking, up to date, available", () => {
    expect(text({ state: "checking" })).toBe("Güncelleme denetleniyor…");
    expect(view({ state: "checking" })?.progress).toBe("indeterminate");
    expect(labels({ state: "checking" })).toEqual([]);
    expect(text({ state: "upToDate", installed: "0.1.57" })).toBe("Shadow güncel (0.1.57).");
    expect(labels({ state: "upToDate", installed: "0.1.57" })).toEqual(["Kapat"]);
    expect(text({ state: "available", version: "0.1.58", installed: "0.1.57" })).toBe(
      "0.1.58 sürümü mevcut (yüklü: 0.1.57). Güncellensin mi? Ayarlar ve izinler korunur.",
    );
    expect(labels({ state: "available", version: "0.1.58", installed: "0.1.57" })).toEqual(["Güncelle", "Vazgeç"]);
  });

  it("install access: the settings button, and the manual way", () => {
    expect(text({ state: "needInstallAccess" })).toBe(
      'Güncellemeyi kurmak için Shadow\'a bir kez "Bilinmeyen uygulamaları yükle" izni vermen gerekiyor. Ayarları aç, izni ver ve geri dön.',
    );
    expect(labels({ state: "needInstallAccess" })).toEqual(["Ayarları aç", "Vazgeç"]);
    expect(text({ state: "needInstallAccessManual" })).toBe(
      'Ayarlar ekranı açılamadı. Ayarlar → Uygulamalar → Shadow → "Bilinmeyen uygulamaları yükle" iznini verip tekrar dene.',
    );
    expect(labels({ state: "needInstallAccessManual" })).toEqual(["Kapat"]);
  });

  it("download and install: progress without buttons, then the waiting screen that can close", () => {
    expect(text({ state: "downloading", percent: 42 })).toBe("İndiriliyor… %42");
    expect(view({ state: "downloading", percent: 42 })?.progress).toBe(42);
    expect(labels({ state: "downloading", percent: 42 })).toEqual([]);
    expect(text({ state: "installing" })).toBe("Doğrulandı, kurulum hazırlanıyor…");
    expect(labels({ state: "installing" })).toEqual([]);
    expect(text({ state: "waiting" })).toBe("Android'in kurulum onayını bekliyor…");
    expect(view({ state: "waiting" })?.progress).toBe("indeterminate");
    expect(labels({ state: "waiting" })).toEqual(["Kapat"]);
  });

  it("results: done, aborted, busy", () => {
    expect(text({ state: "done" })).toBe("Güncelleme kuruldu.");
    expect(text({ state: "aborted" })).toBe("Kurulum iptal edildi.");
    expect(text({ state: "busy" })).toBe("Bir güncelleme işlemi zaten sürüyor.");
    for (const s of ["done", "aborted", "busy"] as const) {
      expect(labels({ state: s })).toEqual(["Kapat"]);
      expect(view({ state: s })?.progress).toBeNull();
    }
  });

  it("every failure kind", () => {
    const failed = (error: Extract<ShellUpdateState, { state: "failed" }>["error"]) => text({ state: "failed", error });
    expect(failed("network")).toBe("GitHub'a ulaşılamadı. İnternet bağlantını kontrol edip tekrar dene.");
    expect(failed("noRelease")).toBe("Henüz yayımlanmış bir sürüm yok.");
    expect(failed("badRelease")).toBe(
      "Son sürüm beklenen biçimde değil (update.json ya da APK eksik veya hatalı); kurulmadı.",
    );
    expect(failed("blocked")).toBe("İzin verilmeyen bir adrese yönlendirildi; güncelleme durduruldu.");
    expect(failed("tooLarge")).toBe("Güncelleme dosyası izin verilen boyutu aşıyor; kurulmadı.");
    expect(failed("hash")).toBe("İndirilen dosyanın SHA-256 özeti update.json ile uyuşmuyor; kurulmadı.");
    expect(failed("package")).toBe("İndirilen APK bu uygulamaya ya da duyurulan sürüme ait değil; kurulmadı.");
    expect(failed("notNewer")).toBe("İndirilen sürüm yüklü sürümden yeni değil; kurulmadı.");
    expect(failed("signer")).toBe(
      "İmza uyuşmuyor: güncelleme yüklü uygulamayla aynı anahtarla imzalanmamış (telefonda debug derlemesi olabilir). Hiçbir şey değişmedi; çözüm için android/README.md.",
    );
    expect(failed("conflict")).toBe(
      "Android güncellemeyi reddetti (imza ya da sürüm uyuşmuyor). Uygulama ve verileri olduğu gibi duruyor.",
    );
    expect(failed("storage")).toBe("Kurulum için yeterli depolama alanı yok.");
    expect(failed("generic")).toBe("Güncelleme kurulamadı. Tekrar dene.");
    expect(text({ state: "failed", error: "install", status: -1 })).toBe("Kurulum tamamlanamadı (durum -1).");
  });

  it("retry only where the shell allows it", () => {
    expect(labels({ state: "failed", error: "network", retry: "check" })).toEqual(["Tekrar dene", "Kapat"]);
    expect(labels({ state: "failed", error: "generic", retry: "install" })).toEqual(["Tekrar dene", "Kapat"]);
    expect(labels({ state: "failed", error: "hash" })).toEqual(["Kapat"]);
  });
});

describe("runUpdateAction", () => {
  const flow = () =>
    ({ current: vi.fn(), onChange: vi.fn(), check: vi.fn(), install: vi.fn(), openInstallSettings: vi.fn(), cancel: vi.fn() }) satisfies UpdateFlow;

  it("retry repeats the failed step", () => {
    const f = flow();
    runUpdateAction(f, { state: "failed", error: "network", retry: "check" }, "retry");
    expect(f.check).toHaveBeenCalledOnce();
    runUpdateAction(f, { state: "failed", error: "generic", retry: "install" }, "retry");
    expect(f.install).toHaveBeenCalledOnce();
  });

  it("the other buttons", () => {
    const f = flow();
    const available: ShellUpdateState = { state: "available", version: "1", installed: "0" };
    runUpdateAction(f, available, "install");
    runUpdateAction(f, { state: "needInstallAccess" }, "settings");
    runUpdateAction(f, available, "cancel");
    runUpdateAction(f, { state: "done" }, "close");
    expect(f.install).toHaveBeenCalledOnce();
    expect(f.openInstallSettings).toHaveBeenCalledOnce();
    expect(f.cancel).toHaveBeenCalledTimes(2);
  });
});

describe("parseUpdateState", () => {
  it("accepts the shell's states and keeps only the screen's fields", () => {
    expect(parseUpdateState({ state: "idle" })).toEqual({ state: "idle" });
    expect(parseUpdateState({ state: "waiting", extra: "x" })).toEqual({ state: "waiting" });
    expect(parseUpdateState({ state: "available", version: "0.1.58", installed: "0.1.57", url: "https://x" })).toEqual({
      state: "available",
      version: "0.1.58",
      installed: "0.1.57",
    });
    expect(parseUpdateState({ state: "downloading", percent: 150 })).toEqual({ state: "downloading", percent: 100 });
    expect(parseUpdateState({ state: "failed", error: "install", status: -1 })).toEqual({
      state: "failed",
      error: "install",
      status: -1,
    });
    expect(parseUpdateState({ state: "failed", error: "network", retry: "check" })).toEqual({
      state: "failed",
      error: "network",
      retry: "check",
    });
  });

  it("refuses malformed payloads", () => {
    expect(parseUpdateState({ state: "available", version: "1" })).toBeNull();
    expect(parseUpdateState({ state: "upToDate" })).toBeNull();
    expect(parseUpdateState({ state: "downloading", percent: "5" })).toBeNull();
    expect(parseUpdateState({ state: "failed", error: "bogus" })).toBeNull();
    expect(parseUpdateState({ state: "other" })).toBeNull();
    expect(parseUpdateState({})).toBeNull();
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

describe("update flow: only in the Android shell that offers it", () => {
  it("absent in a browser", () => {
    expect(createWebAdapter().app?.update).toBeUndefined();
  });

  it("absent with an older shell, or one that offers only some of the methods", () => {
    expect(createAndroidAdapter({ ShadowAndroid: bridge({ openUpdates: vi.fn() }) }).app?.update).toBeUndefined();
    const part = bridge({ updateCheck: vi.fn(), updateInstall: vi.fn(), updateCancel: vi.fn() });
    expect(createAndroidAdapter({ ShadowAndroid: part }).app?.update).toBeUndefined();
  });

  it("follows the shell's updateState events and calls the bridge without arguments", () => {
    const updateCheck = vi.fn();
    const updateInstall = vi.fn();
    const updateOpenInstallSettings = vi.fn();
    const updateCancel = vi.fn(() => {
      throw new Error("broken shell");
    });
    const win: Parameters<typeof createAndroidAdapter>[0] = {
      ShadowAndroid: bridge({ updateCheck, updateInstall, updateOpenInstallSettings, updateCancel }),
    };
    const flow = createAndroidAdapter(win).app?.update;
    expect(flow?.current()).toEqual({ state: "idle" });
    const seen: unknown[] = [];
    const off = flow?.onChange((s) => seen.push(s));
    win.__shadowAndroidEvent?.("updateState", '{"state":"checking"}');
    win.__shadowAndroidEvent?.("updateState", { state: "downloading", percent: 5 });
    win.__shadowAndroidEvent?.("updateState", '{"state":"bogus"}');
    win.__shadowAndroidEvent?.("updateState", "not json");
    expect(seen).toEqual([{ state: "checking" }, { state: "downloading", percent: 5 }]);
    expect(flow?.current()).toEqual({ state: "downloading", percent: 5 });
    off?.();
    win.__shadowAndroidEvent?.("updateState", '{"state":"idle"}');
    expect(seen).toHaveLength(2);
    expect(flow?.current()).toEqual({ state: "idle" });

    flow?.check();
    flow?.install();
    flow?.openInstallSettings();
    expect(() => flow?.cancel()).not.toThrow();
    for (const m of [updateCheck, updateInstall, updateOpenInstallSettings, updateCancel]) expect(m).toHaveBeenCalledWith();
  });
});

describe("watchUpdate", () => {
  it("reads the state again after subscribing: one sent before the subscription is not lost", () => {
    let state: ShellUpdateState = { state: "idle" };
    const listeners: ((s: ShellUpdateState) => void)[] = [];
    const flow = {
      current: () => state,
      onChange: (l: (s: ShellUpdateState) => void) => {
        listeners.push(l);
        return () => listeners.splice(listeners.indexOf(l), 1);
      },
    };
    // The shortcut on a cold start: the state arrives with the page, maybe before the effect.
    state = { state: "checking" };
    const seen: ShellUpdateState[] = [];
    const off = watchUpdate(flow, (s) => seen.push(s));
    expect(seen).toEqual([{ state: "checking" }]);
    listeners.forEach((l) => l({ state: "done" }));
    expect(seen).toHaveLength(2);
    off();
    expect(listeners).toHaveLength(0);
  });
});

describe("UpdateScreen", () => {
  it("renders the title, the text, the progress bar and the primary button with focus", () => {
    const v = view({ state: "available", version: "0.1.58", installed: "0.1.57" })!;
    const html = renderToStaticMarkup(createElement(UpdateScreen, { view: v, onAction: () => {} }));
    expect(html).toContain("Shadow güncellemesi</h1>");
    expect(html).toContain("0.1.58 sürümü mevcut");
    expect(html).toMatch(/class="kit-button kit-button-primary"[^>]*>Güncelle</);
    expect(html).toMatch(/class="kit-button"[^>]*>Vazgeç</);
    expect(html).not.toContain("<progress");
  });

  it("a running step: a bar and no buttons", () => {
    const html = renderToStaticMarkup(
      createElement(UpdateScreen, { view: view({ state: "downloading", percent: 30 })!, onAction: () => {} }),
    );
    expect(html).toMatch(/<progress class="update-progress" max="100" value="30"/);
    expect(html).not.toContain("kit-button");
  });

  it("the host keeps the page mounted underneath, inert while the screen is up", () => {
    const page = createElement("p", null, "sayfa");
    const up = renderToStaticMarkup(
      createElement(UpdateScreenHost, { view: view({ state: "busy" }), screenKey: "busy", onAction: () => {} }, page),
    );
    expect(up.startsWith('<div class="core-screen-under" inert=""><p>sayfa</p></div>')).toBe(true);
    expect(up).toContain("update-screen-overlay");
    const down = renderToStaticMarkup(
      createElement(UpdateScreenHost, { view: null, screenKey: "idle", onAction: () => {} }, page),
    );
    expect(down).toBe('<div class="core-screen-under"><p>sayfa</p></div>');
  });
});
