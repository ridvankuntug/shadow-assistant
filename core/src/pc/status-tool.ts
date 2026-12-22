/**
 * The `pc_status` model tool (T68.1): answers "bilgisayar açık mı?" from what
 * the Core already knows of the agent channel (pc-state.ts). With the agent
 * channel down (`off`) and a configured check (CORE_PC_PROBE_ADDR, T68.2,
 * pc/reach-probe.ts) it also tries the PC's LAN address for at most ~1.5 s:
 * an answer means "on, but Shadow is not connected".
 *
 * It rides on the built-in `shadow-wake` service (pc/wake-tool.ts), not on
 * `shadow-pc`: the `shadow-pc` tools are hidden while the PC is `off` / `dev`
 * and their calls are cut off when the channel goes (T13.2), while this tool
 * must be askable exactly then. `wakeToolAvailability` answers only for
 * `pc_wake`, so `pc_status` is shown in every state. Level `read` (code-fixed
 * in `wakeServiceDef`): no confirmation, allowed in read-only mode.
 *
 * What it can tell (docs/13 §2.1):
 *
 * | state        | summary for the model                                          |
 * |--------------|----------------------------------------------------------------|
 * | `full`       | on, agent connected (+ locked / fullscreen / game mode)        |
 * | `no_session` | on, agent connected, nobody signed in (or no tray)             |
 * | `dev`        | development mode: most likely on, agent not on this Core       |
 * | `off`        | off or asleep — cannot tell which; or on without a running agent |
 *
 * In `off` with the check (T68.2): answers -> on but Shadow not connected; no
 * answer -> off or asleep (still cannot tell which); the check could not run
 * or is not configured -> the `off` text above.
 */
import { EXTERNAL_SOURCES, externalText } from "../external-text.js";
import type { LocalTool } from "../mcp-gateway.js";
import type { PcSnapshot, PcStateName, PcStateTracker } from "../pc-state.js";
import type { PcProbeResult } from "./reach-probe.js";

export const PC_STATUS_TOOL = "pc_status";

/** What the tool reads of the connected agent (`AgentChannel.agent()`). */
export interface PcAgentView {
  version?: string;
  /** Epoch ms of the welcome. */
  connectedAt: number;
}

export interface PcStatusToolOptions {
  snapshot: () => PcSnapshot;
  /** The authenticated agent, or null. */
  agent: () => PcAgentView | null;
  /** Epoch ms the channel was last up (see `trackPcLastSeen`), or null if never since the Core started. */
  lastSeen: () => number | null;
  now?: () => number;
  /** The LAN check (T68.2, `PcReachProbe.probe`); asked only in `off`. Without it no network check is made. */
  probe?: () => Promise<PcProbeResult>;
}

/** Whether the state means the agent channel is up (`pc_wake` reads it too, T68.3). */
export const pcConnected = (s: PcStateName) => s === "full" || s === "no_session";

/**
 * Remembers when the agent channel was last up: the moment the state leaves
 * `no_session` / `full` (for `dev` the switch, just before the channel closes). In memory only, like the PC state (a Core restart forgets it).
 */
export function trackPcLastSeen(
  tracker: Pick<PcStateTracker, "state" | "subscribe">,
  now: () => number = Date.now,
): { get(): number | null; dispose(): void } {
  let last: number | null = null;
  let prev = tracker.state;
  const dispose = tracker.subscribe((snap) => {
    if (pcConnected(prev) && !pcConnected(snap.state)) last = now();
    prev = snap.state;
  });
  return { get: () => last, dispose };
}

export const PC_STATUS_TEXT = {
  description:
    "Bilgisayarın (Windows PC) şu anki durumunu okur: açık mı, Shadow ajanı bağlı mı, son görülme zamanı, ajan sürümü, " +
    "kilitli / tam ekran / oyun kipi / geliştirme kipi. 'Bilgisayar açık mı?', 'PC ne durumda?' için. Yan etkisi yok; " +
    "ağ yoklaması yapmaz, yalnız çekirdeğin ajan kanalından bildiklerini söyler.",
  /** The description when the LAN check is configured (T68.2). */
  descriptionProbe:
    "Bilgisayarın (Windows PC) şu anki durumunu okur: açık mı, Shadow ajanı bağlı mı, son görülme zamanı, ajan sürümü, " +
    "kilitli / tam ekran / oyun kipi / geliştirme kipi. 'Bilgisayar açık mı?', 'PC ne durumda?' için. Yan etkisi yok; " +
    "ajan bağlı değilse bilgisayarın yerel ağ adresine kısa bir erişim denemesi yapar (açık ama Shadow bağlı değil mi, " +
    "yoksa kapalı/uykuda mı).",
  on: "açık (Shadow ajanı bağlı)",
  offOrAsleep: "büyük olasılıkla kapalı veya uykuda (Shadow ajanı bağlı değil)",
  /** `off`, the LAN check got an answer (T68.2). */
  onNoAgent:
    "açık ama Shadow servisi bağlı değil (yerel ağda yanıt veriyor; Shadow ajanı çalışmıyor ya da çekirdeğe bağlanamıyor)",
  /** `off`, the LAN check got no answer (T68.2). */
  offOrAsleepChecked: "büyük olasılıkla kapalı veya uykuda (Shadow ajanı bağlı değil, yerel ağda da yanıt vermedi)",
  dev: "geliştirme kipinde (büyük olasılıkla açık; ajan geliştirme çekirdeğine geçiyor ya da geçti)",
  /** The tail while the PC is connected or in `dev`: the details (locked, fullscreen...) stay in the answer. */
  tail: "Answer the user from this; do not claim more than it says (no network check was made).",
  /** The tail while the PC is `off` and no LAN check answered: one short sentence (user, 2026-12-12). */
  tailOff:
    "Answer the user in one short sentence from this; do not claim more than it says, and do not explain " +
    "what cannot be checked or told apart (no network check was made).",
  /** The tail when the LAN check ran and gave an answer either way (T68.2). */
  tailChecked:
    "Answer the user in one short sentence from this; do not claim more than it says, and do not explain " +
    "what cannot be checked or told apart (a short LAN check was made).",
} as const;

/** "2026-12-10 14:03 (5 dakika önce)" in the Core's local time. */
export function formatSeen(at: number, now: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  const abs = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  const min = Math.floor(Math.max(0, now - at) / 60_000);
  const rel =
    min < 1 ? "az önce" : min < 60 ? `${min} dakika önce` : min < 1440 ? `${Math.floor(min / 60)} saat önce` : `${Math.floor(min / 1440)} gün önce`;
  return `${abs} (${rel})`;
}

const yesNo = (b: boolean) => (b ? "evet" : "hayır");

/**
 * The tool's answer for one moment. Never an error: "not connected" is an answer too.
 * `probe` is the LAN check's result (T68.2); it counts only while the state is `off`.
 */
export function pcStatusText(o: PcStatusToolOptions, probe?: PcProbeResult): string {
  const now = (o.now ?? Date.now)();
  const snap = o.snapshot();
  const agent = pcConnected(snap.state) ? o.agent() : null;
  const lines: string[] = [];
  // A check result only says something about the network while the PC is `off` (not in `dev`, not connected).
  const checked = snap.state === "off" && probe !== undefined && probe !== "unavailable" ? probe : undefined;
  if (pcConnected(snap.state)) {
    lines.push(`Bilgisayar: ${PC_STATUS_TEXT.on}.`);
    lines.push(agent ? `Ajan kanalı: bağlı (bağlantı: ${formatSeen(agent.connectedAt, now)}).` : "Ajan kanalı: bağlı.");
    if (agent?.version) lines.push(`Ajan sürümü: ${externalText(EXTERNAL_SOURCES.pc, agent.version)}.`);
    if (snap.state === "no_session") {
      lines.push("Oturum: açık değil (Windows'ta oturum açılmamış ya da tepsi uygulaması çalışmıyor).");
    } else if (snap.pc) {
      lines.push(`Kilitli: ${yesNo(snap.pc.locked)}. Tam ekran: ${yesNo(snap.pc.fullscreen)}. Oyun kipi: ${yesNo(snap.pc.gameMode)}.`);
    }
    lines.push("Geliştirme kipi: hayır.");
  } else {
    lines.push(`Bilgisayar: ${snap.state === "dev" ? PC_STATUS_TEXT.dev : offText(checked)}.`);
    const seen = o.lastSeen();
    // `enterDev()` comes before the service closes the channel (after its ack): for that short
    // while the agent is still there, so say so instead of "not connected".
    const leaving = snap.state === "dev" ? o.agent() : null;
    lines.push(
      leaving
        ? `Ajan kanalı: bağlı, geliştirme kipine geçerken kapanmak üzere.${leaving.version ? ` Ajan sürümü: ${externalText(EXTERNAL_SOURCES.pc, leaving.version)}.` : ""}`
        : seen === null
        ? "Ajan kanalı: bağlı değil; çekirdek başladığından beri hiç bağlanmadı (son görülme bilinmiyor)."
        : `Ajan kanalı: bağlı değil. Son görülme: ${formatSeen(seen, now)}.`,
    );
    lines.push(`Geliştirme kipi: ${yesNo(snap.state === "dev")}.`);
  }
  lines.push(checked ? PC_STATUS_TEXT.tailChecked : snap.state === "off" ? PC_STATUS_TEXT.tailOff : PC_STATUS_TEXT.tail);
  return lines.join("\n");
}

function offText(checked: "reachable" | "no_answer" | undefined): string {
  if (checked === "reachable") return PC_STATUS_TEXT.onNoAgent;
  if (checked === "no_answer") return PC_STATUS_TEXT.offOrAsleepChecked;
  return PC_STATUS_TEXT.offOrAsleep;
}

/** Runs the LAN check only while the PC is `off`; a failing check is "unavailable" (the old answer). */
async function probeIfOff(o: PcStatusToolOptions): Promise<PcProbeResult | undefined> {
  if (!o.probe || o.snapshot().state !== "off") return undefined;
  try {
    return await o.probe();
  } catch {
    return "unavailable";
  }
}

export function pcStatusTool(o: PcStatusToolOptions): LocalTool {
  return {
    name: PC_STATUS_TOOL,
    description: o.probe ? PC_STATUS_TEXT.descriptionProbe : PC_STATUS_TEXT.description,
    shape: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async handler() {
      // The snapshot is read again after the check: if the agent connected meanwhile, that wins.
      return { text: pcStatusText(o, await probeIfOff(o)), isError: false };
    },
  };
}
