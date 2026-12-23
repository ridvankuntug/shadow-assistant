/**
 * "Zamanlanmış işler" in the settings (T72.3, docs/19 D11): frame parsing, the request flow in the
 * reducer, the texts and the rendered section.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { initialState, jobsAvailable, reducer, type AssistantState, type JobsView } from "../assistant/state.ts";
import { parseServerMessage, type JobItem, type ServerMessage } from "../protocol/types.ts";
import { JobsSection } from "./JobsSection.tsx";
import { isJobTime, jobLastText, jobsErrorText, JOB_NO_OFFICE_DAY, JOBS_CANNOT_MANAGE, notificationSourceText } from "./strings.ts";

const job = (o: Partial<JobItem> = {}): JobItem => ({ jobId: "evening-check", title: "Akşam kontrolü", hint: "Açıklama", enabled: false, time: "23:00", ...o });
const view = (o: Partial<JobsView> = {}): JobsView => ({ ...initialState.jobs, status: "ready", items: [job()], canManage: true, ...o });

describe("parseServerMessage: jobs", () => {
  it("keeps valid jobs with known fields only; a malformed `last` is dropped, a malformed job too", () => {
    const last = { day: "2026-12-22", outcome: "done", note: "1 açık" };
    const raw = { type: "jobs", id: "j1", canManage: true, items: [{ ...job(), last, x: 1 }, { ...job(), last: { day: 5 } }, { ...job(), enabled: 1 }, { ...job(), jobId: "" }, "junk"] };
    expect(parseServerMessage(JSON.stringify(raw))).toEqual({ type: "jobs", id: "j1", canManage: true, items: [job({ last }), job()] });
    for (const broken of [{ ...raw, id: 1 }, { ...raw, canManage: "yes" }, { ...raw, items: {} }]) expect(parseServerMessage(JSON.stringify(broken))).toBeNull();
  });

  it("office days (T84.1): kept when valid; malformed, or from an older Core, the job has one time", () => {
    const parse = (office: unknown) => {
      const m = parseServerMessage(JSON.stringify({ type: "jobs", id: "j1", canManage: true, items: [{ ...job(), office }] }));
      return m?.type === "jobs" ? m.items : null;
    };
    const office = { time: "07:45", days: [1, 3, 5] };
    expect(parse({ ...office, x: 1 })).toEqual([job({ office })]);
    expect(parse({ time: "07:45", days: [] })).toEqual([job({ office: { time: "07:45", days: [] } })]);
    for (const bad of [undefined, null, "x", { time: "07:45" }, { days: [1] }, { time: "07:45", days: [0] }, { time: "07:45", days: ["1"] }]) expect(parse(bad)).toEqual([job()]);
  });
});

describe("jobs in the reducer", () => {
  const srv = (msg: ServerMessage) => ({ type: "server", msg }) as const;
  const run = (actions: Parameters<typeof reducer>[1][], s: AssistantState = initialState) => actions.reduce(reducer, s);
  const frame = (id: string, items = [job()]): ServerMessage => ({ type: "jobs", id, canManage: true, items });

  it("only the answer to the request in flight counts; an error keeps the items and stays out of the chat", () => {
    let s = run([{ type: "jobs_requested", id: "j1" }, srv(frame("other"))]);
    expect(s.jobs.status).toBe("loading");
    s = run([srv(frame("j1"))], s);
    expect(s.jobs).toMatchObject({ status: "ready", items: [job()], canManage: true, acting: null });
    s = run([{ type: "jobs_requested", id: "j2", acting: { jobId: "evening-check", enabled: true } }, srv({ type: "error", id: "j2", code: "not_allowed", message: "x" })], s);
    expect(s.jobs).toMatchObject({ status: "error", errorCode: "not_allowed", acting: null, items: [job()] });
    expect(s.notice).toBeNull();
  });

  it("closing the settings abandons the request: its late error is dropped", () => {
    const s = run([{ type: "jobs_requested", id: "j1" }, { type: "jobs_closed" }, srv({ type: "error", id: "j1", code: "internal", message: "x" })]);
    expect(s.jobs).toMatchObject({ status: "idle", requestId: null });
    expect(s.notice).toBeNull();
    expect(run([{ type: "jobs_requested", id: "j1" }, { type: "jobs_timeout", id: "j1" }]).jobs.errorCode).toBe("timeout");
    expect(jobsAvailable(initialState)).toBe(false);
  });
});

describe("texts", () => {
  it("last run", () => {
    expect(jobLastText(undefined)).toBeUndefined();
    expect(jobLastText({ day: "2026-12-22", outcome: "done", note: "12 ışık, 3 kapı/pencere; 1 açık" })).toBe("Son çalışma: 22.12, 12 ışık, 3 kapı/pencere; 1 açık");
    expect(jobLastText({ day: "2026-12-22", outcome: "suppressed", note: "1 açık" })).toBe("Son çalışma: 22.12, Kart gizli, 1 açık");
    expect(jobLastText({ day: "2026-12-22", outcome: "failed", note: "Ev durumu okunamadı." })).toBe("Son çalışma: 22.12, yapılamadı, Ev durumu okunamadı.");
    expect(jobLastText({ day: "2026-12-22", outcome: "toString" })).toBe("Son çalışma: 22.12");
  });
  it("times, errors and the inbox source", () => {
    expect(["00:00", "23:59"].every(isJobTime)).toBe(true);
    expect(["", "24:00", "9:00", "23:00:00"].some(isJobTime)).toBe(false);
    expect(jobsErrorText("not_allowed")).toContain("değiştiremez");
    expect(notificationSourceText("job")).toBe("Zamanlanmış iş");
  });
});

describe("JobsSection", () => {
  const html = (jobs: JobsView, connected = true) => renderToStaticMarkup(createElement(JobsSection, { jobs, connected, onSet: () => {}, onRetry: () => {} }));

  it("a switch and a time per job, with its last run", () => {
    const out = html(view({ items: [job({ enabled: true, last: { day: "2026-12-22", outcome: "clear", note: "hepsi kapalı" } }), job({ jobId: "x", title: "Yeni iş" })] }));
    expect(out.match(/role="switch"/g)).toHaveLength(2);
    expect(out.match(/checked=""/g)).toHaveLength(1);
    expect(out).toContain('aria-label="Akşam kontrolü saati"');
    expect(out).toContain('value="23:00"');
    expect(out).toContain("Son çalışma: 22.12, hepsi kapalı");
    expect(out).toContain("Yeni iş");
    expect(out).not.toContain("disabled");
    expect(out).not.toContain("Saati kaydet");
  });

  it("disabled with a hint without canManage; disabled offline and while a change is sent", () => {
    expect(html(view({ canManage: false }))).toContain(JOBS_CANNOT_MANAGE);
    for (const out of [html(view({ canManage: false })), html(view(), false), html(view({ status: "loading", acting: { jobId: "evening-check", enabled: true } }))]) {
      expect(out.match(/disabled=""/g)).toHaveLength(2);
    }
    // The change being sent is shown at once.
    expect(html(view({ status: "loading", acting: { jobId: "evening-check", enabled: true } }))).toContain('checked=""');
  });

  it("office days: a box per weekday and two times; a job without them looks as before", () => {
    const office = { time: "07:45", days: [1, 3, 5] };
    const out = html(view({ items: [job({ jobId: "m", title: "Sabah özeti", time: "09:00", office })] }));
    expect(out.match(/type="checkbox"/g)).toHaveLength(8);
    expect(out.match(/checked=""/g)).toHaveLength(3);
    expect(out).toMatch(/checked=""\/><span>Çar<\/span>/);
    expect(out).toContain('aria-label="Sabah özeti: Ofis günü saati"');
    expect(out).toContain('value="07:45"');
    expect(out).toContain('aria-label="Sabah özeti: Diğer günlerin saati"');
    expect(out).toContain('value="09:00"');
    expect(out).not.toContain(JOB_NO_OFFICE_DAY);
    expect(out).not.toContain("Kaydet");
    expect(html(view({ items: [job({ office: { time: "07:45", days: [] } })] }))).toContain(JOB_NO_OFFICE_DAY);
    expect(html(view())).not.toContain("Ofis");
  });

  it("an error is shown under the kept jobs, with a retry", () => {
    const out = html(view({ status: "error", errorCode: "internal" }));
    expect(out).toContain("Akşam kontrolü");
    expect(out).toContain(jobsErrorText("internal"));
    expect(out).toContain("Yenile");
  });
});
