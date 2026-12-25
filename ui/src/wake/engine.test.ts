import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READY_TIMEOUT_MS, WakeEngine, type FromWorker, type ToWorker } from "./engine.ts";

function setup() {
  const sent: ToWorker[] = [];
  const worker = {
    postMessage: vi.fn((m: ToWorker) => void sent.push(m)),
    terminate: vi.fn(),
    onmessage: null as ((e: MessageEvent) => void) | null,
    onerror: null as (() => void) | null,
    onmessageerror: null as (() => void) | null,
  };
  const engine = new WakeEngine(worker as unknown as ConstructorParameters<typeof WakeEngine>[0]);
  const failed = vi.fn();
  const listen = () => engine.listen({ head: null, withCommand: true, onEvent: () => {}, onFailed: failed });
  return { engine, worker, sent, failed, listen, say: (data: FromWorker) => worker.onmessage?.({ data } as MessageEvent) };
}

describe("WakeEngine", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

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
