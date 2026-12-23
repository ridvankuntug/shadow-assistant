/** The suggestions card (T76.1, docs/19 D13): over a real store, center and Development tab. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DECISION_SOURCE, DecisionProducer, SUGGESTIONS_KEY, SUGGESTIONS_TITLE, waitingIds } from "../src/decision-producer.js";
import { SuppressionStore } from "../src/notification-suppressions.js";
import { NotificationStore } from "../src/notifications.js";
import type { DevItem } from "../src/protocol.js";
import { startNotificationProducers } from "../src/rehearsal.js";
import { DevelopmentTab, NotificationCenter } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-decision-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;

const SECRET = "bahçe lambasını yak";
const item = (itemId: string, over: Partial<DevItem> = {}): DevItem => ({
  itemId,
  type: "rule",
  kind: "learned_rule",
  status: "candidate",
  message: SECRET,
  count: 3,
  firstSeen: "2026-12-01T00:00:00.000Z",
  lastSeen: "2026-12-01T00:00:00.000Z",
  ...over,
});
const ha = (id: string) => item(id, { type: "note", kind: "ha_urgency", status: "open" });
const quiet = { info: () => {}, warn: () => {} };

function setup(o: { dir?: string; start?: boolean } = {}) {
  const dir = o.dir ?? join(base, `d${++n}`);
  const store = new NotificationStore({ dir, coalesceMs: 0 });
  const center = new NotificationCenter({ store, logger: quiet, suppressions: new SuppressionStore({ dir }) });
  const h = {
    dir,
    down: false,
    raises: 0,
    timer: undefined as (() => void) | undefined,
    center,
    card: async () => (await store.list()).find((i) => i.source === DECISION_SOURCE && i.key === SUGGESTIONS_KEY),
    text: async () => (await h.card())?.body,
    act: async (action: "read" | "delete" | "suppress") => center.act("phone", (await h.card())!.id, action),
    view: async (...items: DevItem[]) => {
      producer.view(items);
      await producer.idle();
    },
  };
  const guard = () => {
    if (h.down) throw new Error("unavailable");
  };
  const producer = new DecisionProducer({
    notifications: {
      raise: async (i) => (h.raises++, h.down ? { ok: false, reason: "unavailable" } : center.raise(i)),
      resolve: async (s, k) => (guard(), center.resolve(s, k)),
      list: async () => (guard(), store.list()),
    },
    logger: quiet,
    timers: { set: (fn) => (h.timer = fn), clear: () => (h.timer = undefined) },
  });
  if (o.start !== false) producer.start();
  return Object.assign(h, { producer });
}
const body = (count: number) => `Geliştirme sayfasında kararını bekleyen ${count} öneri var.`;

test("what waits: rule candidates, suspended rules and urgency suggestions; no active rule, no developer note", () => {
  const items = [item("r-1"), item("r-2", { status: "suspended" }), item("r-3", { status: "active" }), ha("h-1"), item("t-1", { type: "note", kind: "new_tool", status: "open" })];
  assert.deepEqual(waitingIds(items), ["r-1", "r-2", "h-1"]);
});

test("a new suggestion raises a normal card with a number and no quoted text; none left removes it", async () => {
  const h = setup();
  await h.view(item("r-1"), ha("h-1"));
  const card = await h.card();
  assert.deepEqual([card?.title, card?.body, card?.spoken, card?.urgency], [SUGGESTIONS_TITLE, body(2), body(2), "normal"]);
  assert.equal(JSON.stringify(card).includes(SECRET), false);
  await h.view(item("r-1", { status: "active" }));
  assert.equal(await h.card(), undefined);
});

test("news makes the card unread again, also at the same count; fewer only changes the number; the same changes nothing", async () => {
  const h = setup();
  await h.view(item("r-1"), item("r-2"));
  await h.act("read");
  await h.view(item("r-2"), item("r-1"));
  assert.equal(h.raises, 1);
  await h.view(item("r-1"));
  let card = await h.card();
  assert.deepEqual([card?.body, card?.readAt !== null], [body(1), true]);
  await h.view(item("r-3"));
  card = await h.card();
  assert.deepEqual([card?.body, card?.readAt, card?.raised], [body(1), null, 2]);
});

test("while the urgency file cannot be read: the card stays with its number, also a \"Tekrar gösterme\"; more rules still raise it", async () => {
  const h = setup();
  await h.view(item("r-1"), ha("h-1"));
  const before = await h.card();
  const again = setup({ dir: h.dir });
  const partial = async (...items: DevItem[]) => {
    again.producer.view(items, false);
    await again.producer.idle();
  };
  await partial();
  await partial(item("r-1"));
  assert.deepEqual([await again.card(), again.raises], [before, 0]);
  await again.view(item("r-1"), ha("h-1"));
  assert.deepEqual([await again.card(), again.raises], [before, 0], "readable again: the same number is no news");
  await partial(item("r-2"));
  assert.equal(again.raises, 0, "the number never goes down");
  await partial(item("r-1"), item("r-2"), item("r-3"));
  assert.deepEqual([await again.text(), again.raises], [body(3), 1]);
  await again.view();
  assert.equal(await again.card(), undefined);

  const s = setup();
  await s.view(ha("h-1"));
  await s.act("suppress");
  const later = setup({ dir: s.dir });
  later.producer.view([], false);
  await later.producer.idle();
  await later.view(ha("h-1"));
  assert.equal(await later.card(), undefined);
});

test("a deleted card is not brought back by a decrease, but by a new suggestion", async () => {
  const h = setup();
  await h.view(item("r-1"), item("r-2"));
  await h.act("delete");
  await h.view(item("r-1"));
  assert.equal(await h.card(), undefined);
  await h.view(item("r-1"), item("r-3"));
  assert.equal(await h.text(), body(2));
});

test("\"Tekrar gösterme\" holds until nothing waits, also across a restart", async () => {
  const h = setup();
  await h.view(item("r-1"));
  await h.act("suppress");
  await h.view(item("r-1"), item("r-2"));
  assert.equal(await h.card(), undefined);
  const again = setup({ dir: h.dir });
  await again.view(item("r-1"), item("r-2"), item("r-3"));
  assert.equal(await again.card(), undefined);
  await again.view();
  await again.view(item("r-4"));
  assert.equal(await again.text(), body(1));
});

test("after a restart: the same number is no news, a higher one is, a lower one only changes the text, none removes the card", async () => {
  const cases: Array<[number, string | undefined, boolean]> = [
    [2, body(2), true],
    [3, body(3), false],
    [1, body(1), true],
    [0, undefined, true],
  ];
  for (const [now, text, read] of cases) {
    const h = setup();
    await h.view(item("r-1"), item("r-2"));
    await h.act("read");
    const again = setup({ dir: h.dir });
    await again.view(...Array.from({ length: now }, (_, i) => item(`r-${i}`)));
    const card = await again.card();
    assert.equal(card?.body, text, `${now}`);
    if (card) assert.equal(card.readAt !== null, read, `${now}`);
  }
});

test("an inbox that cannot be read or written: tried again later with what waits then; close stops it", async () => {
  const h = setup();
  await h.view(item("r-1"));
  h.down = true;
  await h.view();
  assert.equal(await h.text(), body(1));
  await h.view(item("r-1"), item("r-2"));
  h.down = false;
  h.timer?.();
  await h.producer.idle();
  assert.equal(await h.text(), body(2));
  h.down = true;
  await h.view();
  await h.producer.close();
  assert.equal(h.timer, undefined);
  h.down = false;
  await h.view();
  assert.equal(await h.text(), body(2));
});

test("a view during a store call is not lost", async () => {
  const h = setup();
  h.producer.view([item("r-1")]);
  h.producer.view([item("r-1"), item("r-2")]);
  h.producer.view([item("r-3")]);
  await h.producer.idle();
  assert.equal(await h.text(), body(1));
  h.producer.view([]);
  h.producer.view([item("r-3"), item("r-4")]);
  await h.producer.idle();
  assert.equal(await h.text(), body(2));
});

test("rehearsal: the producer is not started, so no view makes a card; a start uses the last view", async () => {
  const h = setup({ start: false });
  startNotificationProducers(true, [h.producer], quiet);
  await h.view(item("r-1"));
  assert.equal(await h.card(), undefined);
  startNotificationProducers(false, [h.producer], quiet);
  await h.producer.idle();
  assert.equal(await h.text(), body(1));
});

test("role dev builds no producer (the wiring in index.ts)", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(index, /const decisions =\s+cfg\.role === "dev"\s+\? undefined\s+: new DecisionProducer\(/);
  assert.equal(index.match(/new DecisionProducer\(/g)?.length, 1);
});

test("the Development tab hands its items over after each view; a throwing listener does not break it", async () => {
  const views: DevItem[][] = [];
  const suggestion = { type: "pn:backup_failed", direction: "urgent" as const, count: 3, firstAt: "2026-12-01T00:00:00.000Z", lastAt: "2026-12-01T00:00:00.000Z" };
  const haUrgency = { suggestions: async () => [suggestion], accept: async () => "ok" as never, dismiss: async () => "ok" as never };
  const tab = new DevelopmentTab({
    haUrgency,
    managers: [],
    logger: quiet,
    onView: (items) => {
      views.push([...items]);
      throw new Error("x");
    },
  });
  assert.equal((await tab.view()).open, 1);
  assert.equal(waitingIds(views[0] ?? []).length, 1);
});

test("the Development tab says when the urgency suggestions could not be read", async () => {
  const seen: boolean[] = [];
  for (const known of [[], undefined]) {
    const haUrgency = { suggestions: async () => known, accept: async () => "ok" as never, dismiss: async () => "ok" as never };
    await new DevelopmentTab({ haUrgency, managers: [], logger: quiet, onView: (_items, complete) => seen.push(complete) }).view();
  }
  assert.deepEqual(seen, [true, false]);
});
