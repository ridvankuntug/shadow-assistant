import { useEffect, useRef, useState } from "react";
import type { HealthView } from "../assistant/state.ts";
import type { HealthAccess, HealthStatus } from "../platform/types.ts";
import type { HealthItem } from "../protocol/types.ts";
import {
  formatTime,
  HEALTH_BACKFILL,
  HEALTH_CANNOT_MANAGE,
  HEALTH_DELETE,
  HEALTH_INTRO,
  HEALTH_NEVER,
  HEALTH_PHONE,
  HEALTH_TITLE,
  healthErrorText,
  healthLastText,
  healthMissingText,
  healthSyncErrorText,
} from "./strings.ts";

type Props = {
  health: HealthView;
  connected: boolean;
  /** Health Connect on this phone; "old_app" = the Android app is too old for it; absent = browser or PC. */
  phone?: HealthAccess | "old_app";
  onSet: (typeId: string, enabled: boolean) => void;
  /** Called only by "Sil" in the row's question. */
  onDelete: (typeId: string) => void;
  onRefresh: () => void;
};

/** Allowed only in Health Connect's own settings, so "İzin ver" cannot give it (docs/21 D7). */
const ROUTE = "exercise_route";

/**
 * "Sağlık" in the settings (docs/21 D6): one row per health data type of the Core with its switch,
 * its last day and "Geçmişi sil", which asks in the row first. Labels and groups come from the Core.
 * In the Android app also what the phone may read and its last sync. Without `canManage` the rows are
 * disabled and a hint says so. The caller renders it only with the Core feature `health`.
 */
export function HealthSection({ health, connected, phone, onSet, onDelete, onRefresh }: Props) {
  /** The type whose delete question is shown. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const access = typeof phone === "object" ? phone : undefined;
  const [status, setStatus] = useState<HealthStatus | null>(() => access?.status() ?? null);

  // A finished sync may have brought new days; an error on screen stays until the user acts.
  const syncEnded = useRef(() => {});
  useEffect(() => {
    syncEnded.current = () => {
      if (health.status !== "error") onRefresh();
    };
  });
  const syncing = useRef(status?.supported === true && status.syncing);
  useEffect(
    () =>
      access?.onChange(() => {
        const next = access.status();
        setStatus(next);
        const now = next?.supported === true && next.syncing;
        if (syncing.current && !now) syncEnded.current();
        syncing.current = now;
      }),
    [access],
  );

  const busy = health.status === "loading";
  const items = health.items ?? [];
  const groups: { name: string; items: HealthItem[] }[] = [];
  for (const item of items) {
    if (groups.at(-1)?.name === item.group) groups.at(-1)?.items.push(item);
    else groups.push({ name: item.group, items: [item] });
  }
  const error = health.status === "error" && health.errorCode !== null && (
    <>
      <p className="hint memory-error" role="alert">
        {healthErrorText(health.errorCode, health.errorMessage)}
      </p>
      <button type="button" className="btn btn-ghost" disabled={!connected} onClick={onRefresh}>
        Yenile
      </button>
    </>
  );
  const inRow = items.some((i) => i.typeId === health.errorTypeId);

  return (
    <section className="field" aria-label={HEALTH_TITLE}>
      <span className="field-label">{HEALTH_TITLE}</span>
      <p className="hint">{HEALTH_INTRO}</p>
      {phone === "old_app" && <p className="hint">{HEALTH_PHONE.oldApp}</p>}
      {access && <PhonePart access={access} status={status} />}
      {health.items !== null && (
        <p className="hint">
          {health.sync ? `Son veri: ${formatTime(health.sync.at)}` : HEALTH_NEVER}
          {health.sync?.backfill && ` · ${HEALTH_BACKFILL}`}
        </p>
      )}
      {items.length > 0 && !health.canManage && <p className="hint">{HEALTH_CANNOT_MANAGE}</p>}
      {groups.map((g) => (
        <details key={g.name} className="health-group">
          <summary>{g.name}</summary>
          <ul className="memory-list">
            {g.items.map((item) => (
              <li key={item.typeId} className="memory-entry">
                <HealthRow
                  item={item}
                  disabled={!connected || busy || !health.canManage}
                  acting={health.acting?.typeId === item.typeId ? health.acting.to : null}
                  missing={status?.supported === true && !status.known.includes(item.typeId)}
                  confirming={confirming === item.typeId}
                  onConfirm={(on) => setConfirming(on ? item.typeId : null)}
                  onSet={onSet}
                  onDelete={onDelete}
                />
                {health.errorTypeId === item.typeId && error}
              </li>
            ))}
          </ul>
        </details>
      ))}
      {busy && health.items === null && (
        <p className="hint" role="status">
          Yükleniyor…
        </p>
      )}
      {!inRow && error}
    </section>
  );
}

function PhonePart({ access, status }: { access: HealthAccess; status: HealthStatus | null }) {
  /** Android shows a refused screen only so often; after a request its settings are the other way. */
  const [asked, setAsked] = useState(false);
  if (!status) return <p className="hint">{HEALTH_PHONE.unreadable}</p>;
  if (!status.supported) return <p className="hint">{HEALTH_PHONE.unsupported}</p>;
  const missing = status.known.filter((id) => id !== ROUTE && !status.granted.includes(id)).length;
  const noRoutes = status.known.includes(ROUTE) && !status.granted.includes(ROUTE);
  const canAsk = missing > 0 || !status.background || !status.history;
  return (
    <>
      {missing > 0 && <p className="hint">{healthMissingText(missing)}</p>}
      {!status.background && <p className="hint">{HEALTH_PHONE.background}</p>}
      {!status.history && <p className="hint">{HEALTH_PHONE.history}</p>}
      {noRoutes && <p className="hint">{HEALTH_PHONE.routes}</p>}
      {(canAsk || noRoutes) && (
        <div className="memory-actions">
          {canAsk && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setAsked(true);
                access.request();
              }}
            >
              {HEALTH_PHONE.allow}
            </button>
          )}
          {(asked || noRoutes) && (
            <button type="button" className="btn btn-ghost" onClick={access.openSettings}>
              {HEALTH_PHONE.settings}
            </button>
          )}
        </div>
      )}
      {status.lastOk !== null && <p className="hint">Son eşitleme: {formatTime(status.lastOk)}</p>}
      {status.error && <p className="hint memory-error">{healthSyncErrorText(status.error)}</p>}
      <div className="memory-actions">
        <button type="button" className="btn btn-ghost" disabled={status.syncing || status.granted.length === 0} onClick={access.sync}>
          {status.syncing ? HEALTH_PHONE.syncing : HEALTH_PHONE.sync}
        </button>
      </div>
    </>
  );
}

/** Without state of its own, so a test can press its buttons. */
export function HealthRow({
  item,
  disabled,
  acting,
  missing,
  confirming,
  onConfirm,
  onSet,
  onDelete,
}: {
  item: HealthItem;
  disabled: boolean;
  acting: "on" | "off" | "deleted" | null;
  /** This phone does not have the type. */
  missing: boolean;
  confirming: boolean;
  onConfirm: (on: boolean) => void;
  onSet: Props["onSet"];
  onDelete: Props["onDelete"];
}) {
  const { typeId, label } = item;
  return (
    <>
      <div className="job-head">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            // The switch being sent shows its new value until the Core answers.
            checked={acting === "on" || (acting !== "off" && item.enabled)}
            disabled={disabled}
            onChange={(e) => onSet(typeId, e.target.checked)}
          />
          <span>{label}</span>
        </label>
        {!confirming && (
          <button type="button" className="btn btn-ghost" disabled={disabled} aria-label={`${label}: ${HEALTH_DELETE.button}`} onClick={() => onConfirm(true)}>
            {acting === "deleted" ? HEALTH_DELETE.acting : HEALTH_DELETE.button}
          </button>
        )}
      </div>
      <p className="hint">
        {healthLastText(item.last)}
        {missing && ` · ${HEALTH_PHONE.typeMissing}`}
      </p>
      {confirming && (
        <div className="memory-actions dev-confirm" role="group" aria-label={`${label}: ${HEALTH_DELETE.button}`}>
          <p className="hint">
            <strong>{label}</strong>
            {HEALTH_DELETE.question}
          </p>
          <button
            type="button"
            className="btn btn-danger"
            disabled={disabled}
            onClick={() => {
              onConfirm(false);
              onDelete(typeId);
            }}
          >
            {HEALTH_DELETE.yes}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => onConfirm(false)}>
            {HEALTH_DELETE.cancel}
          </button>
        </div>
      )}
    </>
  );
}
