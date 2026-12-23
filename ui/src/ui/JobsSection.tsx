import { useState } from "react";
import { sameOfficeDays, type JobsView } from "../assistant/state.ts";
import type { JobItem, JobOfficeDays } from "../protocol/types.ts";
import {
  isJobTime,
  jobLastText,
  jobsErrorText,
  JOB_NO_OFFICE_DAY,
  JOB_OFFICE_DAYS,
  JOB_OFFICE_TIME,
  JOB_OTHER_TIME,
  JOBS_CANNOT_MANAGE,
  JOBS_INTRO,
  JOBS_TITLE,
  WEEKDAYS,
} from "./strings.ts";

type Props = {
  jobs: JobsView;
  connected: boolean;
  /** Always both values (docs/02 *Scheduled jobs*); `office` for a job that can have office days. */
  onSet: (jobId: string, enabled: boolean, time: string, office?: JobOfficeDays) => void;
  onRetry: () => void;
};

/**
 * "Zamanlanmış işler" in the settings (docs/19 D11): one row per job of the Core with its switch,
 * its time and its last run. Titles and hints come from the Core. A new time is sent with "Saati
 * kaydet" (a time field reports every half-typed value) or with the switch. A job with `office` (T84.1)
 * also has its weekdays and a second time, all sent together with "Kaydet". Without `canManage`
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
  /** What is being edited; null = the Core's values. */
  const [draft, setDraft] = useState<{ time: string; office?: JobOfficeDays } | null>(null);
  const core = JSON.stringify([job.time, job.office]);
  const [seenCore, setSeenCore] = useState(core);
  if (core !== seenCore) {
    // Adjusted during render: saved here or changed on another device, the edit is over (an old one must not go back later).
    setSeenCore(core);
    setDraft(null);
  }
  const { time, office } = draft ?? job;
  const valid = isJobTime(time) && (!office || isJobTime(office.time));
  const changed = time !== job.time || (office !== undefined && job.office !== undefined && !sameOfficeDays(office, job.office));
  const last = jobLastText(job.last);
  const timeField = (label: string, value: string, onTime: (time: string) => void) => (
    <input type="time" className="job-time" aria-label={label} value={value} disabled={disabled} onChange={(e) => onTime(e.target.value)} />
  );
  const save = valid && changed && (
    <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => onSet(job.jobId, job.enabled, time, office)}>
      {office ? "Kaydet" : "Saati kaydet"}
    </button>
  );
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
            onChange={(e) => (valid ? onSet(job.jobId, e.target.checked, time, office) : onSet(job.jobId, e.target.checked, job.time, job.office))}
          />
          <span>{job.title}</span>
        </label>
        {!office && timeField(`${job.title} saati`, time, (t) => setDraft({ time: t }))}
        {!office && save}
      </div>
      <p className="hint">{job.hint}</p>
      {office && (
        <>
          <fieldset className="job-days" disabled={disabled}>
            <legend>{JOB_OFFICE_DAYS}</legend>
            {WEEKDAYS.map((name, i) => {
              const day = i + 1;
              const marked = office.days.includes(day);
              return (
                <label key={name}>
                  <input
                    type="checkbox"
                    checked={marked}
                    onChange={() => setDraft({ time, office: { ...office, days: marked ? office.days.filter((d) => d !== day) : [...office.days, day].sort() } })}
                  />
                  <span>{name}</span>
                </label>
              );
            })}
          </fieldset>
          <div className="job-when">
            <span>{JOB_OFFICE_TIME}</span>
            {timeField(`${job.title}: ${JOB_OFFICE_TIME}`, office.time, (t) => setDraft({ time, office: { ...office, time: t } }))}
          </div>
          <div className="job-when">
            <span>{JOB_OTHER_TIME}</span>
            {timeField(`${job.title}: ${JOB_OTHER_TIME}`, time, (t) => setDraft({ time: t, office }))}
          </div>
          {office.days.length === 0 && <p className="hint">{JOB_NO_OFFICE_DAY}</p>}
          {save}
        </>
      )}
      {last && <p className="hint">{last}</p>}
    </div>
  );
}
