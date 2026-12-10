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
      createElement(DevPanel, { dev, connected: true, onRefresh: () => {}, onAction: () => {}, onClose: () => {} }),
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
      createElement(DevPanel, { dev: { ...dev, items }, connected: true, onRefresh: () => {}, onAction: () => {}, onClose: () => {} }),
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
