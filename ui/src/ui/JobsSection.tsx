import { useState } from "react";
import type { JobsView } from "../assistant/state.ts";
import type { JobItem } from "../protocol/types.ts";
import { isJobTime, jobLastText, jobsErrorText, JOBS_CANNOT_MANAGE, JOBS_INTRO, JOBS_TITLE } from "./strings.ts";

type Props = {
  jobs: JobsView;
  connected: boolean;
  /** Always both values (docs/02 *Scheduled jobs*). */
  onSet: (jobId: string, enabled: boolean, time: string) => void;
  onRetry: () => void;
};

/**
 * "Zamanlanmış işler" in the settings (docs/19 D11): one row per job of the Core with its switch,
 * its time and its last run. Titles and hints come from the Core. A new time is sent with "Saati
 * kaydet" (a time field reports every half-typed value) or with the switch. Without `canManage`
 * everything is disabled and a hint says so. The caller renders it only with the Core feature `jobs`.
 */
export function JobsSection({ jobs, connected, onSet, onRetry }: Props) {
  const busy = jobs.status === "loading";
  const items = jobs.items ?? [];
  return (
    <section className="field" aria-label={JOBS_TITLE}>
      <span className="field-label">{JOBS_TITLE}</span>
      <p className="hint">{JOBS_INTRO}</p>
      {items.length > 0 && !jobs.canManage && <p className="hint">{JOBS_CANNOT_MANAGE}</p>}
      {items.map((j) => (
        <JobRow key={j.jobId} job={j} disabled={!connected || busy || !jobs.canManage} sending={jobs.acting?.jobId === j.jobId ? jobs.acting : null} onSet={onSet} />
      ))}
      {busy && jobs.items === null && (
        <p className="hint" role="status">
          Yükleniyor…
        </p>
      )}
      {jobs.status === "error" && jobs.errorCode && (
        <>
          <p className="hint memory-error" role="alert">
            {jobsErrorText(jobs.errorCode, jobs.errorMessage)}
          </p>
          <button type="button" className="btn btn-ghost" disabled={!connected} onClick={onRetry}>
            Yenile
          </button>
        </>
      )}
    </section>
  );
}

function JobRow({ job, disabled, sending, onSet }: { job: JobItem; disabled: boolean; sending: JobsView["acting"]; onSet: Props["onSet"] }) {
  /** The time being edited; null = the Core's. */
  const [draft, setDraft] = useState<string | null>(null);
  const [coreTime, setCoreTime] = useState(job.time);
  if (job.time !== coreTime) {
    // Adjusted during render: saved here or changed on another device, the edit is over (an old one must not go back later).
    setCoreTime(job.time);
    setDraft(null);
  }
  const time = draft ?? job.time;
  const valid = isJobTime(time);
  const last = jobLastText(job.last);
  return (
    <div className="job-row">
      <div className="job-head">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            // The switch being sent shows its new value until the Core answers.
            checked={sending ? sending.enabled : job.enabled}
            disabled={disabled}
            onChange={(e) => onSet(job.jobId, e.target.checked, valid ? time : job.time)}
          />
          <span>{job.title}</span>
        </label>
        <input
          type="time"
          className="job-time"
          aria-label={`${job.title} saati`}
          value={time}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
        />
        {valid && time !== job.time && (
          <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => onSet(job.jobId, job.enabled, time)}>
            Saati kaydet
          </button>
        )}
      </div>
      <p className="hint">{job.hint}</p>
      {last && <p className="hint">{last}</p>}
    </div>
  );
}
