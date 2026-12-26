/**
 * The PC state (docs/13 §2.1, T13.1): the Core's single source of what the PC
 * can do right now, derived from the agent channel and the service's last
 * `agent_state` report.
 *
 * | State        | Condition                                                         |
 * |--------------|-------------------------------------------------------------------|
 * | `off`        | no agent channel, and the last one did not end with a dev switch  |
 * | `no_session` | channel up; `session:"none"` or `tray:false`                      |
 * | `full`       | channel up; `session:"active"` and `tray:true`                    |
 * | `dev`        | the service announced the development switch (`agent_mode`) and   |
 * |              | no agent has said hello since                                     |
 *
 * `dev` is kept in memory only (Q7): a Core restart starts at `off`. Locked,
 * fullscreen and game mode are not states; they ride along as `pc` inside
 * `full` (docs/11 D8).
 *
 * Consumers (tool hiding T13.2, health T13.3, client frames T13.4) read
 * `snapshot()` and `subscribe()`; only the agent channel writes.
 */

export type PcStateName = "off" | "no_session" | "full" | "dev";

/** The tray's `pc_state` passed through by the service (docs/11 D1). */
export interface PcDesktopState {
  locked: boolean;
  fullscreen: boolean;
  gameMode: boolean;
  /**
   * The PC runs `pc_game_mode_on` / `pc_game_mode_off` (T91). Absent from an older tray, and from an
   * older service even with a new tray (it drops the field), so it stands for both.
   */
  gameModeControl?: true;
  /**
   * Game mode is on and the old speech containers could not be stopped (true) or do not run (false), T97.3.
   * Absent: not known (yet), game mode off, or an older tray or service.
   */
  speechContainersLeft?: boolean;
}

/** One `agent_state` report (docs/13 §1.6), already validated. */
export interface AgentStateReport {
  session: "none" | "active";
  tray: boolean;
  /** `null` while `tray` is false. */
  pc: PcDesktopState | null;
}

export interface PcSnapshot {
  state: PcStateName;
  /** Epoch ms of the last change of `state` (not of `pc`). */
  since: number;
  /** The desktop flags; only in `full`, otherwise null. */
  pc: PcDesktopState | null;
}

export type PcStateListener = (snapshot: PcSnapshot) => void;

/** The state a report gives while the channel is up. */
export function stateOfReport(report: AgentStateReport): "no_session" | "full" {
  return report.session === "active" && report.tray ? "full" : "no_session";
}

export class PcStateTracker {
  private current: PcSnapshot;
  private readonly listeners = new Set<PcStateListener>();

  constructor(private readonly now: () => number = Date.now) {
    this.current = { state: "off", since: now(), pc: null };
  }

  snapshot(): PcSnapshot {
    return { ...this.current, pc: this.current.pc ? { ...this.current.pc } : null };
  }

  get state(): PcStateName {
    return this.current.state;
  }

  /** Every change (state or `pc` flags) is announced; returns the unsubscribe function. */
  subscribe(listener: PcStateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * A report from an authenticated agent (its `agent_hello.state` or a later
   * `agent_state`). Also ends `dev`: the caller only passes reports of the
   * channel in use (a hello always; a later report not while in `dev`).
   */
  report(report: AgentStateReport): void {
    const state = stateOfReport(report);
    this.set(state, state === "full" ? report.pc : null);
  }

  /** The service announced the development switch (docs/13 §2.3). */
  enterDev(): void {
    this.set("dev", null);
  }

  /** The channel is gone (close, error, missed pongs, `agent_bye`): `off`, unless `dev` is held. */
  disconnected(): void {
    if (this.current.state === "dev") return;
    this.set("off", null);
  }

  private set(state: PcStateName, pc: PcDesktopState | null): void {
    const prev = this.current;
    const samePc =
      prev.pc === pc ||
      (prev.pc !== null &&
        pc !== null &&
        prev.pc.locked === pc.locked &&
        prev.pc.fullscreen === pc.fullscreen &&
        prev.pc.gameMode === pc.gameMode &&
        prev.pc.gameModeControl === pc.gameModeControl &&
        prev.pc.speechContainersLeft === pc.speechContainersLeft);
    if (prev.state === state && samePc) return;
    this.current = { state, since: prev.state === state ? prev.since : this.now(), pc: pc ? { ...pc } : null };
    const snap = this.snapshot();
    for (const l of [...this.listeners]) {
      try {
        l(snap);
      } catch {
        // A failing consumer must not stop the others or the channel.
      }
    }
  }
}
