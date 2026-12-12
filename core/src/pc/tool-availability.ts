/**
 * PC tools follow the PC state (docs/13 §1.5, §2.2; T13.2).
 *
 * The model only gets the PC tools the current state can run; a state change
 * re-announces the `shadow-pc` list (`tools/list_changed`), and a live
 * persistent session lists again before its next turn. Checked with the SDK
 * (CLI 2.1.326, 2026-11-30): after `list_changed` between two turns of one
 * streaming-input query the next turn's tool set is the new one, and the CLI
 * itself refuses a call to a removed tool ("No such tool available"). The
 * gateway checks again at call time anyway (a call racing the change, or a
 * provider that does not re-list).
 *
 * | Tool of `shadow-pc`                         | off | no_session | full | dev |
 * |---------------------------------------------|-----|------------|------|-----|
 * | `pc_sleep`, `pc_shutdown`, `pc_restart`     |  -  |     x      |  x   |  -  |
 * | `pc_lock`                                   |  -  |     x      |  x   |  -  |
 * | every other tool (`pc_find`…)               |  -  |     -      |  x   |  -  |
 *
 * A call that is running when the PC leaves the channel (state `off` or
 * `dev`) ends at once with the "interrupted" text: the command may have run
 * and only its answer been lost, so the text does not claim failure. Moves
 * between `no_session` and `full` do not interrupt a running call (the
 * channel is still up; the service answers for itself).
 *
 * Only the `shadow-pc` service is affected; every other service is always
 * available. `pc_status` is not here: it lives on `shadow-wake` and is shown in
 * every state (T68.1, pc/status-tool.ts).
 */
import type { ToolAvailability } from "../mcp-gateway.js";
import type { PcStateName, PcStateTracker } from "../pc-state.js";

/** The reserved name of the PC tool service (docs/11 T17.4). */
export const PC_SERVICE = "shadow-pc";

/** Run by the service itself, so they work without a signed-in session (docs/13 §1.7). */
export const PC_POWER_TOOLS: readonly string[] = ["pc_sleep", "pc_shutdown", "pc_restart"];
/** Shown without a session; the service answers "zaten kilitli" (docs/13 §1.7, M5). */
export const PC_LOCK_TOOL = "pc_lock";

/**
 * Shared tail of every PC tool description: which requests belong here and not to Home Assistant.
 * (Here and not in tools.ts, so tool modules that tools.ts imports can use it without an import cycle.)
 */
export const PC_NOT_HA =
  "Bilgisayar, PC ya da masaüstü bilgisayar için yalnız bu aracı kullan; Home Assistant'taki 'Bilgisayar' adlı cihazı " +
  "(HassTurnOff, HassTurnOn vb.) bunun için asla kullanma, o bu işi yapmaz.";

/** Appended to every PC refusal and failure so the model does not reach for the HA device instead. */
export const PC_NO_FALLBACK = "Tell the user exactly this; do not retry and do not use a Home Assistant device or another tool instead.";

/** Texts for the model (and, through it, the user). */
export const PC_TOOL_MESSAGES = {
  unavailable: (tool: string, state: PcStateName) =>
    `The PC tool '${tool}' cannot run now: ${PC_STATE_TEXT[state]} Tell the user; do not retry.`,
  interrupted: "Bilgisayarla bağlantı koptu; komutun yapılıp yapılmadığı bilinmiyor. Tell the user exactly this; do not retry.",
} as const;

/** Turkish state texts of docs/13 §2.2 (`full` never refuses a tool); also tier 0's (pc/direct.ts, T36). */
export const PC_STATE_TEXT: Record<PcStateName, string> = {
  off: "Bilgisayar kapalı.",
  no_session: "Bilgisayarda oturum açık değil.",
  full: "",
  dev: "Bilgisayar geliştirme kipinde.",
};

/** Whether a `shadow-pc` tool is offered in `state` (table above). */
export function pcToolVisible(tool: string, state: PcStateName): boolean {
  switch (state) {
    case "full":
      return true;
    case "no_session":
      return PC_POWER_TOOLS.includes(tool) || tool === PC_LOCK_TOOL;
    default:
      return false;
  }
}

/** States in which the agent channel is gone: a running PC call cannot get its answer. */
function channelGone(state: PcStateName): boolean {
  return state === "off" || state === "dev";
}

/** The gateway's availability hook for the PC tools, driven by the PC state tracker. */
export function pcToolAvailability(tracker: PcStateTracker): ToolAvailability {
  return {
    unavailable(service, tool) {
      if (service !== PC_SERVICE) return null;
      const state = tracker.state;
      return pcToolVisible(tool, state) ? null : PC_TOOL_MESSAGES.unavailable(tool, state);
    },

    subscribe(listener) {
      // Only a change of the state name can change visibility; desktop flags (`pc`) do not.
      let last = tracker.state;
      return tracker.subscribe((snap) => {
        if (snap.state === last) return;
        last = snap.state;
        listener(PC_SERVICE);
      });
    },

    interruptions(service) {
      if (service !== PC_SERVICE) return undefined;
      const controller = new AbortController();
      if (channelGone(tracker.state)) {
        controller.abort();
        return { signal: controller.signal, message: PC_TOOL_MESSAGES.interrupted, dispose: () => {} };
      }
      const off = tracker.subscribe((snap) => {
        if (channelGone(snap.state)) {
          off();
          controller.abort();
        }
      });
      return { signal: controller.signal, message: PC_TOOL_MESSAGES.interrupted, dispose: off };
    },
  };
}

/**
 * Several availability hooks as the one the gateway takes (T65.1: the PC tools and the wake
 * tool, `pc/wake-tool.ts`). `unavailable`: the first refusal; `subscribe`: all of them;
 * `interruptions`: the first hook that has one for the service. Each hook answers only for its
 * own service, so the order only matters if two claimed the same one.
 */
export function combineAvailability(...hooks: readonly ToolAvailability[]): ToolAvailability {
  return {
    unavailable(service, tool) {
      for (const h of hooks) {
        const r = h.unavailable(service, tool);
        if (r !== null) return r;
      }
      return null;
    },
    subscribe(listener) {
      const offs = hooks.map((h) => h.subscribe(listener));
      return () => {
        for (const off of offs) off();
      };
    },
    interruptions(service) {
      for (const h of hooks) {
        const r = h.interruptions(service);
        if (r) return r;
      }
      return undefined;
    },
  };
}
