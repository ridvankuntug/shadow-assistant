import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WakewordModel } from "../protocol/types.ts";
import { READY_TIMEOUT_MS, wakeEngine, WakeEngine, type FromWorker, type ToWorker } from "./engine.ts";
import type { ModelParts } from "./modelParts.ts";

const PARTS = { info: { version: "1" } } as ModelParts;

function setup() {
  const sent: ToWorker[] = [];
  const worker = {
    postMessage: vi.fn((m: ToWorker) => void sent.push(m)),
    terminate: vi.fn(),
    onmessage: null as ((e: MessageEvent) => void) | null,
    onerror: null as (() => void) | null,
    onmessageerror: null as (() => void) | null,
  };
  const engine = new WakeEngine(PARTS, worker as unknown as ConstructorParameters<typeof WakeEngine>[1]);
  const failed = vi.fn();
  const listen = () => engine.listen({ head: null, withCommand: true, onEvent: () => {}, onFailed: failed });
  return { engine, worker, sent, failed, listen, say: (data: FromWorker) => worker.onmessage?.({ data } as MessageEvent) };
}

describe("WakeEngine", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("gives the thread its model first", () => {
    const t = setup();
    t.listen();
    expect(t.sent.map((m) => m.type)).toEqual(["model", "listen"]);
  });

  it("one engine per model: the same for everybody, a new one for another model or after a failure", async () => {
    const made: ReturnType<typeof setup>[] = [];
    const load = vi.fn(async (info: WakewordModel) => ({ info }) as ModelParts);
    const get = (version: string) =>
      wakeEngine({ version } as WakewordModel, load, () => {
        made.push(setup());
        return made[made.length - 1].engine;
      });
    const [a, b] = await Promise.all([get("1"), get("1")]);
    expect(a).toBe(b);
    expect(await get("1")).toBe(a);
    expect(made).toHaveLength(1);
    const c = await get("2");
    expect([a.dead, c.dead, made[0].worker.terminate.mock.calls.length]).toEqual([true, false, 1]);
    made[1].worker.onerror?.();
    expect(await get("2")).not.toBe(c);
    load.mockRejectedValueOnce(new Error("not_connected"));
    await expect(get("3")).rejects.toThrow("not_connected");
    expect(made[2].engine.dead).toBe(false);
  });

  it("is ready when the thread listens to this session", async () => {
    const t = setup();
    t.listen();
    const { ready } = t.listen();
    let done = false;
    void ready.then(() => (done = true));
    t.say({ type: "ready", session: 1 }); // the one before
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    t.say({ type: "ready", session: 2 });
    await expect(ready).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    expect(t.engine.dead).toBe(false);
  });

  for (const [name, breakIt] of [
    ["a thread that does not start", (t: ReturnType<typeof setup>) => t.worker.onerror?.()],
    ["models that do not load", (t: ReturnType<typeof setup>) => t.say({ type: "failed", message: "404" })],
    ["a thread that says nothing", () => vi.advanceTimersByTime(READY_TIMEOUT_MS)],
  ] as const) {
    it(`${name}: everybody waiting is told, and it is not used again`, async () => {
      const t = setup();
      const asked = t.engine.known(["a"]);
      const { ready } = t.listen();
      const results = Promise.allSettled([asked, ready]);
      breakIt(t);
      expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected"]);
      expect(t.failed).toHaveBeenCalledTimes(1);
      expect(t.worker.terminate).toHaveBeenCalledTimes(1);
      expect(t.engine.dead).toBe(true);
      await expect(t.engine.known([])).rejects.toThrow();
      await expect(t.listen().ready).rejects.toThrow();
    });
  }

  it("stopped before it was ready: nothing stays waiting", async () => {
    const t = setup();
    const l = t.listen();
    l.stop();
    await expect(l.ready).rejects.toThrow("stopped");
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    expect(t.engine.dead).toBe(false);
  });
});
