/**
 * Core status for the tray (docs/13 §1.8, T67): the `core_status` frame the
 * Core sends on the agent channel. The Pi's Core is not on the PC's loopback,
 * so the tray cannot read `GET /health` `inbox` any more; the service keeps
 * the last frame and hands it to the tray (§3.2).
 *
 * Content: exactly what `GET /health` gives a loopback caller, nothing more:
 * the release version, one line per services.yaml entry (name, shown status,
 * `checkedAt`, short `detail` code from the health vocabulary) and the inbox
 * counts and flag. No titles, texts, URLs or tokens.
 *
 * Sending rule: once right after `agent_welcome` (agent-channel.ts), then
 * whenever a value changes. The triggers are the sources of the `services`,
 * `dev_count` and `pc_permissions_count` frames plus the notification
 * center's unread count / flag; each calls `changed()`. The frame is rebuilt
 * and announced only when it differs from the last announced one, ignoring
 * `checkedAt` (it moves on every health round; a frame for that alone would
 * be one per interval with nothing new for the tray). No periodic sending:
 * every value has a change trigger, and a reconnect gets the current frame
 * after its welcome.
 */
import { GAME_MODE_DETAIL, safeDetail } from "./health.js";
import type { ServiceHealth, ServiceHealthStatus } from "./protocol.js";

export interface CoreStatusService {
  name: string;
  /** `unknown` before the health monitor's first round (as in `GET /health`). */
  status: ServiceHealthStatus | "unknown";
  /** Epoch ms of the last check; 0 before the first round. */
  checkedAt: number;
  detail?: string;
}

export interface CoreStatusInbox {
  dev: number;
  notifications: number;
  notificationsUnavailable: boolean;
  pc: number;
}

export interface CoreStatusFrame {
  type: "core_status";
  version: string;
  services: CoreStatusService[];
  inbox: CoreStatusInbox;
}

/**
 * The pipe schema's limits for `core_status` (deploy/windows/agent: Shadow.Pipe PipeSerializer
 * `MaxCodeChars` and the `services` item cap; the service's AgentFrames parser checks the same).
 * A frame beyond them is refused whole by the service, so the tray would get no counts at all.
 */
export const CORE_STATUS_MAX_SERVICES = 64;
export const CORE_STATUS_MAX_NAME_CHARS = 64;

/**
 * The service lines in services.yaml order: the monitor's shown status, or
 * `unknown` / `checkedAt: 0` before its first round. `detail` passes the
 * health vocabulary again (`safeDetail`), like `publicServiceHealth`.
 * Kept within the pipe limits: a name longer than CORE_STATUS_MAX_NAME_CHARS
 * is left out and at most CORE_STATUS_MAX_SERVICES lines are sent (no real
 * services.yaml comes near either), so one odd entry never costs the tray its counts.
 */
export function coreStatusServices(
  services: readonly { name: string }[],
  snapshot: readonly ServiceHealth[] | undefined,
): CoreStatusService[] {
  const byName = new Map((snapshot ?? []).map((h) => [h.name, h]));
  const fit = services.filter((s) => s.name.length > 0 && s.name.length <= CORE_STATUS_MAX_NAME_CHARS).slice(0, CORE_STATUS_MAX_SERVICES);
  return fit.map((s) => {
    const h = byName.get(s.name);
    const detail = safeDetail(h?.detail);
    // The tray has its own "oyun modu" text for a service that is not ok in game mode, but not for a disabled one.
    const status = h?.status === "disabled" && detail === GAME_MODE_DETAIL ? "down" : h?.status;
    return { name: s.name, status: status ?? "unknown", checkedAt: h?.checkedAt ?? 0, ...(detail ? { detail } : {}) };
  });
}

/** Non-negative integer counts only; anything else becomes 0 (the pipe schema refuses negatives). */
function count(n: unknown): number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export interface CoreStatusInputs {
  version: string;
  services: () => CoreStatusService[];
  inbox: () => { dev: number; notifications: number; notificationsUnavailable: boolean; pc: number };
}

/** What the agent channel needs: the current frame and its changes. */
export interface CoreStatusView {
  current(): CoreStatusFrame;
  subscribe(listener: (frame: CoreStatusFrame) => void): () => void;
}

/** The comparison key of a frame: everything except `checkedAt` (also used per connection by the agent channel). */
export function coreStatusKey(frame: CoreStatusFrame): string {
  return JSON.stringify({
    version: frame.version,
    services: frame.services.map((s) => [s.name, s.status, s.detail ?? null]),
    inbox: [frame.inbox.dev, frame.inbox.notifications, frame.inbox.notificationsUnavailable, frame.inbox.pc],
  });
}

export class CoreStatusSource implements CoreStatusView {
  private readonly listeners = new Set<(frame: CoreStatusFrame) => void>();
  private lastKey: string | undefined;

  constructor(
    private readonly inputs: CoreStatusInputs,
    private readonly logger?: { warn(message: string): void },
  ) {}

  /** The frame as of now (built fresh; also what a new agent gets after its welcome). */
  current(): CoreStatusFrame {
    const inbox = this.inputs.inbox();
    return {
      type: "core_status",
      version: this.inputs.version,
      services: this.inputs.services(),
      inbox: {
        dev: count(inbox.dev),
        notifications: count(inbox.notifications),
        notificationsUnavailable: inbox.notificationsUnavailable === true,
        pc: count(inbox.pc),
      },
    };
  }

  /** Called with the new frame whenever a value other than `checkedAt` changed. Returns the unsubscribe function. */
  subscribe(listener: (frame: CoreStatusFrame) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * A source value may have changed: rebuilds the frame and announces it when
   * it differs from the last announced (or current-at-first-call) one.
   */
  changed(): void {
    let frame: CoreStatusFrame;
    try {
      frame = this.current();
    } catch (err) {
      this.logger?.warn(`[shadow-core] core_status not built: ${(err as Error)?.name ?? "error"}`);
      return;
    }
    const key = coreStatusKey(frame);
    if (key === this.lastKey) return;
    this.lastKey = key;
    for (const l of [...this.listeners]) {
      try {
        l(frame);
      } catch (err) {
        this.logger?.warn(`[shadow-core] core_status listener failed: ${(err as Error)?.name ?? "error"}`);
      }
    }
  }
}
