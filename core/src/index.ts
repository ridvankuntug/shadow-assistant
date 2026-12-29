/**
 * Shadow Assistant Core entry point: loads config, wires the Agent SDK,
 * permission gate, MCP services, speech clients and the WebSocket server.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getSessionInfo, query } from "@anthropic-ai/claude-agent-sdk";
import { SdkAgentRunner, subprocessEnv } from "./agent.js";
import { AgentChannel, loadAgentConfig } from "./agent-channel.js";
import { AGENT_URL_PREFIX, agentAwareFetch, coreSpeechReady } from "./agent-fetch.js";
import { AssistantContent } from "./assistant-content.js";
import { loadDeviceTokens } from "./auth.js";
import { loadCredentials } from "./credentials.js";
import { loadConfig, loadDotEnv, loadPronunciationsFile, REPO_ROOT, type CoreConfig } from "./config.js";
import { CONFIRMED_NAMES_DIR, ConfirmedNameStore } from "./confirmed-names.js";
import { ContinuityStore, continuityFilePath } from "./continuity.js";
import { ConversationLog } from "./conversation-log.js";
import { DevNotes, TurnNotes, type DevNoteOp } from "./dev-notes.js";
import { DevLinkSink, devNotifyForwarder, loadDevLinkConfig } from "./dev-link.js";
import { dataLayout, DroppedWriteSink, installDataWriteGuard, type DevWriteSink } from "./dev-writes.js";
import { DEV_NOTIFICATION_SOURCE, DevRole, devWriteHandlers, loadDevRoleConfig, MAX_DEV_NOTIFICATIONS, sharedDevTokens } from "./dev-role.js";
import { ClaudeSdkProvider, isUsageLimitText, RestartBackoff } from "./device-agent.js";
import { DEVICE_SERVICE_NAME, DeviceStateStore, deviceStateService, isUsableDeviceName } from "./device-state.js";
import { continuityPort, DeviceRegistry } from "./device-registry.js";
import { BACKUP_WARNINGS_FILE, BackupProducer, backupStatusPath } from "./backup-producer.js";
import { DecisionProducer } from "./decision-producer.js";
import { SpeechContainersProducer } from "./pc/speech-containers-producer.js";
import { ClaudeLoginMonitor, credentialsFile, fileCheckOff } from "./claude-login.js";
import { ServiceProducer } from "./service-producer.js";
import { AuthGate } from "./auth-gate.js";
import { createHaAlerts } from "./ha-producer.js";
import { coreStatusServices, CoreStatusSource } from "./core-status.js";
import { buildHealthTargets, followPcState, HealthMonitor, publicServiceHealth } from "./health.js";
import { learnPolicy, learnTargetFilter } from "./learn/extract.js";
import { HealthRoute } from "./health/route.js";
import { HEALTH_DIR, HealthStore } from "./health/store.js";
import { healthService } from "./health/tool.js";
import { HealthVault } from "./health/vault.js";
import { eveningCheck } from "./jobs/evening.js";
import { runModelJob } from "./jobs/model.js";
import { askModel, withLoginLine } from "./jobs/login-line.js";
import { morningSummary } from "./jobs/morning.js";
import { createJobReader } from "./jobs/reader.js";
import { JobRunner } from "./jobs/runner.js";
import { jobTimesText } from "./jobs/schedule.js";
import { JOBS_DIR, JobStore } from "./jobs/store.js";
import type { JobDef } from "./jobs/types.js";
import { LimitRetryQueue } from "./limit-retry.js";
import { runDelayedRequest, type DelayedRunDeps } from "./limit-retry-run.js";
import { loadListenerConfig } from "./listeners.js";
import { PC_LEARNED_RULES } from "./learn/pc-rules.js";
import { LEARNED_RULES_DIR, LearnedRuleStore } from "./learn/store.js";
import { MemoryExtractor } from "./memory/extractor.js";
import { MirrorProvider, resolveMirrorRoots } from "./mirror.js";
import { DeviceMaintenance, formatBrief, formatLessons } from "./memory/lifecycle.js";
import { MemoryStore } from "./memory/store.js";
import { memoryTools } from "./memory/tools.js";
import { createGatewaySdkServers } from "./gateway-sdk.js";
import { DEFAULT_DIRECT_TIMEOUT_MS, McpDirectClient, type RemoteMcpClient } from "./mcp-direct.js";
import { McpGateway, serviceSecrets, type GatewaySource } from "./mcp-gateway.js";
import { formatQuietHours, NOTIFICATIONS_DIR, NotificationStore } from "./notifications.js";
import { SuppressionStore } from "./notification-suppressions.js";
import { HaUrgencyStore, haUrgencyFeedback } from "./ha-urgency.js";
import { buildOneShotOptions, buildWebSearchOptions } from "./one-shot.js";
import { PermissionPolicy } from "./permissions.js";
import { PC_DIR, PcPermissionStore, pcPermissionView } from "./pc/permissions.js";
import { PcStateTracker } from "./pc-state.js";
import { watchServicesBlock } from "./pc/sites.js";
import { combineAvailability, pcToolAvailability, pcToolVisible } from "./pc/tool-availability.js";
import { pcService } from "./pc/tools.js";
import { claimPcTarget } from "./pc/direct.js";
import { GAME_MODE_NOTIFICATION, GAME_MODE_REFS, PC_GAME_MODE_OFF_TOOL } from "./pc/game-mode.js";
import type { PermissionCallback } from "./model-provider.js";
import { PcActionLog } from "./pc/action-log.js";
import { loadPcProbeConfig, PcReachProbe } from "./pc/reach-probe.js";
import { trackPcLastSeen } from "./pc/status-tool.js";
import { wakeService, wakeToolAvailability, type WakeNotice } from "./pc/wake-tool.js";
import { SERIES_DIR, SeriesStore } from "./series.js";
import { seriesService } from "./series-tool.js";
import { vacuumService } from "./vacuum-tool.js";
import { weatherService } from "./weather-tool.js";
import { loadYoutubeKey, YoutubeSearch } from "./youtube.js";
import { webSearchRunner, webSearchService, webSearchSettings, webSearchSystemPrompt } from "./web-search.js";
import { loadWakeConfig, WakeClient } from "./wake.js";
import { WAKEWORD_DIR, WakewordStore } from "./wakeword.js";
import { checkRouterServices, LEARNABLE_SERVICE, LIVE_CONTEXT_TOOL, type PcTargetClaim } from "./router-config.js";
import { rehearsalFeatures, startNotificationProducers } from "./rehearsal.js";
import { prefixLines, roleFeatures, roleLogPrefix, roleNotificationTitlePrefix, urgentSpeechEnabled } from "./role.js";
import { PassthroughRouter, TieredRouter, type Router, type TieredRouterOptions } from "./router.js";
import type { ProtocolFeature } from "./protocol.js";
import { createCoreServer } from "./server.js";
import { DevelopmentTab, NotificationCenter, Session, type Logger, type SessionGateWords, type SessionLearning } from "./session.js";
import { FcmClient } from "./push/fcm.js";
import { inboxItemClear, inboxItemPush, PushNotifier } from "./push/push.js";
import { PUSH_DIR, PushRegistrations } from "./push/registrations.js";
import { loadPushSettings } from "./push/settings.js";
import { onShutdownSignal, runShutdown, SHUTDOWN_SIGNALS } from "./shutdown.js";
import { PiperTtsClient, WhisperClient } from "./speech.js";
import { DailyUsageBudget } from "./usage-budget.js";
import { UsageLog } from "./usage-log.js";
import { VaultReader, vaultTools, type VaultRefresher } from "./vault.js";
import { setupVault } from "./vault-sync.js";
import { readCoreVersion } from "./version.js";

/** `[dev] ` in role dev (T21.1), set once the config is read; lines before that have none. */
let logPrefix = "";
const prefixed = (m: string): string => prefixLines(logPrefix, m);
const logger: Logger = {
  info: (m) => console.log(prefixed(m)),
  warn: (m) => console.warn(prefixed(m)),
};

/**
 * Tool sources of the Core MCP gateway (T7.y), in services.yaml order: enabled
 * remote MCP services (mirrored over `client`, the connection tier 0 shares),
 * the vault and, with a memory store, the memory tools.
 */
export function buildGatewaySources(
  cfg: CoreConfig,
  client: RemoteMcpClient,
  memory?: MemoryStore,
  env: NodeJS.ProcessEnv = process.env,
  /** Role dev: the memory write tools forward here instead of writing (docs/13 §7.7). */
  devWrites?: DevWriteSink,
  /** The Pi's vault sync (T18.3): adds `vault_refresh` to the vault tools. */
  vaultRefresher?: VaultRefresher,
): GatewaySource[] {
  const out: GatewaySource[] = [];
  for (const svc of cfg.services.services) {
    if (!svc.enabled) continue;
    if (svc.kind === "mcp" && svc.url) {
      out.push({
        kind: "remote",
        service: svc.name,
        client,
        timeoutMs: svc.timeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS,
        // Same URL and token the client connects with; kept in memory only, to mask them in error texts.
        secrets: serviceSecrets(svc.url, svc.tokenEnv ? env[svc.tokenEnv] : undefined),
      });
    } else if (svc.kind === "vault" && cfg.vaultDir) {
      const reader = new VaultReader({ root: cfg.vaultDir, allow: svc.allow ?? [], maxBytes: svc.maxBytes });
      out.push({ kind: "local", service: svc.name, tools: vaultTools(reader, vaultRefresher) });
    } else if (svc.kind === "memory" && memory) {
      out.push({ kind: "local", service: svc.name, tools: memoryTools(memory, devWrites) });
    }
  }
  return out;
}

/** Longest wait of a model session start for the remote services' first tool list (instructions). */
export const GATEWAY_SESSION_WAIT_MS = 3_000;

/**
 * SDK-side per-call limit for gateway tools. Everything a call can wait on
 * runs inside it, in the worst case one after the other: a list refresh for a
 * tool the cache lacks (one service timeout), the confirmation, a reconnect
 * and the call itself (one service timeout each), plus 10 s slack. The
 * gateway also refuses to forward a call approved too late for this limit
 * (`McpGateway.call`), so a timed-out call never runs on the service.
 */
export function gatewayCallTimeoutMs(cfg: CoreConfig): number {
  const slowest = Math.max(
    DEFAULT_DIRECT_TIMEOUT_MS,
    ...cfg.services.services.filter((s) => s.kind === "mcp" && s.enabled).map((s) => s.timeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS),
  );
  return slowest + cfg.confirmTimeoutMs + 2 * slowest + 10_000;
}

export async function main(): Promise<void> {
  const envFile = loadDotEnv();
  // Pi (systemd): secrets from $CREDENTIALS_DIRECTORY into a separate env object for the Core's own
  // consumers below; process.env (and so every child process) never holds them (T11.2). Without
  // CREDENTIALS_DIRECTORY `env` is process.env itself, as before.
  const creds = loadCredentials(process.env);
  const env = creds.env;
  // The credentials dir stays readable while the Core runs: no child process may learn its path.
  // subprocessEnv drops it for the Core's own model calls, but the SDK also runs helpers (e.g.
  // `git worktree list` in getSessionInfo) with the inherited process.env. A copy stays in `env`.
  delete process.env.CREDENTIALS_DIRECTORY;
  if (creds.dir) {
    logger.info(`[shadow-core] credentials: ${creds.loaded.length > 0 ? creds.loaded.join(", ") : "none"} from CREDENTIALS_DIRECTORY`);
  }
  const cfg = loadConfig(env);
  logPrefix = roleLogPrefix(cfg.role);
  if (cfg.roleWarning) logger.warn(`[shadow-core] ${cfg.roleWarning}`);
  // Role dev (docs/13 §7.7, T21.2/T21.5): the data folder is the Pi's mirror. Memory, dev-notes and
  // conversations are read there; the Core's own files go to `<data>/dev` (`layout.stateDir`), memory
  // and dev-notes writes to `devWrites`, and the guard refuses any other write into the data folder.
  const layout = dataLayout(cfg.dataDir, cfg.role);
  if (cfg.role === "dev") installDataWriteGuard(cfg.dataDir);
  // Role dev (T21.4, docs/13 §7.7 M7): the link to the Pi (SHADOW_DEV_PI_URL / SHADOW_DEV_PI_TOKEN). What the
  // Pi does not take (or with no link) is appended to dev/dropped-writes.jsonl; nothing is resent. Role prod:
  // not built, the settings are not read.
  const devLinkSettings = cfg.role === "dev" ? loadDevLinkConfig(env) : undefined;
  if (devLinkSettings?.warning) logger.warn(`[shadow-core] ${devLinkSettings.warning}`);
  const sinkLog = (level: "info" | "warn", m: string): void => (level === "warn" ? logger.warn(m) : logger.info(m));
  const devWrites = layout.readOnlyShared
    ? new DevLinkSink({
        ...(devLinkSettings?.config ? { config: devLinkSettings.config } : {}),
        dropped: new DroppedWriteSink({ stateDir: layout.stateDir, log: sinkLog }),
        log: sinkLog,
        clientVersion: readCoreVersion({ env: process.env }),
      })
    : undefined;
  // Extra plain addresses and the TLS listener (T11.6); refuses a partial or invalid setting before anything starts.
  const listeners = loadListenerConfig(env, { host: cfg.host, port: cfg.port, credentialsDir: creds.dir, repoRoot: REPO_ROOT });
  // Push notifications (T60). Not in role dev or rehearsal: the live Core sends them.
  const pushConfig = loadPushSettings(env, { credentialsDir: creds.dir });
  const pushOff = cfg.role === "dev" ? "role dev" : cfg.rehearsal ? "rehearsal" : pushConfig.off;
  // The song search of "X çal" (T35.3): off without its API key.
  const youtubeKey = loadYoutubeKey(creds.dir);
  // The TLS, FCM and YouTube key credentials are read by their own loaders above, not by credentials.ts.
  const ownReaders = [listeners, pushConfig, youtubeKey].flatMap((c) => c.consumedCredentials);
  const notRead = creds.ignored.filter((id) => !ownReaders.includes(id));
  if (notRead.length > 0) logger.info(`[shadow-core] credentials not read by the Core (not a variable name): ${notRead.join(", ")}`);
  for (const w of cfg.services.warnings) logger.warn(`[shadow-core] services.yaml: ${w}`);

  const tokens = loadDeviceTokens(env);
  for (const name of tokens.rejected) logger.warn(`[shadow-core] ${name} ignored: shorter than 16 characters`);
  for (const device of tokens.digests.keys()) {
    if (!isUsableDeviceName(device)) {
      logger.warn(`[shadow-core] device '${device}': name not usable as a file name (a-z, 0-9, '_', '-'); its POST /device/state gets 500`);
    }
  }
  if (tokens.digests.size === 0) {
    throw new Error("no device tokens configured (set at least one DEVICE_TOKEN_<NAME> in .env or as a credential); refusing to start");
  }

  // Vault tool is disabled without a vault dir.
  const vaultSvc = cfg.services.services.find((s) => s.kind === "vault");
  if (vaultSvc && !cfg.vaultDir) {
    vaultSvc.enabled = false;
    vaultSvc.disabledReason = "SHADOW_VAULT_DIR not set or not a directory";
  }

  // The assistant's write area and the vault sync (T18.2, T18.3; docs/13 §7.3). The sync runs only with
  // CORE_VAULT_SYNC on, role prod and a clone set up by setup-vault.sh (shadow.companionDir equal to
  // SHADOW_ASSISTANT_DIR); the PC Core never commits or pushes. Its refusal notification is raised in
  // rehearsal too (like the Claude login check): only this Core pushes the clone, nothing is raised twice.
  const vault = await setupVault({
    sync: cfg.vaultSync,
    vaultDir: cfg.vaultDir,
    companion: env.SHADOW_ASSISTANT_DIR,
    role: cfg.role,
    ...(creds.dir ? { credentialsDir: creds.dir } : {}),
    notifications: {
      raise: (input) => notificationCenter.raise(input),
      resolve: (source, key) => notificationCenter.resolve(source, key),
      openRef: async (source, key) => (await notificationStore.find(source, key))?.ref,
    },
    logger,
  });
  for (const w of vault.warnings) logger.warn(`[shadow-core] ${w}`);
  const vaultSync = vault.sync;

  // Memory (docs/06): CORE_MEMORY=off turns off the store, its tools, the brief and the frames.
  const memorySvc = cfg.services.services.find((s) => s.kind === "memory");
  if (memorySvc && !cfg.memory.enabled) {
    memorySvc.enabled = false;
    memorySvc.disabledReason = "CORE_MEMORY=off";
  }
  const memoryDir = join(cfg.dataDir, "memory");
  // Assigned below; the store's change callback restarts idle sessions when the brief changed.
  let registry: DeviceRegistry | undefined;
  const memory = cfg.memory.enabled
    ? new MemoryStore({
        dir: memoryDir,
        readOnly: layout.readOnlyShared,
        logger,
        onChange: (c) => {
          if (c.briefChanged) registry?.briefChanged();
        },
      })
    : undefined;

  // Web search (T43.3, docs/16 D8): on unless CORE_WEB_SEARCH turns it off. Off, the system prompt keeps
  // its "no internet" line, so it never promises a tool the session does not have.
  const webSearch = webSearchSettings(env);
  const webPrompt = webSearchSystemPrompt(readFileSync(cfg.systemPromptFile, "utf8"), webSearch.on);
  if (webPrompt.missing) logger.warn("[shadow-core] system prompt: the web search line was not found; the prompt is used unchanged");
  const systemPrompt = webPrompt.prompt;
  const escalationPrompt = readFileSync(join(cfg.systemPromptFile, "..", "tier1.md"), "utf8");
  const log = new ConversationLog(layout.stateDir, undefined, (m) => logger.warn(m), layout.extraConversationDirs);
  await log.ensureDir();

  // Phone-reported device state (T11): written by POST /device/state, read by the case_battery tool.
  const deviceState = new DeviceStateStore({
    dir: join(layout.stateDir, "device-state"),
    log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
  });
  const deviceService = deviceStateService(cfg.services.services, deviceState);
  if (!deviceService) logger.warn(`[shadow-core] services.yaml declares '${DEVICE_SERVICE_NAME}'; the built-in case_battery tool is off`);
  // Read before the health targets (with the agent channel on, whisper-svc / tts-svc follow the PC state, T13.3)
  // and before the gateway (the `shadow-pc` tools exist only with the channel).
  const agentConfig = loadAgentConfig(env);
  for (const w of agentConfig.warnings) logger.warn(`[shadow-core] ${w}`);
  // The PC permission list (docs/11 D3, T17.2): read once; a corrupt or unreadable file leaves it
  // unavailable (fail closed, nothing written) until a restart. Switching only for
  // CORE_PC_PERMISSION_DEVICES; unset = nobody. The `shadow-pc` tools read it through the narrow view only (T62.1).
  for (const d of cfg.pcPermissionDevices) {
    if (!tokens.digests.has(d)) logger.warn(`[shadow-core] CORE_PC_PERMISSION_DEVICES: '${d}' has no DEVICE_TOKEN_<NAME>; ignored in practice`);
  }
  const pcPermissions = new PcPermissionStore({
    dir: join(layout.stateDir, PC_DIR),
    managers: cfg.pcPermissionDevices,
    // T91: on without a first refusal, also on an installation that already has a list; the user can switch them off.
    defaultOn: GAME_MODE_REFS,
    log: (m) => logger.warn(m),
  });
  await pcPermissions.load(); // the first badge count, for /health `inbox`
  // The agent channel (T13.1) is built further down; the PC tools read it through this holder at call time.
  const pcChannel: { current?: AgentChannel } = {};
  // The PC state (docs/13 §2.1): the single source for its consumers (T13.2-T13.4); `off` until an agent says hello.
  const pcState = new PcStateTracker();
  // The PC action log (docs/11 D9, T30): one line per PC tool decision, kept 90 days (pruned here, at startup).
  const pcActions = agentConfig.config ? new PcActionLog(layout.stateDir, undefined, (m) => logger.warn(m)) : undefined;
  if (pcActions) void pcActions.prune();
  // The `shadow-pc` tools (T62.1): lock and the power actions over the agent channel. Only with /agent configured;
  // their levels are code-fixed (services.yaml cannot declare the name). The shared flow (docs/11 D4, D8, D9): T30.
  /** T91: an outcome of game mode that comes after its answer; the center is built further down (as `wakeNotify`). */
  const gameModeInbox: { center?: NotificationCenter } = {};
  // The user's series list (T35.2): the Core's own `shadow-series` tools, and read by `pc_watch`. Names are never logged.
  const seriesStore = new SeriesStore({ dir: join(layout.stateDir, SERIES_DIR), log: (m) => logger.warn(m) });
  await seriesStore.load();
  const seriesToolService = seriesService(seriesStore);
  // Health data from the phone (T101, docs/21). Not in role dev: the live Core's phone sends to the live Core.
  // load() finishes a delete that a crash cut, before the route opens.
  const healthData =
    cfg.role === "dev" ? undefined : new HealthStore({ dir: join(layout.stateDir, HEALTH_DIR), managers: cfg.devDevices, log: (m) => logger.warn(m) });
  await healthData?.load();
  // Its read-only `health` tool: summaries for the model (docs/21 D9).
  const healthToolService = healthData ? healthService(healthData, (m) => logger.warn(m)) : undefined;
  const songs =
    youtubeKey.key !== undefined
      ? new YoutubeSearch({ key: youtubeKey.key, log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)) })
      : undefined;
  if (agentConfig.config || youtubeKey.broken) {
    logger[youtubeKey.broken ? "warn" : "info"](`[shadow-core] song search: ${songs ? "on" : `off (${youtubeKey.off})`}`);
  }
  const pcToolService = agentConfig.config
    ? pcService({
        channel: () => pcChannel.current,
        permissions: pcPermissionView(pcPermissions),
        state: () => pcState.snapshot(),
        sites: { series: seriesStore, ...(songs ? { songs } : {}) },
        ...(pcActions ? { actions: pcActions } : {}),
        gameMode: {
          notify: async (notice) => gameModeInbox.center?.raise(notice),
          resolved: async () => gameModeInbox.center?.resolve(GAME_MODE_NOTIFICATION.source, GAME_MODE_NOTIFICATION.key),
        },
        log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
      })
    : undefined;
  // T35.1: which series / film services the model may use when the user names none; read-only through the narrow
  // view (docs/11 D3), in the user message of each model turn while `pc_watch` is offered (PC state `full`).
  const pcWatchView = pcPermissionView(pcPermissions);
  const pcWatchContext = () => (pcToolVisible("pc_watch", pcState.state) ? watchServicesBlock(pcWatchView) : undefined);
  // T36 (docs/11 D7): a tier-0 "‹hedef› aç" claims only a target that already has a row (on or off). Read only
  // (`targets()` returns a copy); a failure only means "not claimed", the router goes on.
  const pcTargetClaim: PcTargetClaim = (spoken, purpose) => {
    try {
      return claimPcTarget(spoken, pcPermissions.targets(), purpose);
    } catch {
      return undefined;
    }
  };
  // Waking the PC through wake-svc on this box (T65.1, docs/13 §4.4 option C). The token file is read per wake,
  // never logged. Without CORE_WAKE_URL / CORE_WAKE_TOKEN_FILE every wake answers `not_configured`.
  const wakeConfig = loadWakeConfig(env);
  for (const w of wakeConfig.warnings) logger.warn(`[shadow-core] ${w}`);
  const wakeClient = new WakeClient({
    ...(wakeConfig.config ? { config: wakeConfig.config } : {}),
    log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
  });
  // The `pc_wake` tool follows the PC state, so it exists only with /agent (without it the state is always `off`).
  // It also carries `pc_status` (T68.1): "is the PC on?" from the channel, shown in every state.
  const pcLastSeen = trackPcLastSeen(pcState);
  // T68.2: with CORE_PC_PROBE_ADDR, `pc_status` tries the PC's LAN address (a TCP attempt to CORE_PC_PROBE_PORT) while the
  // channel is down, to tell "on but Shadow not connected" apart. Unset: no network check, as before.
  const pcProbeConfig = loadPcProbeConfig(env);
  for (const w of pcProbeConfig.warnings) logger.warn(`[shadow-core] ${w}`);
  const pcProbe = pcProbeConfig.config ? new PcReachProbe(pcProbeConfig.config, { log: (m) => logger.warn(m) }) : undefined;
  /** Shutdown only (T79.3): tool use ids of cut wakes a failure notice already covers, so their own outcome is not raised too. */
  const reportedWakes = new Set<string>();
  let wakeNotify: ((notice: WakeNotice) => Promise<unknown>) | undefined = undefined;
  const wakeToolService = agentConfig.config
    ? wakeService({
        wake: wakeClient,
        state: () => pcState.state,
        // T68.3: after a sent wake the tool waits (~2 min at most) for the agent channel and says whether the PC came up.
        subscribe: (listener) => pcState.subscribe(listener),
        // T78.1: a wait cut off (a cancel, the limit of a turn without a socket) tells its outcome through the inbox instead.
        // The center is built further down (before any session opens); until then a notice is dropped.
        notify: async (notice) => wakeNotify?.(notice),
        reported: (toolUseId) => reportedWakes.has(toolUseId),
        log: (m) => logger.warn(m),
        status: {
          snapshot: () => pcState.snapshot(),
          agent: () => pcChannel.current?.agent() ?? null,
          lastSeen: pcLastSeen.get,
          ...(pcProbe ? { probe: () => pcProbe.probe() } : {}),
        },
      })
    : undefined;
  // One hold-off for a rejected HA_CORE_TOKEN (T20.1), shared by every user of that token: the MCP client,
  // the HA health check, the HA WebSocket client and the weather tool. HA counts each rejected token as a
  // failed login (ip_ban), so none of them retries it on every call or round.
  const haAuthGate = new AuthGate();
  // Outdoor weather (T43.2, docs/16): the read-only `weather` tool over HA's REST API; on only with
  // HA_URL, HA_CORE_TOKEN and HA_WEATHER_ENTITY (otherwise one info line). Level code-fixed `read`.
  const weatherToolService = weatherService({
    env,
    authGate: haAuthGate,
    log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
  });
  // The robot vacuum (T94): the `vacuum` tool with three fixed commands; needs Home Assistant's live context.
  const vacuumToolService = cfg.services.services.some((s) => s.name === LEARNABLE_SERVICE && s.enabled)
    ? vacuumService({
        env,
        authGate: haAuthGate,
        live: async (signal) => {
          // Only while the live context is a `read` tool, as every other read of the Core's own.
          if (policy.levelFor(`mcp__${LEARNABLE_SERVICE}__${LIVE_CONTEXT_TOOL}`).level !== "read") throw new Error("live context is not a read tool");
          return mcpClient.callTool(LEARNABLE_SERVICE, LIVE_CONTEXT_TOOL, {}, signal);
        },
        log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
      })
    : undefined;
  const agentCwd = join(layout.stateDir, "agent");
  const agentEnv = subprocessEnv(process.env);
  const usageLog = new UsageLog(layout.stateDir, undefined, (m) => logger.warn(m));
  // T73.1: created with the log, before anything appends to it, so no record is missed or counted twice.
  // Only the tiered router has a tier 3.
  const usageBudget =
    cfg.router && cfg.dailyBudgetUsd !== undefined
      ? new DailyUsageBudget({ limitUsd: cfg.dailyBudgetUsd, dataDir: layout.stateDir, log: (m) => logger.warn(m) })
      : undefined;
  if (usageBudget) usageLog.onRecord = (r) => usageBudget.add(r);
  // The `web_search` tool: a quarantined one-shot sub-query with only WebSearch, the tier-1 (fast) model,
  // the agent's environment (the machine's Claude login, or ANTHROPIC_API_KEY if set). Level code-fixed `read`.
  const webToolService = webSearchService({
    settings: webSearch,
    run: webSearchRunner({ queryFn: query, buildOptions: buildWebSearchOptions(agentCwd, agentEnv), model: cfg.models[1] }),
    usage: usageLog,
    log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
  });
  const gatedServices = [
    ...cfg.services.services,
    ...(deviceService ? [deviceService.def] : []),
    ...(pcToolService ? [pcToolService.def] : []),
    ...(wakeToolService ? [wakeToolService.def] : []),
    ...(weatherToolService ? [weatherToolService.def] : []),
    ...(vacuumToolService ? [vacuumToolService.def] : []),
    seriesToolService.def,
    ...(healthToolService ? [healthToolService.def] : []),
    ...(webToolService ? [webToolService.def] : []),
  ];
  const policy = new PermissionPolicy(gatedServices, { readOnly: cfg.readOnly });
  const authGates: ReadonlyMap<string, AuthGate> = new Map([["HA_CORE_TOKEN", haAuthGate]]);
  // One MCP client per remote service, shared by tier 0 and the gateway (one SSE connection).
  const mcpClient = new McpDirectClient(cfg.services.services, env, { authGates });
  // Dev-notes (tools.json, turns.json) and the Development tab over them (docs/08 T7.w.3/T7.w.4).
  // Every writer tells the tab, which recounts the badge (coalesced) and broadcasts `dev_count`.
  // Assigned once the learned-rule store exists (below).
  let devTab: DevelopmentTab | undefined = undefined;
  const devNotesDir = join(cfg.dataDir, "dev-notes");
  // Role dev: read from the mirror, changes forwarded to the Pi as `dev_note` (never written here).
  // Returns the settle promise (never rejects) so a group status change can wait for each write (T27).
  const devNoteForward = devWrites ? (op: DevNoteOp) => devWrites.forward("dev_note", op).catch(() => undefined) : undefined;
  const toolNotes = new DevNotes({ dir: devNotesDir, log: (m) => logger.warn(m), ...(devNoteForward ? { forward: devNoteForward } : {}) });
  const turnNotes = new TurnNotes({ dir: devNotesDir, log: (m) => logger.warn(m), ...(devNoteForward ? { forward: devNoteForward } : {}) });
  const recordTurnNote: Pick<TurnNotes, "record"> = {
    record: (input) => turnNotes.record(input).finally(() => devTab?.changed()),
  };
  // T28.3: the correction phrase's notes (role dev keeps none: `keepsMisunderstood` is false there).
  const recordMisunderstood: Pick<TurnNotes, "keepsMisunderstood" | "recordMisunderstood"> = {
    keepsMisunderstood: turnNotes.keepsMisunderstood,
    recordMisunderstood: (r) => turnNotes.recordMisunderstood(r).finally(() => devTab?.changed()),
  };
  const gateway = new McpGateway({
    // PC tools follow the PC state: hidden and refused when it cannot run them, cut off on a drop (T13.2).
    // The wake tool too, the other way round: shown only while the PC is `off` / `dev` (T65.1).
    availability: combineAvailability(pcToolAvailability(pcState), wakeToolAvailability(pcState)),
    sources: [
      ...buildGatewaySources(cfg, mcpClient, memory, env, devWrites, vaultSync),
      ...(deviceService ? [deviceService.source] : []),
      ...(pcToolService ? [pcToolService.source] : []),
      ...(wakeToolService ? [wakeToolService.source] : []),
      ...(weatherToolService ? [weatherToolService.source] : []),
      ...(vacuumToolService ? [vacuumToolService.source] : []),
      seriesToolService.source,
      ...(healthToolService ? [healthToolService.source] : []),
      ...(webToolService ? [webToolService.source] : []),
    ],
    classifier: policy,
    devNotes: {
      recordCatalog: (service, tools, exactRules) => toolNotes.recordCatalog(service, tools, exactRules).finally(() => devTab?.changed()),
    },
    turnNotes: recordTurnNote,
    log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
  });
  const gatewayTimeoutMs = gatewayCallTimeoutMs(cfg);
  const agent = new SdkAgentRunner({
    systemPrompt,
    escalationPrompt,
    mcpServers: (gate) =>
      createGatewaySdkServers(gateway, gate, {
        timeoutMs: gatewayTimeoutMs,
        log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
      }),
    cwd: agentCwd,
    env: agentEnv,
    stderr: (line) => logger.warn(`[shadow-core] sdk: ${line.trimEnd()}`),
  });

  // Claude login check (T20, docs/09 (d)): the CLI's credentials file every few minutes (no model call)
  // and login errors of model turns (sessions and the provider's one-shot calls report them).
  // Runs in rehearsal too (rehearsal.ts). Built before the provider so background calls at
  // startup are not lost; the notification port below is only used after `start()` (producers,
  // further down), when notificationCenter / notificationStore exist. Before that, reports only set state.
  const loginFileOff = fileCheckOff(process.env);
  const claudeLogin = new ClaudeLoginMonitor({
    notifications: {
      raise: (input) => notificationCenter.raise(input),
      resolve: (source, key) => notificationCenter.resolve(source, key),
      list: () => notificationStore.list(),
      suppressed: () => notificationCenter.suppressed(),
    },
    logger,
    credentialsFile: loginFileOff ? undefined : credentialsFile(process.env),
  });
  // The model provider: live sessions (persistent mode) and one-shot background calls (memory).
  // No MCP freshness check: the CLI only has in-process gateway servers; the
  // remote connection is the Core's own and reconnects on demand (mcp-direct.ts).
  const provider = new ClaudeSdkProvider({
    queryFn: query,
    buildOptions: (p) => agent.buildPersistentOptions(p),
    buildOneShotOptions: buildOneShotOptions(agentCwd, agentEnv),
    modelLogin: claudeLogin,
    session: {
      idleMs: cfg.agent.idleMin * 60_000,
      turnTimeoutMs: cfg.agent.turnTimeoutMs,
      log: (event, detail) => {
        if (event === "dead" || event === "send_failed" || event === "settle_failed") {
          logger.warn(`[shadow-core] agent ${event}: ${JSON.stringify(detail ?? {})}`);
        }
      },
    },
  });

  // Persistent per-device model sessions (docs/07 A1) with continuity (A4).
  // CORE_AGENT_PERSISTENT=off: no registry, every turn on the legacy runner.
  if (cfg.agent.persistent) {
    const store = new ContinuityStore({
      file: continuityFilePath(layout.stateDir),
      windowMin: cfg.agent.continuityMin,
      // Only Claude SDK transcripts can be checked here; another provider's pointer is kept as is.
      getSessionInfo: (id, owner) => (owner === provider.id ? getSessionInfo(id, { dir: agentCwd }) : Promise.resolve(true)),
      log: (level, m) => (level === "warn" ? logger.warn(`[shadow-core] ${m}`) : logger.info(`[shadow-core] ${m}`)),
    });
    registry = new DeviceRegistry({
      provider,
      model: cfg.router ? cfg.models[1] : cfg.model,
      continuity: continuityPort(store),
      continuityMin: cfg.agent.continuityMin,
      restartGuard: () => new RestartBackoff(),
      prewarm: cfg.agent.prewarm,
      // Read before every session start (prewarm included; tier 0 never waits on it):
      // a short wait for the remote services' first list, so the session's MCP
      // servers carry their instructions (HA's Assist prompt). A service that is
      // down costs at most GATEWAY_SESSION_WAIT_MS; its instructions then reach
      // the next session started after it answered.
      systemAppend: async () => {
        await gateway.whenListed(GATEWAY_SESSION_WAIT_MS);
        if (!memory) return "";
        const parts = [formatBrief(await memory.briefForPrompt()), formatLessons(await memory.lessonsForPrompt())];
        return parts.filter(Boolean).join("\n\n");
      },
      log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
    });
    if (cfg.router && Object.values(cfg.router.tierServices).some((v) => v !== undefined)) {
      logger.warn(
        "[shadow-core] router.yaml tierN.services: in persistent mode every service is loaded and the gate denies the others (no token saving)",
      );
    }
  }

  // Background extraction and compaction (docs/06), through the provider interface only.
  const background = new AbortController();
  let extractor: MemoryExtractor | undefined;
  // Role dev: no extraction (docs/13 §7.7): its writes and its cursors (memory/state.json) are the
  // Pi's, and the Pi extracts from its own conversations. Explicit notes still go through devWrites.
  if (memory && !layout.readOnlyShared) {
    extractor = new MemoryExtractor({
      store: memory,
      provider,
      dataDir: layout.stateDir,
      model: cfg.memory.model,
      maxRunsPerDay: cfg.memory.maxRunsDay,
      everyTurns: cfg.memory.everyTurns,
      usage: usageLog,
      logger,
      signal: background.signal,
    });
    await extractor.init();
  }
  const maintenance =
    registry || extractor
      ? new DeviceMaintenance({
          registry,
          extractor,
          provider,
          summaryModel: cfg.memory.model,
          compactAtTokens: cfg.memory.compactAtTokens,
          idleExtractMs: cfg.memory.idleMin * 60_000,
          // The summary reads the Core's own conversations (role dev: dev/conversations).
          dataDir: layout.stateDir,
          usage: usageLog,
          log: (level, m) => (level === "warn" ? logger.warn(m) : logger.info(m)),
        })
      : undefined;
  maintenance?.startup([...tokens.digests.keys()]);
  let router: Router;
  let direct: McpDirectClient | undefined;
  // Learned tier-0 rules (docs/08 T7.w.2): only with the tiered router, direct calls and router.yaml `learning.enabled`.
  let learnedRules: LearnedRuleStore | undefined;
  // The learned PC rules (T37): only with CORE_PC_LEARNING too (default off); else the file is not even read.
  let learnedPcRules: LearnedRuleStore | undefined;
  let learning: SessionLearning | undefined;
  // The write gate's router words (docs/14 decision 12): also with learning off.
  let gateWords: SessionGateWords | undefined;
  if (cfg.router) {
    gateWords = { domainWords: cfg.router.learning.keywords, denyNameWords: cfg.router.learning.denyNameWords };
    // `shadow-pc` and `shadow-wake` are built in (not in services.yaml): their rules (T36, T36.1) are live only with /agent configured;
    // `shadow-weather` (T43.2) only with HA_WEATHER_ENTITY; `shadow-web` (T43.3) unless CORE_WEB_SEARCH=off.
    const enabled = [
      ...cfg.services.services.filter((s) => s.enabled).map((s) => s.name),
      ...(pcToolService ? [pcToolService.def.name] : []),
      ...(wakeToolService ? [wakeToolService.def.name] : []),
      ...(weatherToolService ? [weatherToolService.def.name] : []),
      ...(vacuumToolService ? [vacuumToolService.def.name] : []),
      ...(webToolService ? [webToolService.def.name] : []),
    ];
    for (const w of checkRouterServices(cfg.router, enabled)) logger.warn(`[shadow-core] router.yaml: ${w}`);
    let learned: TieredRouterOptions["learned"];
    if (cfg.router.direct.enabled && cfg.router.learning.enabled) {
      const store = new LearnedRuleStore({ dir: join(layout.stateDir, LEARNED_RULES_DIR), config: cfg.router, log: (m) => logger.warn(m) });
      await store.load();
      const policy = learnPolicy(cfg.router, cfg.services.services);
      learned = { rules: () => store.snapshot(), targetFilter: learnTargetFilter(policy) };
      // A new candidate or a suspension changes the Development badge.
      learning = {
        store: {
          observe: (x) => store.observe(x).finally(() => devTab?.changed()),
          recordOutcome: (id, outcome, reason, counted) => store.recordOutcome(id, outcome, reason, counted).finally(() => devTab?.changed()),
          // Counts only (T75): the badge does not change.
          recordResult: (id, result, usedAt) => store.recordResult(id, result, usedAt),
        },
        policy,
        minObservations: cfg.router.learning.minObservations,
      };
      learnedRules = store;
      if (cfg.pcLearning && pcToolService && cfg.router.learning.pcTools.size > 0) {
        const pcStore = new LearnedRuleStore({ dir: join(layout.stateDir, LEARNED_RULES_DIR), config: cfg.router, kind: PC_LEARNED_RULES, log: (m) => logger.warn(m) });
        await pcStore.load();
        learned.pcRules = () => pcStore.snapshot();
        learning.pc = {
          store: {
            observe: (x) => pcStore.observe(x).finally(() => devTab?.changed()),
            recordOutcome: (id, outcome, reason, counted) => pcStore.recordOutcome(id, outcome, reason, counted).finally(() => devTab?.changed()),
            recordResult: (id, result, usedAt) => pcStore.recordResult(id, result, usedAt),
          },
          claim: pcTargetClaim,
          rows: () => pcPermissions.targets(),
        };
        learnedPcRules = pcStore;
      }
    }
    router = new TieredRouter({
      config: cfg.router,
      models: cfg.models,
      onUsage: (u) => void usageLog.append(u),
      learned,
      ...(pcToolService ? { pc: { claim: pcTargetClaim } } : {}),
      ...(vacuumToolService ? { vacuum: vacuumToolService.names } : {}),
      ...(usageBudget ? { tier3Open: () => usageBudget.tier3Open() } : {}),
    });
    direct = cfg.router.direct.enabled ? mcpClient : undefined;
  } else {
    const passthrough = new PassthroughRouter(cfg.model);
    router = { route: () => passthrough.route(), onUsage: (u) => void usageLog.append(u) };
  }
  // "Kuralı ekle" only for CORE_DEV_DEVICES; unset = nobody (fail closed, docs/08 decision 3).
  for (const d of cfg.devDevices) {
    if (!tokens.digests.has(d)) logger.warn(`[shadow-core] CORE_DEV_DEVICES: '${d}' has no DEVICE_TOKEN_<NAME>; ignored in practice`);
  }
  // Learned urgency of HA alerts (docs/09, T7.w.11.10): type key, counter, approved level; next to the inbox.
  const haUrgency = new HaUrgencyStore({
    dir: join(layout.stateDir, NOTIFICATIONS_DIR),
    log: (m) => logger.warn(m),
    onChange: () => devTab?.changed(),
  });
  // The suggestions card (T76.1, docs/19 D13): follows the tab's views; started with the producers below, once
  // the inbox it reaches through these closures exists. Not in role dev: the live Core has its own card.
  const decisions =
    cfg.role === "dev"
      ? undefined
      : new DecisionProducer({
          notifications: {
            raise: (input) => notificationCenter.raise(input),
            resolve: (source, key) => notificationCenter.resolve(source, key),
            list: () => notificationStore.list(),
          },
          logger,
        });
  devTab = new DevelopmentTab({
    rules: learnedRules,
    ...(learnedPcRules ? { pcRules: learnedPcRules } : {}),
    toolNotes,
    turnNotes,
    haUrgency,
    managers: cfg.devDevices,
    logger,
    ...(decisions ? { onView: (items, complete) => decisions.view(items, complete) } : {}),
  });
  await devTab.view(); // the first badge count, for /health `inbox`
  // The home's notification inbox (docs/08 T7.w.5); producers call notificationCenter.raise()/resolve() (docs/09).
  // T21.3: the development Core's `dev` items are capped, so they never fill the inbox for the Core's own producers.
  const notificationStore = new NotificationStore({
    dir: join(layout.stateDir, NOTIFICATIONS_DIR),
    log: (m) => logger.warn(m),
    sourceLimits: { [DEV_NOTIFICATION_SOURCE]: MAX_DEV_NOTIFICATIONS },
  });
  // Quiet hours (docs/09, T7.w.11.9): no urgent speech in this window (Core host local time).
  if (cfg.quietHoursWarning) logger.warn(`[shadow-core] ${cfg.quietHoursWarning}`);
  logger.info(`[shadow-core] quiet hours for urgent speech: ${cfg.quietHours ? formatQuietHours(cfg.quietHours) : "off"}`);
  // "Tekrar gösterme" records next to the inbox (docs/09, T7.w.11.7): source + key only.
  const notificationSuppressions = new SuppressionStore({ dir: join(layout.stateDir, NOTIFICATIONS_DIR), log: (m) => logger.warn(m) });
  // docs/13 §5.2 (T15.2): `agent://` base URLs go through the agent channel (built further down), http(s) ones as always.
  const speechFetch = agentAwareFetch(() => pcChannel.current, { timeoutMs: (name) => cfg.services.services.find((s) => s.name === name)?.timeoutMs });
  const ttsViaAgent = cfg.tts?.url?.startsWith(AGENT_URL_PREFIX) === true;
  for (const s of cfg.services.services) {
    if (s.enabled && s.url?.startsWith(AGENT_URL_PREFIX) && !agentConfig.config) {
      logger.warn(`[shadow-core] ${s.name} is set to ${s.url}, but /agent is off (CORE_AGENT_TOKEN, CORE_AGENT_SOURCE); it stays unavailable`);
    }
  }
  // Before the notification center: urgent speech asks it whether tts-svc is up (T80.1).
  const tts = new PiperTtsClient(cfg.tts?.enabled ? cfg.tts.url : undefined, cfg.tts?.timeoutMs, speechFetch);
  // T60: the phone's notifications while its app is closed; one line says why it is off.
  let push: PushNotifier | undefined;
  if (pushConfig.settings && pushOff === undefined) {
    const registrations = new PushRegistrations({ dir: join(layout.stateDir, PUSH_DIR), log: (m) => logger.warn(m) });
    await registrations.load((device) => tokens.digests.has(device));
    push = new PushNotifier({
      registrations,
      client: new FcmClient({ account: pushConfig.settings.account, log: (m) => logger.warn(m) }),
      firebase: pushConfig.settings.client,
      logger,
    });
    logger.info(`[shadow-core] push notifications: on (${registrations.names().length} device(s) registered)`);
  } else {
    const line = `[shadow-core] push notifications: off (${pushOff ?? "not configured"})`;
    if (pushConfig.broken) logger.warn(line);
    else logger.info(line);
  }
  const notificationCenter: NotificationCenter = new NotificationCenter({
    store: notificationStore,
    logger,
    quietHours: cfg.quietHours,
    // T80.1: a web page (no native voice) is asked to speak an urgent item only while tts-svc answers
    // (its voice list: cached 30 s, at most 5 s); else the item waits for a socket that can say it.
    // Through the agent the cached list does not count once the PC is gone.
    coreSpeechReady: () => coreSpeechReady(ttsViaAgent, pcChannel.current, () => tts.voices()),
    suppressions: notificationSuppressions,
    urgencyFeedback: haUrgencyFeedback(haUrgency),
    // CORE_REHEARSAL (T11.5): no urgent speech next to the live Core (second guard; producers below are not started).
    // Role dev (T21.7, docs/13 §7.7): no urgent speech either.
    urgentSpeech: urgentSpeechEnabled(cfg),
    // Role dev (T21.1): the development Core's own notifications are marked "[dev] ".
    titlePrefix: roleNotificationTitlePrefix(cfg.role),
    // Role dev (T21.1/T21.4): each raised item also goes to the Pi (`dev_notify`); it stays here either way.
    ...(devWrites ? { onRaised: devNotifyForwarder(devWrites) } : {}),
    // T60: each new item also goes to the phones (never both: `push` is off in role dev).
    // T97.2: and leaves them when it is resolved or deleted.
    ...(push ? { onRaised: inboxItemPush(push), onRemoved: inboxItemClear(push) } : {}),
  });
  await notificationCenter.refresh(); // the first unread count, for /health `inbox`
  wakeNotify = (notice) => notificationCenter.raise(notice); // T78.1 (wake tool above)
  gameModeInbox.center = notificationCenter;
  usageBudget?.start(notificationCenter);
  // Confirmed device names (docs/14 Decision 6, T4.4b): "Evet, hep bu" entries used by tier 0 and the
  // write gate, listed and deleted in the "Cihaz adları" panel. Independent of memory. A corrupt file is
  // quarantined (the Core starts with no confirmed names); the log carries ids and counts only.
  const confirmedNames = new ConfirmedNameStore({ dir: join(layout.stateDir, CONFIRMED_NAMES_DIR), log: (m) => logger.warn(m) });
  await confirmedNames.load();
  // Backup producer (docs/09 (a)): reads <data dir>/backup/status.json written by the backup script.
  // Startup adoption reads the store directly (the center's list drops the dedupe key).
  const backupProducer = new BackupProducer({
    statusFile: backupStatusPath(cfg.dataDir),
    warningsFile: join(layout.stateDir, NOTIFICATIONS_DIR, BACKUP_WARNINGS_FILE),
    notifications: {
      raise: (input) => notificationCenter.raise(input),
      resolve: (source, key) => notificationCenter.resolve(source, key),
      list: () => notificationStore.list(),
      suppressed: () => notificationCenter.suppressed(),
    },
    logger,
  });
  const tierServices = cfg.router?.tierServices;
  const stt = new WhisperClient(cfg.whisper?.enabled ? cfg.whisper.url : undefined, cfg.whisper?.timeoutMs, undefined, speechFetch);
  const lexicon = loadPronunciationsFile(cfg.pronunciationsFile);
  for (const w of lexicon.warnings) logger.warn(`[shadow-core] pronunciations.yaml: ${w}`);
  const pronunciations = lexicon.lexicon;

  // Built after the vault check above so a missing vault dir reads as disabled.
  const monitor = new HealthMonitor(buildHealthTargets(cfg.services.services, env, {
      vaultDir: cfg.vaultDir,
      ...(memory ? { memoryDir, memoryReadOnly: layout.readOnlyShared } : {}),
      authGates,
      fetchFn: speechFetch,
      // Without the agent channel the PC state never leaves `off`: no gate, the services are checked as before.
      ...(agentConfig.config ? { pcState } : {}),
    }), {
    intervalMs: cfg.healthIntervalMs,
    timeoutMs: cfg.healthTimeoutMs,
    logger,
  });
  // A PC state change shows the expected down (or the return to checking) without waiting for the interval.
  if (agentConfig.config) followPcState(monitor, pcState);
  // Service producer (docs/09 (b)): notifications from the monitor's shown status; adoption reads the store directly.
  const serviceProducer = new ServiceProducer({
    monitor,
    notifications: {
      raise: (input) => notificationCenter.raise(input),
      resolve: (source, key) => notificationCenter.resolve(source, key),
      list: () => notificationStore.list(),
      suppressed: () => notificationCenter.suppressed(),
    },
    logger,
  });
  // Game mode on the PC could not stop the old speech containers (docs/09 (e), T97.3).
  // Not in role dev: the live Core tells it, and both would reach the same inbox.
  const speechContainers = agentConfig.config && cfg.role !== "dev"
    ? new SpeechContainersProducer({
        state: pcState,
        notifications: {
          raise: (input) => notificationCenter.raise(input),
          resolve: (source, key) => notificationCenter.resolve(source, key),
          list: () => notificationStore.list(),
        },
        logger,
      })
    : undefined;
  // HA alerts producer (docs/09 (c)): HA's persistent notifications over a read-only WebSocket client;
  // off (one info line) without HA_URL / HA_CORE_TOKEN. Adoption reads the store directly.
  // CORE_REHEARSAL (T11.5): not even built, so no "ha alerts: on" line and no HA WebSocket client.
  const haAlerts = cfg.rehearsal ? undefined : createHaAlerts({
    env,
    notifications: {
      raise: (input) => notificationCenter.raise(input),
      resolve: (source, key) => notificationCenter.resolve(source, key),
      list: () => notificationStore.list(),
      suppressed: () => notificationCenter.suppressed(),
    },
    logger,
    urgency: haUrgency,
    authGate: haAuthGate,
  });

  // The agent channel /agent (T13.1): on only with CORE_AGENT_TOKEN and CORE_AGENT_SOURCE; a bad setting leaves it off.
  const coreVersion = readCoreVersion({ env: process.env });
  // The mirror's Pi side (docs/13 §7.4, T13.6): served over /agent only.
  const mirrorRoots = resolveMirrorRoots({ dataDir: cfg.dataDir, vaultDir: cfg.vaultDir, companion: env.SHADOW_ASSISTANT_DIR });
  if (agentConfig.config) for (const w of mirrorRoots.warnings) logger.warn(`[shadow-core] ${w}`);
  // GET /health `inbox` (loopback only) and `core_status.inbox`: the Development badge count and unread
  // notifications, no titles. `notificationsUnavailable`: the file could not be read, `notifications` is then
  // not a real count (T7.w.12). `pc`: PC permission rows not yet seen on the İzinler page (T17.2).
  const healthInbox = () => ({ dev: devTab?.open ?? 0, ...notificationCenter.healthInbox(), pc: pcPermissions.unseen });
  // The tray's status (docs/13 §1.8, T67): the numbers of loopback GET /health, sent over /agent after the
  // welcome and on every change (the triggers of `services`, `dev_count`, `pc_permissions_count` and the unread count).
  const coreStatus = agentConfig.config
    ? new CoreStatusSource(
        {
          version: coreVersion,
          services: () => coreStatusServices(cfg.services.services, monitor.snapshot()),
          inbox: healthInbox,
        },
        logger,
      )
    : undefined;
  if (coreStatus) {
    const changed = () => coreStatus.changed();
    monitor.subscribe(changed);
    devTab.subscribe(changed);
    pcPermissions.subscribe(changed);
    notificationCenter.subscribeInbox(changed);
  }
  const agentChannel = agentConfig.config
    ? new AgentChannel({
        config: agentConfig.config,
        state: pcState,
        logger,
        version: coreVersion,
        // docs/13 §7.7: the development Core starts with SHADOW_ROLE=dev (parsed in loadConfig).
        role: cfg.role,
        mirror: new MirrorProvider({ roots: mirrorRoots.roots }),
        ...(coreStatus ? { status: coreStatus } : {}),
      })
    : undefined;
  pcChannel.current = agentChannel;

  // The development Core's write link (T21.3, docs/13 §7.7): role prod only, with CORE_DEV_ROLE_DEVICES and
  // CORE_AGENT_SOURCE; writes go through this Core's own stores with origin "dev". Independent of the PC's
  // development switch. Listed devices are refused as normal clients even while the link is off.
  const devRoleConfig = loadDevRoleConfig(env, { role: cfg.role, tokens });
  for (const w of devRoleConfig.warnings) logger.warn(`[shadow-core] ${w}`);
  // A link token that is also another device's token would open a normal session as that device.
  const shared = sharedDevTokens(devRoleConfig.config.devices, tokens);
  if (shared.length > 0) {
    throw new Error(
      `CORE_DEV_ROLE_DEVICES: the token of '${shared.join("', '")}' is also another device's DEVICE_TOKEN_<NAME>; give the development Core link its own token. Refusing to start`,
    );
  }
  const devRole =
    devRoleConfig.config.devices.size > 0
      ? new DevRole({
          config: devRoleConfig.config,
          handlers: devWriteHandlers({
            ...(memory && !layout.readOnlyShared ? { memory } : {}),
            toolNotes,
            turnNotes,
            devNotesChanged: () => devTab?.changed(),
            notifications: notificationCenter,
          }),
          logger,
        })
      : undefined;

  // T73.2: requests at the usage limit wait for its reset, then run once, read only (limit-retry-run.ts).
  const delayedDeps: DelayedRunDeps = {
    agent,
    services: gatedServices,
    isLimitText: isUsageLimitText,
    router,
    stt,
    tts,
    log,
    logger,
    direct,
    tierServices,
    memory,
    turnNotes: recordTurnNote,
    gateWords,
    modelLogin: claudeLogin,
  };
  const limitRetry = cfg.limitRetry
    ? new LimitRetryQueue({
        run: (req, signal) => runDelayedRequest(delayedDeps, req, signal),
        raise: (input) => notificationCenter.raise(input),
        log: (m) => logger.info(m),
      })
    : undefined;

  // Scheduled jobs (T72, docs/19): read only, every one off until a device of CORE_DEV_DEVICES switches it on.
  // Not in role dev or rehearsal: they would double the cards of the live Core.
  const lightWords = cfg.router?.learning.keywords.light ?? [];
  // One tiny Haiku call per card finds a login that was revoked while nobody used the model.
  const loginDown = (signal: AbortSignal) => claudeLogin.probe(askModel(provider), signal);
  const jobDefs: JobDef[] = [morningSummary({ lightWords }), eveningCheck({ lightWords })].map((def) => withLoginLine(def, loginDown));
  const jobs =
    cfg.role === "dev" || cfg.rehearsal
      ? undefined
      : new JobRunner({
          defs: jobDefs,
          store: new JobStore({ dir: join(layout.stateDir, JOBS_DIR), defs: jobDefs, managers: cfg.devDevices, log: (m) => logger.warn(m) }),
          reader: (reads, signal) => createJobReader({ services: gatedServices, remote: mcpClient, gateway }, reads, signal),
          model: (def, signal) =>
            runModelJob(
              {
                agent,
                stt,
                tts,
                log,
                logger,
                modelLogin: claudeLogin,
                isLimitText: isUsageLimitText,
                services: gatedServices,
                model: cfg.router ? cfg.models[2] : cfg.model,
                onUsage: (u) => void usageLog.append(u),
                open: () => usageBudget?.tier3Open() ?? true,
              },
              def,
              signal,
            ),
          notifications: {
            raise: (input) => notificationCenter.raise(input),
            resolve: (source, key) => notificationCenter.resolve(source, key),
          },
          log: (m) => logger.info(m),
        });
  await jobs?.load();

  // "Hey Shadow" (T42, docs/20). Not in role dev: the tray keeps the head it was given last, and that is the live Core's.
  const wakeword =
    cfg.role === "dev" ? undefined : new WakewordStore({ dir: join(layout.stateDir, WAKEWORD_DIR), log: (m) => logger.warn(m), info: (m) => logger.info(m) });
  await wakeword?.load();

  const server = createCoreServer({
    tokens,
    ...(devRole ? { devRole } : {}),
    version: coreVersion,
    agent: agentChannel,
    logger,
    createSession: (info, send, checkpoint) =>
      new Session(
        {
          agent,
          registry,
          policy,
          router,
          stt,
          tts,
          log,
          conversationWindowMs: cfg.agent.continuityMin * 60_000,
          logger,
          confirmTimeoutMs: cfg.confirmTimeoutMs,
          direct,
          tierServices,
          pronunciations,
          memory,
          ...(devWrites ? { devWrites } : {}),
          maintenance,
          learning,
          turnNotes: recordTurnNote,
          misunderstood: recordMisunderstood,
          dev: devTab,
          notifications: notificationCenter,
          pcPermissions,
          // T35.1: the open series / film services, only while the model can use `pc_watch` at all.
          ...(pcToolService ? { pcTurnContext: pcWatchContext } : {}),
          // T36: PC tier-0 rules through the gateway's PC flow, with the session's own gate.
          ...(pcToolService && direct
            ? {
                pcDirect: {
                  call: (tool: string, args: Record<string, unknown>, gate: PermissionCallback, signal: AbortSignal, expectRowId?: string, grantOnce?: true) =>
                    gateway.call(pcToolService.def.name, tool, args, gate, {
                      signal,
                      ...(expectRowId !== undefined ? { expectRowId } : {}),
                      ...(grantOnce ? { grantOnce } : {}),
                    }),
                  state: () => pcState.state,
                },
              }
            : {}),
          ...(pcToolService
            ? {
                pcGameMode: {
                  off: (gate: PermissionCallback, signal: AbortSignal) => gateway.call(pcToolService.def.name, PC_GAME_MODE_OFF_TOOL, {}, gate, { signal }),
                  state: () => pcState.state,
                },
              }
            : {}),
          // T36.1: "bilgisayarı aç" through the gateway's `pc_wake`, with the session's own gate (also while the PC is off).
          ...(wakeToolService && direct
            ? {
                wakeDirect: {
                  call: (tool: string, args: Record<string, unknown>, gate: PermissionCallback, signal: AbortSignal) =>
                    gateway.call(wakeToolService.def.name, tool, args, gate, { signal }),
                  state: () => pcState.state,
                },
              }
            : {}),
          // T43.2: the weather tier-0 rules through the gateway's `weather`, with the session's own gate.
          ...(weatherToolService && direct
            ? {
                weatherDirect: {
                  call: (tool: string, args: Record<string, unknown>, gate: PermissionCallback, signal: AbortSignal) =>
                    gateway.call(weatherToolService.def.name, tool, args, gate, { signal }),
                },
              }
            : {}),
          // T94: the vacuum tier-0 rules through the gateway's `vacuum`, with the session's own gate.
          ...(vacuumToolService && direct
            ? {
                vacuumDirect: {
                  call: (tool: string, args: Record<string, unknown>, gate: PermissionCallback, signal: AbortSignal) =>
                    gateway.call(vacuumToolService.def.name, tool, args, gate, { signal }),
                },
              }
            : {}),
          ...(jobs ? { jobs } : {}),
          ...(healthData ? { health: healthData } : {}),
          ...(wakeword ? { wakeword } : {}),
          names: confirmedNames,
          gateWords,
          modelLogin: claudeLogin,
          ...(limitRetry ? { limitRetry } : {}),
          ...(push ? { push } : {}),
          wake: wakeClient,
          wakeReported: (toolUseIds) => {
            for (const id of toolUseIds) reportedWakes.add(id);
          },
        },
        info,
        send,
        checkpoint,
      ),
    // Name, flag, status and short detail code only: no URL or token leaves through /health.
    health: () => ({ services: publicServiceHealth(cfg.services.services, monitor.snapshot()) }),
    // Loopback requests only (the development Core's tray, scripts); the Pi's tray gets the same over /agent.
    inbox: healthInbox,
    devCount: devTab,
    pcPermissionsCount: pcPermissions,
    features: [
      "speech_stream",
      "speech_tuning",
      "usage_limit",
      ...(memory ? (["memory"] as ProtocolFeature[]) : []),
      "dev",
      // T28.3: `misunderstood` notes and their cause actions (role dev lists it too; its actions answer `not_allowed`).
      "dev_misunderstood",
      "notifications",
      "notifications_suppress",
      "ha_urgency_feedback",
      "pc_permissions",
      "pc_permissions_delete",
      // T93: only where a refused PC call can be run again without a model (`pcDirect` above).
      ...(pcToolService && direct ? (["pc_permission_offer"] as ProtocolFeature[]) : []),
      "names",
      "conversation",
      "conversation_new",
      ...(jobs ? (["jobs"] as ProtocolFeature[]) : []),
      ...(healthData ? (["health"] as ProtocolFeature[]) : []),
      ...rehearsalFeatures(cfg.rehearsal),
      // Role dev (T21.1): clients show the "GELİŞTİRME" band.
      ...roleFeatures(cfg.role),
      // Without the agent channel the PC state is never known (always `off`): no feature, no `pc` frame (T13.4).
      ...(agentConfig.config ? (["pc_status", "pc_game_mode"] as ProtocolFeature[]) : []),
      // T65.1: `pc_wake` reaches wake-svc only while waking is configured (otherwise it answers `not_configured`).
      ...(wakeClient.configured ? (["pc_wake"] as ProtocolFeature[]) : []),
      // T21.3: only while the write link can be accepted.
      ...(devRole?.enabled ? (["dev_role"] as ProtocolFeature[]) : []),
      ...(push ? (["push"] as ProtocolFeature[]) : []),
      ...(wakeword ? (["wakeword"] as ProtocolFeature[]) : []),
    ],
    serviceHealth: monitor,
    ...(agentConfig.config ? { pcState } : {}),
    // Role dev (T21.4): `dev_link` frames for the "[dev] Pi'ye ulaşılamıyor" band.
    ...(devWrites ? { devLink: devWrites } : {}),
    deviceState,
    ...(wakeword ? { wakeword } : {}),
    ...(push ? { push } : {}),
    ...(healthData ? { healthData: new HealthRoute({ store: healthData, logger }) } : {}),
  });
  const { port } = await server.listen(cfg.port, cfg.host);
  for (const host of listeners.extraHosts) await server.listenPlain(cfg.port, host);
  const tls = listeners.tls;
  const tlsListening = tls
    ? await server.listenTls({ host: tls.host, hostname: tls.hostname, port: tls.port, cert: tls.cert, key: tls.key, uiDir: tls.uiDir, frameOrigin: tls.frameOrigin })
    : undefined;

  logger.info(`[shadow-core] env file: ${envFile ? "loaded" : "not found (using process environment)"}`);
  logger.info(
    `[shadow-core] role: ${cfg.role}${cfg.role === "dev" ? " (development Core: log lines and notifications marked [dev], urgent notifications not spoken)" : ""}`,
  );
  // The backup script must resolve the same folder (docs/05, "Data folder"); backup.log shows its side.
  logger.info(`[shadow-core] data folder: ${cfg.dataDir} (${cfg.dataDirSource === "default" ? "default <repo>/.shadow-assistant" : `from ${cfg.dataDirSource}`})`);
  if (cfg.dataDirWarning) logger.warn(`[shadow-core] ${cfg.dataDirWarning}`);
  if (layout.readOnlyShared) {
    logger.info(
      `[shadow-core] role dev: own files under ${layout.stateDir}; memory and dev-notes read only (writes and notifications go to the Pi over ${devLinkSettings?.config ? "the link" : "no link (not configured)"}; what the Pi does not take is kept in dev/dropped-writes.jsonl); memory extraction off`,
    );
  }
  for (const s of cfg.services.services) {
    logger.info(`[shadow-core] service ${s.name} (${s.kind}): ${s.enabled ? "enabled" : `disabled${s.disabledReason ? ` — ${s.disabledReason}` : ""}`}`);
  }
  logger.info(
    `[shadow-core] router=${cfg.router ? "tiered" : "off"} models=1:${cfg.models[1]},2:${cfg.models[2]},3:${cfg.models[3]}`,
  );
  logger.info(
    `[shadow-core] daily usage threshold: ${usageBudget ? `$${cfg.dailyBudgetUsd} (about $${usageBudget.spentUsd.toFixed(2)} today, tier 3 ${usageBudget.tier3Open() ? "on" : "off"})` : "off"}; waiting for the usage limit: ${limitRetry && cfg.agent.persistent ? "on" : "off"}`,
  );
  logger.info(`[shadow-core] model=${cfg.model} readOnly=${cfg.readOnly} devices=${[...tokens.digests.keys()].join(",")}`);
  logger.info(
    `[shadow-core] agent=${cfg.agent.persistent ? `persistent (idle ${cfg.agent.idleMin} min, continuity ${cfg.agent.continuityMin} min, prewarm ${cfg.agent.prewarm ? "on" : "off"})` : "per-turn (legacy)"}`,
  );
  logger.info(
    `[shadow-core] pronunciations: ${lexicon.found ? `${pronunciations.entries.length} entries` : "file not found (none)"}`,
  );
  logger.info(
    `[shadow-core] memory: ${memory ? `on (model ${cfg.memory.model}, idle ${cfg.memory.idleMin} min, every ${cfg.memory.everyTurns} turns)` : "off"}; compaction: ${cfg.memory.compactAtTokens > 0 && registry ? `at ${cfg.memory.compactAtTokens} tokens` : "off"}`,
  );
  logger.info(`[shadow-core] learning: ${learnedRules ? `on (${learnedRules.snapshot().length} active learned rules)` : "off"}`);
  if (learnedPcRules) logger.info(`[shadow-core] learning of PC phrasings: on (${learnedPcRules.snapshot().length} active learned rules)`);
  else if (cfg.pcLearning) logger.warn("[shadow-core] CORE_PC_LEARNING is on, but the router, learning, direct calls, learning.pc_tools or /agent is off: no PC phrasing is learned");
  logger.info(
    `[shadow-core] development tab: ${devTab.open ?? 0} open; "Kuralı ekle" ${cfg.devDevices.length > 0 ? `for ${cfg.devDevices.join(",")}` : "off (CORE_DEV_DEVICES not set)"}`,
  );
  logger.info(
    `[shadow-core] pc permission list: ${pcPermissions.available ? `${pcPermissions.unseen} new` : "unavailable (PC commands refused)"}; switching ${cfg.pcPermissionDevices.length > 0 ? `for ${cfg.pcPermissionDevices.join(",")}` : "off (CORE_PC_PERMISSION_DEVICES not set)"}`,
  );
  for (const host of [cfg.host, ...listeners.extraHosts]) logger.info(`[shadow-core] listening on ws://${host}:${port}/ws`);
  if (tls && tlsListening) {
    logger.info(`[shadow-core] TLS listener on ${tlsListening.origins.map((o) => `${o}/`).join(" and ")} (UI files, /ws, /health; key from ${tls.keySource})`);
    if (!existsSync(join(tls.uiDir, "index.html"))) {
      logger.warn(`[shadow-core] UI folder ${tls.uiDir} has no index.html: the TLS listener answers 404 for the UI (set CORE_UI_DIR)`);
    } else logger.info(`[shadow-core] UI files from ${tls.uiDir}`);
    if (tls.frameOrigin) logger.info(`[shadow-core] UI may be framed by ${tls.frameOrigin} (CORE_UI_FRAME_ORIGIN)`);
  }
  for (const w of listeners.warnings) logger.warn(`[shadow-core] ${w}`);
  logger.info(
    `[shadow-core] development Core write link: ${devRole?.enabled ? `on for ${[...devRoleConfig.config.devices].join(",")} from CORE_AGENT_SOURCE` : "off"}`,
  );
  monitor.start();
  devWrites?.start();
  vaultSync?.start();
  logger.info(`[shadow-core] ${vault.status}`);
  // T18.5 (docs/13 §7.3): readable copies in Assistant/ (notes, memory summary, dev-notes, daily summary),
  // only where the sync runs (the Pi), so the PC Core never writes into the user's vault working copy.
  // Rendered from local data on the sync's interval, no model call; runs in rehearsal like the sync.
  const assistantContent = vaultSync
    ? new AssistantContent({
        sink: vaultSync,
        sources: {
          ...(memory ? { memory } : {}),
          devNotes: { tools: () => toolNotes.read(), turns: () => turnNotes.read() },
          notifications: notificationStore,
          conversationsDir: join(layout.stateDir, "conversations"),
        },
        intervalMs: vaultSync.intervalMs,
        logger,
      })
    : undefined;
  assistantContent?.start();
  logger.info(`[shadow-core] assistant content: ${assistantContent ? `on, every ${assistantContent.intervalMs / 60_000} min` : "off (vault sync off)"}`);
  // The health notes (docs/21 D8), likewise only where the sync runs; elsewhere the changed months just stay marked.
  const healthVault = vaultSync && healthData ? new HealthVault({ store: healthData, sink: vaultSync, logger }) : undefined;
  if (healthVault && healthData) healthData.onDeleted = () => void healthVault.run(true);
  healthVault?.start();
  // CORE_REHEARSAL (T11.5): none started; one warn line says what is off. The Claude login check
  // (T20) starts in both modes: the Pi's own login is not something the live PC Core reports.
  startNotificationProducers(cfg.rehearsal, [backupProducer, serviceProducer, haAlerts, decisions, speechContainers], logger, [claudeLogin]);
  logger.info(
    `[shadow-core] claude login check: on, every ${claudeLogin.intervalMs / 60_000} min (${loginFileOff ? `file check off: ${loginFileOff}; turn errors only` : "credentials file + turn errors"})`,
  );
  jobs?.start();
  logger.info(
    `[shadow-core] scheduled jobs: ${jobs ? (jobs.available ? jobs.list().map((j) => `${j.jobId} ${j.enabled ? jobTimesText(j) : "off"}`).join(", ") : "off (file could not be read)") : "not run in role dev or rehearsal"}`,
  );
  logger.info(
    `[shadow-core] health data: ${healthData ? (healthData.available ? `on, ${healthData.list().filter((i) => i.enabled).length} of ${healthData.list().length} types` : "off (files could not be read)") : "off (role dev)"}`,
  );
  // List the remote services once now, so the first session gets their tools and instructions.
  void gateway.warm();
  // The vacuum's names for the router (T94); a failed read is repeated by the first command that needs them.
  if (cfg.router?.direct.enabled) void vacuumToolService?.names.refresh();
  logger.info(`[shadow-core] mcp gateway: ${gateway.services.join(", ") || "no services"}`);
  logger.info(`[shadow-core] health checks every ${cfg.healthIntervalMs} ms (timeout ${cfg.healthTimeoutMs} ms)`);

  // SIGBREAK is Windows Ctrl+Break; onShutdownSignal runs the shutdown only once.
  // runShutdown: the closes in order (new work stops first) within
  // SHUTDOWN_CLOSE_BUDGET_MS, then every flush at once (even after a hanging
  // close), each failure logged; forced exit after SHUTDOWN_TIMEOUT_MS (T7.w.10h).
  onShutdownSignal(process, SHUTDOWN_SIGNALS, (signal) => {
    logger.info(`[shadow-core] shutting down (${signal})`);
    void runShutdown(
      {
        close: [
          // First: a job cut here is reported by the next start.
          { name: "scheduled jobs", run: () => jobs?.close() },
          // No delayed run starts any more, and what still waits is in the inbox before its flush.
          { name: "limit retry", run: () => limitRetry?.close() },
          { name: "maintenance", run: () => maintenance?.close() },
          { name: "background", run: () => background.abort() },
          { name: "health monitor", run: () => monitor.close() },
          { name: "backup producer", run: () => backupProducer.close() },
          { name: "service producer", run: () => serviceProducer.close() },
          { name: "speech containers producer", run: () => speechContainers?.close() },
          { name: "claude login check", run: () => claudeLogin.close() },
          { name: "ha alerts", run: () => haAlerts?.close() },
          // Before the sync: a run in progress may still queue a write.
          { name: "assistant content", run: () => assistantContent?.close() },
          { name: "health notes", run: () => healthVault?.close() },
          // Waits for a write or sync cycle in progress (each git call has its own time limit).
          { name: "vault sync", run: () => vaultSync?.close() },
          // Closes every socket; each session flushes its conversation log lines.
          { name: "server", run: () => server.close() },
          // Closes the model sessions and flushes the continuity pointers.
          { name: "device registry", run: () => registry?.close() },
          { name: "mcp gateway", run: () => gateway.close() },
          { name: "mcp client", run: () => mcpClient.close() },
          { name: "development tab", run: () => devTab?.close() },
          { name: "suggestions card", run: () => decisions?.close() },
          // Role dev: no new link connection; results in flight get a short grace, the rest dropped (dev/dropped-writes.jsonl).
          { name: "dev link", run: () => devWrites?.close() },
          { name: "pc permissions", run: () => pcPermissions.close() },
          // The retry read of an unreadable notifications file (T7.w.13); the flush below still runs.
          { name: "notification center", run: () => notificationCenter.close() },
        ],
        flush: [
          // First, so its raises are in the inbox chain before the notifications flush: answers whose "server"
          // close step was skipped or hangs (T79.3).
          { name: "turn handover", run: () => server.handOver() },
          { name: "usage log", run: () => usageLog.flush() },
          { name: "learned rules", run: () => Promise.all([learnedRules?.flush(), learnedPcRules?.flush()]) },
          // Coalesced turn notes not yet on disk.
          { name: "turn notes", run: () => turnNotes.flush() },
          // After the inbox changes in flight: coalesced or failed notification writes.
          { name: "notifications", run: () => notificationCenter.flush() },
          // After the handover's raises: the messages they cause are on their way by then.
          { name: "push", run: () => notificationCenter.flush().then(() => push?.close()) },
          { name: "ha urgency", run: () => haUrgency.flush() },
          // Writes are immediate; this waits for a switch still being written.
          { name: "pc permissions", run: () => pcPermissions.flush() },
          { name: "pc actions", run: () => pcActions?.flush() },
          // Sweeps and use counts whose write failed are retried once more.
          { name: "confirmed names", run: () => confirmedNames.flush() },
          // Role dev: writes still waiting for the Pi are dropped (dev/dropped-writes.jsonl), appends finished.
          // After the inbox and turn notes: a raise or note still in flight is dropped (`shutdown`) and its
          // append is awaited here, not cut off by the exit (onRaised runs inside the center's serialized raise).
          {
            name: "dev writes",
            run: async () => {
              if (!devWrites) return;
              await notificationCenter.flush();
              await turnNotes.flush();
              await devWrites.flush();
            },
          },
        ],
      },
      { log: (m) => logger.warn(m), exit: (code) => process.exit(code) },
    );
  });
}

main().catch((err: Error) => {
  console.error(prefixed(`[shadow-core] fatal: ${err.message}`));
  process.exit(1);
});
