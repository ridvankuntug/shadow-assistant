/** "Sağlık" in the settings (T101, docs/21 D6, D7): frame parsing, the reducer, the texts and the rendered section. */
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { initialState, reducer, type AssistantState, type HealthView } from "../assistant/state.ts";
import type { HealthAccess, HealthStatus } from "../platform/types.ts";
import { parseServerMessage, type HealthItem, type ServerMessage } from "../protocol/types.ts";
import { HealthRow, HealthSection } from "./HealthSection.tsx";
import { HEALTH_CANNOT_MANAGE, HEALTH_DELETE, HEALTH_NEVER, HEALTH_PHONE, healthErrorText, healthLastText, healthMissingText, healthSyncErrorText } from "./strings.ts";

const item = (o: Partial<HealthItem> = {}): HealthItem => ({ typeId: "steps", label: "Adım", group: "Hareket", enabled: true, ...o });
const sleep = item({ typeId: "sleep", label: "Uyku", group: "Uyku ve zihin", enabled: false });
const view = (o: Partial<HealthView> = {}): HealthView => ({ ...initialState.health, status: "ready", items: [item(), sleep], canManage: true, ...o });

describe("parseServerMessage: health", () => {
  it("keeps valid types with known fields only; a malformed `last` or `sync` is dropped", () => {
    const raw = { type: "health", id: "h1", canManage: true, items: [{ ...item(), last: "2026-01-02", x: 1 }, { ...sleep, last: "x" }, { ...item(), enabled: 1 }, { ...item(), typeId: "" }, "junk"], sync: { at: "x" } };
    expect(parseServerMessage(JSON.stringify(raw))).toEqual({ type: "health", id: "h1", canManage: true, items: [item({ last: "2026-01-02" }), sleep] });
    for (const broken of [{ ...raw, id: 1 }, { ...raw, canManage: "yes" }, { ...raw, items: {} }]) expect(parseServerMessage(JSON.stringify(broken))).toBeNull();
  });
});

describe("health in the reducer", () => {
  const srv = (msg: ServerMessage) => ({ type: "server", msg }) as const;
  const run = (actions: Parameters<typeof reducer>[1][], s: AssistantState = initialState) => actions.reduce(reducer, s);

  it("the list and the last sync follow the Core's answer; a failed change belongs to its row", () => {
    const sync = { at: 1760000000000, device: "phone", backfill: true };
    let s = run([{ type: "health_requested", id: "h1" }, srv({ type: "health", id: "other", canManage: true, items: [] })]);
    expect(s.health.status).toBe("loading");
    s = run([srv({ type: "health", id: "h1", canManage: true, items: [item({ last: "2026-01-02" })], sync })], s);
    expect(s.health).toMatchObject({ status: "ready", canManage: true, sync });
    s = run([{ type: "health_requested", id: "h2", acting: { typeId: "steps", to: "deleted" } }, srv({ type: "error", id: "h2", code: "internal", message: "x" })], s);
    expect(s.health).toMatchObject({ status: "error", errorCode: "internal", errorTypeId: "steps", acting: null, items: [item({ last: "2026-01-02" })] });
    expect(s.notice).toBeNull();
    s = run([{ type: "health_requested", id: "h3", acting: { typeId: "steps", to: "deleted" } }, srv({ type: "health", id: "h3", canManage: true, items: [item()] })], s);
    expect(s.health).toMatchObject({ status: "ready", errorTypeId: null, items: [item()], sync: null });
  });
});

describe("texts", () => {
  it("the last day: with its year only when it is not this one", () => {
    const now = new Date(2026, 5, 1);
    expect(healthLastText(undefined, now)).toBe("veri yok");
    expect(healthLastText("2026-12-28", now)).toBe("son: 28.12");
    expect(healthLastText("2024-12-28", now)).toBe("son: 28.12.2024");
  });
});

describe("HealthSection", () => {
  const access = (status: HealthStatus | null): HealthAccess => ({ status: () => status, request: () => {}, openSettings: () => {}, sync: () => {}, onChange: () => () => {} });
  const html = (health: HealthView, phone?: HealthAccess | "old_app", connected = true) =>
    renderToStaticMarkup(createElement(HealthSection, { health, connected, phone, onSet: () => {}, onDelete: () => {}, onRefresh: () => {} })).replaceAll("&#x27;", "'");
  const status = { supported: true, known: ["steps", "exercise_route"], granted: ["steps", "exercise_route"], background: true, history: true, syncing: false, lastOk: null, error: null } as const;
  const on = (o: Partial<Extract<HealthStatus, { supported: true }>> = {}) => access({ ...status, known: [...status.known], granted: [...status.granted], ...o });

  it("closed groups in the Core's order, a switch and a delete button per type; no phone part in a browser", () => {
    const out = html(view({ items: [item({ last: "2020-01-02" }), item({ typeId: "distance", label: "Mesafe" }), sleep] }));
    expect(out.match(/<summary>[^<]*/g)).toEqual(["<summary>Hareket", "<summary>Uyku ve zihin"]);
    expect(out).not.toContain("<details open");
    expect(out.match(/role="switch"/g)).toHaveLength(3);
    expect(out.match(/checked=""/g)).toHaveLength(2);
    expect(out.match(/>Geçmişi sil</g)).toHaveLength(3);
    expect(out).toContain("son: 02.01.2020");
    expect(out).toContain(HEALTH_NEVER);
    expect(out).not.toContain(HEALTH_DELETE.question);
    for (const text of Object.values(HEALTH_PHONE)) expect(out).not.toContain(text);
  });

  it("the last sync and the history still being read", () => {
    const at = view({ sync: { at: 1760000000000, device: "phone", backfill: true } });
    expect(html(at)).toContain("Son veri: ");
    expect(html(at)).toContain("Geçmiş aktarılıyor…");
    expect(html(view({ sync: { at: 1760000000000, device: "phone", backfill: false } }))).not.toContain("aktarılıyor");
  });

  it("disabled with a hint without canManage; disabled offline and while a change is sent, which is shown at once", () => {
    expect(html(view({ canManage: false }))).toContain(HEALTH_CANNOT_MANAGE);
    const sending = html(view({ status: "loading", acting: { typeId: "sleep", to: "on" } }));
    for (const out of [html(view({ canManage: false })), html(view(), undefined, false), sending]) expect(out.match(/disabled=""/g)).toHaveLength(4);
    expect(sending.match(/checked=""/g)).toHaveLength(2);
    expect(html(view({ status: "loading", acting: { typeId: "sleep", to: "deleted" } }))).toContain(HEALTH_DELETE.acting);
  });

  it("a failed change is said in its row, a failed list once under the section", () => {
    const row = html(view({ status: "error", errorCode: "internal", errorTypeId: "steps" }));
    expect(row.split(healthErrorText("internal"))).toHaveLength(2);
    expect(row.indexOf(healthErrorText("internal"))).toBeLessThan(row.indexOf("Uyku"));
    const list = html(view({ status: "error", errorCode: "timeout" }));
    expect(list.split(healthErrorText("timeout"))).toHaveLength(2);
    expect(list).toContain("Yenile");
  });

  it("on the phone: an old app, an unsupported phone, an unusable answer", () => {
    expect(html(view(), "old_app")).toContain(HEALTH_PHONE.oldApp);
    const old = html(view(), access({ supported: false }));
    expect(old).toContain(HEALTH_PHONE.unsupported);
    expect(old).not.toContain(HEALTH_PHONE.sync);
    expect(old).not.toContain(HEALTH_PHONE.typeMissing);
    expect(html(view(), access(null))).toContain(HEALTH_PHONE.unreadable);
  });

  it("missing permissions: counted without the route, which has its own hint", () => {
    const all = html(view(), on());
    expect(all).not.toContain("izin yok");
    expect(all).not.toContain(HEALTH_PHONE.allow);
    expect(all).toContain(HEALTH_PHONE.sync);
    // "sleep" is not on this phone.
    expect(all.split(HEALTH_PHONE.typeMissing)).toHaveLength(2);

    const none = html(view(), on({ known: ["steps", "exercise", "exercise_route"], granted: [], background: false, history: false }));
    for (const text of [healthMissingText(2), HEALTH_PHONE.background, HEALTH_PHONE.history, HEALTH_PHONE.routes, HEALTH_PHONE.allow]) expect(none).toContain(text);

    const route = html(view(), on({ granted: ["steps"] }));
    expect(route).toContain(HEALTH_PHONE.routes);
    expect(route).toContain(HEALTH_PHONE.settings);
    expect(route).not.toContain("veri türü için izin yok");
    expect(route).not.toContain(HEALTH_PHONE.allow);
  });

  it("no sync before a permission is given", () => {
    const button = `disabled="">${HEALTH_PHONE.sync}<`;
    expect(html(view(), on({ granted: [] }))).toContain(button);
    expect(html(view(), on({ granted: ["steps"] }))).not.toContain(button);
  });

  it("the last good sync and a newer error stand side by side; a running sync cannot be started again", () => {
    const both = html(view(), on({ lastOk: 1760000000000, error: "hc" }));
    expect(both).toContain("Son eşitleme: ");
    expect(both).toContain(healthSyncErrorText("hc"));
    expect(html(view(), on({ syncing: true }))).toContain(`disabled="">${HEALTH_PHONE.syncing}`);
  });
});

describe("HealthRow: deleting", () => {
  type Press = { onClick?: () => void; children?: ReactNode; disabled?: boolean };
  const buttons = (node: ReactNode): Press[] => {
    if (Array.isArray(node)) return node.flatMap(buttons);
    if (!isValidElement<Press>(node)) return [];
    return [...(node.type === "button" ? [node.props] : []), ...buttons(node.props.children)];
  };
  const setup = (confirming: boolean, disabled = false) => {
    const onDelete = vi.fn();
    const onConfirm = vi.fn();
    const found = buttons(HealthRow({ item: sleep, disabled, acting: null, missing: false, confirming, onConfirm, onSet: () => {}, onDelete }));
    return { onDelete, onConfirm, found, press: (text: string) => found.find((b) => b.children === text)?.onClick?.() };
  };

  it("\"Geçmişi sil\" only asks; \"Vazgeç\" deletes nothing; \"Sil\" deletes this type once", () => {
    const first = setup(false);
    expect(first.found).toHaveLength(1);
    first.press(HEALTH_DELETE.button);
    expect(first.onConfirm).toHaveBeenCalledWith(true);
    expect(first.onDelete).not.toHaveBeenCalled();

    const no = setup(true);
    no.press(HEALTH_DELETE.cancel);
    expect(no.onDelete).not.toHaveBeenCalled();
    expect(no.onConfirm).toHaveBeenCalledWith(false);

    const yes = setup(true);
    yes.press(HEALTH_DELETE.yes);
    expect(yes.onDelete.mock.calls).toEqual([["sleep"]]);
    expect(setup(true, true).found.find((b) => b.children === HEALTH_DELETE.yes)?.disabled).toBe(true);
  });
});
