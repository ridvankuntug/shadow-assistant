/** The notice that the PC's old speech containers did not stop (T97.3, docs/09 (e)): over a real store and center. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SuppressionStore } from "../src/notification-suppressions.js";
import { NotificationStore } from "../src/notifications.js";
import { PcStateTracker, type PcDesktopState } from "../src/pc-state.js";
import { SPEECH_CONTAINERS_NOTIFICATION as NOTICE, SpeechContainersProducer } from "../src/pc/speech-containers-producer.js";
import { NotificationCenter } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-containers-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const quiet = { info: () => {}, warn: () => {} };

function setup(o: { dir?: string } = {}) {
  const dir = o.dir ?? join(base, `d${++n}`);
  const store = new NotificationStore({ dir, coalesceMs: 0 });
  const center = new NotificationCenter({ store, logger: quiet, suppressions: new SuppressionStore({ dir }) });
  const state = new PcStateTracker();
  const h = {
    dir,
    state,
    down: false,
    raises: 0,
    timer: undefined as (() => void) | undefined,
    item: async () => (await store.list()).find((i) => i.source === NOTICE.source && i.key === NOTICE.key),
    act: async (action: "read" | "delete" | "suppress") => center.act("phone", (await h.item())!.id, action),
    pc: async (pc: Partial<PcDesktopState>) => {
      state.report({ session: "active", tray: true, pc: { locked: false, fullscreen: false, gameMode: true, ...pc } });
      await producer.idle();
    },
  };
  const producer = new SpeechContainersProducer({
    state,
    notifications: {
      raise: async (i) => (h.raises++, h.down ? { ok: false, reason: "unavailable" } : center.raise(i)),
      resolve: async (s, k) => {
        if (h.down) throw new Error("unavailable");
        return center.resolve(s, k);
      },
      list: () => store.list(),
    },
    logger: quiet,
    timers: { set: (fn) => (h.timer = fn), clear: () => (h.timer = undefined) },
  });
  producer.start();
  return Object.assign(h, { producer });
}

test("a failure is raised once, also over a tray restart, a lost connection and the user's delete", async () => {
  const h = setup();
  await h.pc({});
  assert.equal(await h.item(), undefined);
  await h.pc({ speechContainersLeft: true });
  const item = await h.item();
  assert.deepEqual([item?.title, item?.body, item?.urgency, item?.raised], [NOTICE.title, NOTICE.body, "normal", 1]);
  await h.pc({ speechContainersLeft: true, locked: true });
  await h.pc({}); // the tray started again and tries
  h.state.disconnected();
  await h.producer.idle();
  assert.ok(await h.item());
  await h.pc({ speechContainersLeft: true });
  await h.act("delete");
  await h.pc({});
  await h.pc({ speechContainersLeft: true });
  assert.equal(await h.item(), undefined);
  assert.equal(h.raises, 1);
});

test("stopped containers or game mode off resolve it, and the next failure is new", async () => {
  const h = setup();
  for (const end of [{ speechContainersLeft: false }, { gameMode: false }]) {
    await h.pc({ speechContainersLeft: true });
    assert.ok(await h.item());
    await h.pc(end);
    assert.equal(await h.item(), undefined);
  }
  assert.equal(h.raises, 2);
});

test("'Tekrar gösterme' holds for this failure and ends with it", async () => {
  const h = setup();
  await h.pc({ speechContainersLeft: true });
  await h.act("suppress");
  await h.pc({});
  await h.pc({ speechContainersLeft: true });
  assert.equal(await h.item(), undefined);
  await h.pc({ gameMode: false });
  await h.pc({ speechContainersLeft: true });
  assert.ok(await h.item());
});

test("a Core restart adopts the item without a new alert, and resolves one that is over", async () => {
  const h = setup();
  await h.pc({ speechContainersLeft: true });
  await h.act("read");
  await h.producer.close();

  const again = setup({ dir: h.dir });
  await again.pc({ speechContainersLeft: true });
  assert.equal(again.raises, 0);
  assert.ok((await again.item())?.readAt);
  await again.producer.close();

  const over = setup({ dir: h.dir });
  assert.ok(await over.item()); // the PC has not said anything yet
  await over.pc({ gameMode: false });
  assert.equal(await over.item(), undefined);
});

test("a failed store call is tried again; after close nothing is", async () => {
  const h = setup();
  h.down = true;
  await h.pc({ speechContainersLeft: true });
  assert.equal(await h.item(), undefined);
  h.down = false;
  h.timer!();
  await h.producer.idle();
  assert.ok(await h.item());
  h.down = true;
  await h.pc({ gameMode: false });
  assert.ok(h.timer);
  await h.producer.close();
  assert.equal(h.timer, undefined);
  h.down = false;
  await h.pc({ speechContainersLeft: false });
  assert.ok(await h.item());
});
