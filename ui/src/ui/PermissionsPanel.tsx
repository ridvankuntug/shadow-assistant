import { useState, type CSSProperties } from "react";
import { isRiskyPcAction, pcPermissionSections, type PcPermissionsView } from "../assistant/state.ts";
import type { PcPermissionRow } from "../protocol/types.ts";
import { Drawer } from "./Panels.tsx";
import {
  formatTime,
  PC_PERMISSION_DELETE,
  PC_PERMISSION_NEW,
  PC_PERMISSION_RISKY_NOTE,
  PC_PERMISSIONS_CANNOT_MANAGE,
  PC_PERMISSIONS_EMPTY,
  PC_PERMISSIONS_GROUP,
  PC_PERMISSIONS_INTRO,
  PC_PERMISSIONS_TITLE,
  PC_PERMISSIONS_UNAVAILABLE,
  pcPermissionLabel,
  pcPermissionRequestsText,
  pcPermissionsErrorText,
} from "./strings.ts";

type Props = {
  permissions: PcPermissionsView;
  connected: boolean;
  /** The Core has `pc_permissions_delete` (T39): each row gets "Kaldır". Without it no button is shown. */
  canDelete?: boolean;
  onRefresh: () => void;
  onSwitch: (rowId: string, enabled: boolean) => void;
  /** Called after the row's confirmation; absent = no "Kaldır". */
  onDelete?: (rowId: string) => void;
  onClose: () => void;
};

const LABEL_STYLE: CSSProperties = { minWidth: 0, overflowWrap: "anywhere" };

const timeText = (iso: string) => {
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? "" : formatTime(ts);
};

/**
 * "İzinler" (docs/11 D3 UI): one row per PC action + target with one switch,
 * under headings by kind (T35.1: "Güç ve kilit", "Uygulamalar", "Oyunlar",
 * "Siteler", "Arama", "Dizi ve film", "Ses ve medya"; a heading without rows is
 * not shown). Inside a heading the new rows (not yet seen when the page
 * opened) come first and are marked "yeni", then the rows that are on, then
 * the ones that are off. The switch sends an explicit value; it is disabled
 * while this device may not switch (`canManage: false`, with the
 * CORE_PC_PERMISSION_DEVICES hint), while the Core cannot read its list,
 * offline or while a request is in flight. With `canDelete` (Core feature
 * `pc_permissions_delete`, T39) each row has "Kaldır", which asks first (the
 * DevPanel pattern) and is disabled under the same conditions as the switch.
 * No sound, no notification. The caller opens / closes the page through the
 * controller (list, then `pc_permissions_seen`) and renders it only with the
 * Core feature `pc_permissions`.
 */
export function PermissionsPanel({ permissions: p, connected, canDelete = false, onRefresh, onSwitch, onDelete, onClose }: Props) {
  // Rows that were new while the page is open stay marked after the Core marked them seen.
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(() => new Set());
  const [seenRows, setSeenRows] = useState<PcPermissionRow[] | null>(null);
  /** The row whose "Kaldır" question is shown. */
  const [confirming, setConfirming] = useState<string | null>(null);
  if (p.rows !== seenRows) {
    // Adjusted during render (no effect needed): add the unseen rows of a new list.
    setSeenRows(p.rows);
    const fresh = (p.rows ?? []).filter((r) => !r.seen).map((r) => r.rowId);
    if (fresh.some((id) => !freshIds.has(id))) setFreshIds(new Set([...freshIds, ...fresh]));
    // A question for a row that is no longer listed (deleted, here or on another device) is dropped.
    if (confirming !== null && !(p.rows ?? []).some((r) => r.rowId === confirming)) setConfirming(null);
  }

  const busy = p.status === "loading";
  const unavailable = p.available === false;
  const canSwitch = connected && !busy && p.canManage && p.available === true;
  const showDelete = canDelete && onDelete !== undefined;
  const rows = p.rows ?? [];
  const sections = pcPermissionSections(rows, freshIds);

  const deleteControls = (r: PcPermissionRow) => {
    if (!showDelete) return null;
    if (confirming === r.rowId) {
      return (
        <div className="memory-actions dev-confirm" role="group" aria-label={PC_PERMISSION_DELETE.label}>
          <p className="hint">{PC_PERMISSION_DELETE.question}</p>
          <button
            type="button"
            className="btn btn-danger"
            disabled={!canSwitch}
            onClick={() => {
              setConfirming(null);
              onDelete?.(r.rowId);
            }}
          >
            {PC_PERMISSION_DELETE.yes}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setConfirming(null)}>
            {PC_PERMISSION_DELETE.cancel}
          </button>
        </div>
      );
    }
    const removing = p.acting !== null && p.acting !== "seen" && "remove" in p.acting && p.acting.rowId === r.rowId;
    return (
      <div className="memory-actions">
        <button type="button" className="btn btn-ghost" disabled={!canSwitch} onClick={() => setConfirming(r.rowId)}>
          {removing ? PC_PERMISSION_DELETE.acting : PC_PERMISSION_DELETE.button}
        </button>
      </div>
    );
  };

  return (
    <Drawer title={PC_PERMISSIONS_TITLE} onClose={onClose}>
      <button type="button" className="btn btn-ghost" disabled={!connected || busy} onClick={onRefresh}>
        Yenile
      </button>
      {!connected ? (
        <p className="hint">Bağlantı yok.</p>
      ) : (
        busy && (
          <p className="hint" role="status">
            {p.acting !== null && p.acting !== "seen" ? "İşleniyor…" : "Yükleniyor…"}
          </p>
        )
      )}
      {p.status === "error" && p.errorCode && p.errorCode !== "pc_permissions_unavailable" && (
        <p className="hint memory-error" role="alert">
          {pcPermissionsErrorText(p.errorCode, p.errorMessage)}
        </p>
      )}
      {(unavailable || p.errorCode === "pc_permissions_unavailable") && (
        <p className="hint memory-error" role="alert">
          {PC_PERMISSIONS_UNAVAILABLE}
        </p>
      )}
      {p.rows !== null && !unavailable && <p className="hint">{PC_PERMISSIONS_INTRO}</p>}
      {p.rows !== null && !unavailable && rows.length > 0 && !p.canManage && <p className="hint">{PC_PERMISSIONS_CANNOT_MANAGE}</p>}
      {p.rows !== null && !unavailable && rows.length === 0 && <p className="hint">{PC_PERMISSIONS_EMPTY}</p>}
      {sections.map((s) => (
        <section key={s.group} className="memory-section">
          <h3>{PC_PERMISSIONS_GROUP[s.group]}</h3>
          <ul className="memory-list">
            {s.rows.map(({ row: r, fresh }) => {
              const label = pcPermissionLabel(r.label, r.action);
              const last = timeText(r.lastRequestedAt);
              // The switch being sent shows its new value until the Core answers.
              const pending = p.acting !== null && p.acting !== "seen" && "enabled" in p.acting && p.acting.rowId === r.rowId ? p.acting : null;
              return (
                <li key={r.rowId} className="memory-entry">
                  <label className="switch">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={pending ? pending.enabled : r.enabled}
                      disabled={!canSwitch}
                      onChange={(e) => onSwitch(r.rowId, e.target.checked)}
                    />
                    {/* Long names (a site, an app) wrap instead of widening the page on a 360 px phone. */}
                    <span style={LABEL_STYLE}>{label}</span>
                    {fresh && <span className="permission-new">{PC_PERMISSION_NEW}</span>}
                  </label>
                  <span className="history-meta">
                    {pcPermissionRequestsText(r.requests)}
                    {last && ` · son istek: ${last}`}
                    {pending && " · İşleniyor…"}
                  </span>
                  {isRiskyPcAction(r.action) && r.enabled && <p className="hint">{PC_PERMISSION_RISKY_NOTE}</p>}
                  {deleteControls(r)}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </Drawer>
  );
}
