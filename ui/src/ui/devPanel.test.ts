import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DevView } from "../assistant/state.ts";
import type { DevItem } from "../protocol/types.ts";
import { DevPanel } from "./DevPanel.tsx";

const dev: DevView = {
  status: "ready",
  requestId: null,
  acting: null,
  items: [
    {
      itemId: "h-1",
      type: "note",
      kind: "ha_urgency",
      status: "open",
      message: "HA uyarı türü “pn:backup_failed” acil sayılsın mı?",
      count: 3,
      firstSeen: "2026-11-07T18:00:00.000Z",
      lastSeen: "2026-11-08T07:30:00.000Z",
    },
  ],
  open: 1,
  canManage: false,
  errorCode: null,
  errorMessage: null,
  staleIds: [],
};

describe("DevPanel HA urgency suggestion (T7.w.11.10)", () => {
  it("shows the question with Kabul and Yok say (no CORE_DEV_DEVICES needed)", () => {
    const html = renderToStaticMarkup(
      createElement(DevPanel, { dev, causeEnabled: false, connected: true, onRefresh: () => {}, onAction: () => {}, onClose: () => {} }),
    );
    expect(html).toContain("acil sayılsın mı?");
    expect(html).toContain(">Kabul</button>");
    expect(html).toContain(">Yok say</button>");
    expect(html).not.toContain(">Düzeltildi</button>");
    expect(html).toContain("Ev uyarısı aciliyet önerisi");
    expect(html).not.toContain("Bu cihaz kural ekleyemez");
  });
});

describe("DevPanel triggering commands (T69)", () => {
  const note = (extra: Partial<DevItem>): DevItem => ({
    itemId: "n-1",
    type: "note",
    kind: "missing_capability",
    status: "open",
    message: "model kapalı bir yerleşik araç istedi",
    count: 2,
    firstSeen: "2026-12-10T19:00:00.000Z",
    lastSeen: "2026-12-10T20:00:00.000Z",
    ...extra,
  });
  const render = (items: DevView["items"]) =>
    renderToStaticMarkup(
      createElement(DevPanel, { dev: { ...dev, items }, causeEnabled: false, connected: true, onRefresh: () => {}, onAction: () => {}, onClose: () => {} }),
    );

  it("shows the newest command as “son komut” and the older ones as “önceki”, with their times", () => {
    const html = render([
      note({
        commands: [
          { text: "dosyayı <oku>", at: "2026-12-10T20:00:00.000Z" },
          { text: "eski komut", at: "2026-12-09T08:00:00.000Z" },
        ],
      }),
    ]);
    // Text, never markup: React escapes it.
    expect(html).toContain("son komut: “dosyayı &lt;oku&gt;” (");
    expect(html).toContain("önceki: “eski komut” (");
    expect(html.indexOf("son komut")).toBeLessThan(html.indexOf("önceki"));
  });

  it("a note without commands (recorded before T69) shows no command line", () => {
    const html = render([note({})]);
    expect(html).toContain("model kapalı bir yerleşik araç istedi");
    expect(html).not.toContain("son komut");
  });
});

describe("DevPanel tool list changes (T27)", () => {
  const group: DevItem = {
    itemId: "t-1",
    type: "note",
    kind: "tool_changes",
    status: "open",
    message: "home-assistant: 2 araç eklendi, 1 araç kayboldu (2026-12-10)",
    count: 3,
    firstSeen: "2026-12-10T19:00:00.000Z",
    lastSeen: "2026-12-10T20:00:00.000Z",
    changes: { added: ["automation__get_config", "config__<x>"], removed: ["assist_satellite__HassBroadcast"] },
  };
  const render = (items: DevView["items"]) =>
    renderToStaticMarkup(
      createElement(DevPanel, { dev: { ...dev, items }, causeEnabled: false, connected: true, onRefresh: () => {}, onAction: () => {}, onClose: () => {} }),
    );

  it("one row with the summary text and collapsed added / removed lists", () => {
    const html = render([group]);
    expect(html).toContain("Araç listesi değişti");
    expect(html).toContain("home-assistant: 2 araç eklendi, 1 araç kayboldu (2026-12-10)");
    expect(html).toContain("<summary>Eklenen araçlar (2)</summary>");
    expect(html).toContain("<summary>Kaybolan araçlar (1)</summary>");
    expect(html).not.toContain("<details open");
    // Names are text, never markup.
    expect(html).toContain("<li>config__&lt;x&gt;</li>");
    expect(html.indexOf("Eklenen araçlar")).toBeLessThan(html.indexOf("Kaybolan araçlar"));
    expect(html).toContain(">Düzeltildi</button>");
  });

  it("an empty side has no list", () => {
    const html = render([{ ...group, changes: { added: ["a"], removed: [] } }]);
    expect(html).toContain("Eklenen araçlar (1)");
    expect(html).not.toContain("Kaybolan araçlar");
  });
});

describe("DevPanel misunderstood commands (T28.3)", () => {
  const mis = (id: string, extra: Partial<DevItem>): DevItem => ({
    itemId: id,
    type: "note",
    kind: "misunderstood",
    status: "open",
    message: "yanlış anlaşıldı",
    count: 1,
    firstSeen: "2026-12-10T19:00:00.000Z",
    lastSeen: "2026-12-10T20:00:00.000Z",
    commands: [{ text: `komut ${id}`, at: "2026-12-10T20:00:00.000Z" }],
    ...extra,
  });
  const render = (items: DevItem[], causeEnabled = true, actions: [string, string][] = []) =>
    renderToStaticMarkup(
      createElement(DevPanel, {
        dev: { ...dev, items },
        causeEnabled,
        connected: true,
        onRefresh: () => {},
        onAction: (id, a) => actions.push([id, a]),
        onClose: () => {},
      }),
    );
  const items = [
    mis("u", { input: "text" }),
    mis("s", { input: "voice", cause: "stt", tier: 0, route: "lights_on" }),
    mis("n", { input: "voice", cause: "unknown" }),
    mis("m", { input: "voice" }),
    mis("t", { input: "text", cause: "understanding", commands: [{ text: "uzun cümle…", at: "2026-12-10T20:00:00.000Z" }] }),
  ];

  it("groups by cause (Belirlenmedi, Ses tanıma hatası, Anlama hatası), hides empty groups, above other kinds", () => {
    const other = { ...mis("w", {}), kind: "wandering", commands: undefined };
    const html = render([other, ...items]);
    const order = ["Yanlış anlaşılan komutlar", "Belirlenmedi", "Ses tanıma hatası", "Anlama hatası", "Uzayan tur"].map((h) => html.indexOf(`>${h}<`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html.indexOf("komut m")).toBeLessThan(html.indexOf("komut s")); // missing cause on voice = unknown
    expect(html.indexOf("komut s")).toBeLessThan(html.indexOf("komut u")); // missing cause on text = understanding
    expect(render([mis("s", { input: "voice", cause: "stt" })])).not.toContain(">Belirlenmedi<");
    expect(html).not.toContain("Yanlış anlaşılan komut</h3>"); // not in the generic per-kind loop
  });

  it("shows the recognized text, the shortened marker, input, tier and rule", () => {
    const html = render(items);
    expect(html).toContain("tanınan metin: “komut s”");
    expect(html).toContain("uzun cümle…” (kısaltılmış olabilir)");
    expect(html).not.toContain("komut s” (kısaltılmış");
    expect(html).toContain("Sesli");
    expect(html).toContain("Yazılı");
    expect(html).toContain("katman 0 · kural lights_on");
  });

  it("cause buttons only on voice rows and only with causeEnabled; aria-pressed follows the cause", () => {
    const voice = render([mis("s", { input: "voice", cause: "stt" })]);
    expect(voice).toMatch(/aria-pressed="true"[^>]*>Ses tanıma<|>Ses tanıma<\/button>/);
    expect(voice).toContain('class="btn btn-primary" aria-pressed="true"');
    expect(voice).toContain('aria-pressed="false"');
    expect(voice).toContain(">Anlama</button>");
    expect(voice).toContain(">Yok say</button>");
    expect(render([mis("s", { input: "voice", cause: "stt" })], false)).not.toContain("aria-pressed");
    const text = render([mis("t", { input: "text" })]);
    expect(text).not.toContain("aria-pressed");
    expect(text).not.toContain(">Anlama</button>");
  });
});

describe("DevPanel rule results (T75)", () => {
  const rule = (itemId: string, extra: Partial<NonNullable<DevItem["rule"]>>): DevItem => ({
    itemId,
    type: "rule",
    kind: "learned_rule",
    status: "active",
    message: "",
    count: 3,
    firstSeen: "2026-12-10T19:00:00.000Z",
    lastSeen: "2026-12-10T20:00:00.000Z",
    rule: { tokens: ["<ad>", itemId], tool: "intent__HassTurnOn", domains: ["light"], observations: 3, ...extra },
  });
  const render = (items: DevItem[], canManage: boolean) =>
    renderToStaticMarkup(
      createElement(DevPanel, { dev: { ...dev, items, canManage }, causeEnabled: false, connected: true, onRefresh: () => {}, onAction: () => {}, onClose: () => {} }),
    );
  const good = rule("iyi", { results: { worked: 9, mixed: 1, failed: 0, unknown: 0 }, hitRate: 90 });
  const low = rule("zayıf", { results: { worked: 1, mixed: 1, failed: 3, unknown: 2 }, hitRate: 20, lowHitRate: true });

  it("suggests a review only on the low rule, listed first, with the existing Kaldır button", () => {
    const html = render([good, low], true);
    expect(html.match(/Öneri: bu kuralın isabeti düşük/g)).toHaveLength(1);
    expect(html.indexOf("zayıf")).toBeLessThan(html.indexOf("iyi"));
    expect(html).toContain("İsabet: %20 (bilinen 5 sonuç)");
    expect(html.match(/>Kaldır<\/button>/g)).toHaveLength(2);
  });

  it("a device that may not manage rules sees the suggestion without a button", () => {
    const html = render([low], false);
    expect(html).toContain("Öneri: bu kuralın isabeti düşük");
    expect(html).not.toContain(">Kaldır</button>");
  });
});
