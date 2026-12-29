import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  canGrantPermission,
  canPreviewVoice,
  canStartConversation,
  canStop,
  confirmPending,
  currentConfirm,
  derivePhase,
  devAvailable,
  devBadgeCount,
  hasFeature,
  memoryAvailable,
  healthAvailable,
  jobsAvailable,
  namesAvailable,
  notificationsAvailable,
  notificationsBadgeCount,
  notificationsSuppressAvailable,
  devMisunderstoodAvailable,
  notificationsUrgencyFeedbackAvailable,
  notificationsUnavailable,
  pcPermissionsAvailable,
  pcPermissionsBadgeCount,
  pcPermissionsDeleteAvailable,
  pcBand,
  pcBandOffersWake,
  gameModeBand,
  pcWakeOffered,
  rehearsalBand,
  devCoreBand,
  devLinkDownBand,
  versionBaseBand,
} from "./assistant/state.ts";
import { talksOnDevice, type AssistantController } from "./assistant/controller.ts";
import type { CoreFeature, SpeechTuning } from "./protocol/types.ts";
import { STORAGE_KEYS, type PlatformAdapter } from "./platform/types.ts";
import { PHASE_COLOR } from "./scene/phaseStyle.ts";
import { resolveQuality, type Quality } from "./scene/quality.ts";
import { AnswerPanel } from "./ui/AnswerPanel.tsx";
import { AppMenu } from "./ui/AppMenu.tsx";
import { startBackHandling, useBackLayer } from "./ui/backLayer.ts";
import { BackLevel } from "./ui/backStack.ts";
import { Band } from "./ui/Band.tsx";
import { ConfirmCard } from "./ui/ConfirmCard.tsx";
import { Composer } from "./ui/Composer.tsx";
import { ConnectScreen } from "./ui/ConnectScreen.tsx";
import { CoreScreenHost } from "./ui/CoreScreen.tsx";
import { CoreRetry } from "./ui/coreRetry.ts";
import { coreScreenView, watchCoreCheck, type CoreScreenAction } from "./ui/coreScreen.ts";
import { UpdateScreenHost } from "./ui/UpdateScreen.tsx";
import { runUpdateAction, updateScreenView, watchUpdate, type UpdateAction } from "./ui/updateScreen.ts";
import { defaultCoreUrl, trayCoreUrl } from "./ui/coreAddress.ts";
import { Conversation } from "./ui/Conversation.tsx";
import { DevPanel } from "./ui/DevPanel.tsx";
import { MemoryPanel } from "./ui/MemoryPanel.tsx";
import { NamesPanel } from "./ui/NamesPanel.tsx";
import { NotificationsPanel } from "./ui/NotificationsPanel.tsx";
import { notificationTarget } from "./ui/openedNotification.ts";
import { HealthSection } from "./ui/HealthSection.tsx";
import { JobsSection } from "./ui/JobsSection.tsx";
import { HistoryPanel, SettingsPanel } from "./ui/Panels.tsx";
import { PermissionsPanel } from "./ui/PermissionsPanel.tsx";
import { ServiceIndicator } from "./ui/ServiceIndicator.tsx";
import { serviceIssues, sttStatus } from "./ui/serviceHealth.ts";
import { watchGemini } from "./ui/gemini.ts";
import { CROWDED_FROM, measureTopbar, topbarIconCount, watchTopbar } from "./ui/topbar.ts";
import { VersionPanel } from "./ui/VersionPanel.tsx";
import { clearTrayHash, trayTarget, watchTrayHash } from "./ui/trayHash.ts";
import { VoicePicker } from "./ui/VoicePicker.tsx";
import { WakeSection } from "./ui/WakeSection.tsx";
import { WakeListener } from "./wake/listener.ts";
import { forgetModel } from "./wake/modelParts.ts";
import { SPEED_RANGE, STEPS_RANGE, tuningValue } from "./ui/voicePicker.ts";
import { dismissOutage, nextOutage, NO_OUTAGE, outageMessageVisible } from "./ui/connectionAlert.ts";
import { hideMessage, showMessage } from "./ui/kit/notify.tsx";
import { Stage } from "./ui/Stage.tsx";
import {
  connectionLabel,
  connectionMessage,
  MESSAGE_CLOSE_LABEL,
  reconnectNoticeText,
  devOpenText,
  NAMES_TITLE,
  noticeMessage,
  noticeText,
  notificationsUnreadText,
  PC_PERMISSIONS_TITLE,
  pcPermissionsUnseenText,
  PC_BAND_TEXT,
  pcWakeText,
  GAME_MODE_BAND,
  GAME_MODE_OFF_LABEL,
  GAME_MODE_OFF_PENDING,
  gameModeOffText,
  WAKE_PC_LABEL,
  REHEARSAL_BAND,
  DEV_CORE_BAND,
  DEV_LINK_DOWN_BAND,
  resolvedText,
  versionBaseBandText,
} from "./ui/strings.ts";

type Props = { adapter: PlatformAdapter; controller: AssistantController };

type Panel = "none" | "history" | "settings" | "memory" | "dev" | "notifications" | "connect" | "version" | "permissions" | "names" | "answer";

/** The Core feature a panel needs to be drawn (its render condition below); the rest always are. */
const PANEL_FEATURE: Partial<Record<Panel, CoreFeature>> = {
  dev: "dev",
  permissions: "pc_permissions",
  names: "names",
  notifications: "notifications",
};

/** The tray opens the UI at `#dev` / `#notifications` / `#permissions` (docs/08 §T7.w.4, §T7.w.5; docs/13 §3.3; ui/trayHash.ts). */
const atHash = (panel: "dev" | "notifications" | "permissions") => typeof window !== "undefined" && trayTarget(window.location.hash) === panel;
const atDevHash = () => atHash("dev");
const atNotificationsHash = () => atHash("notifications");
const atPermissionsHash = () => atHash("permissions");

/** The kit message key of the connection message box (T64.5). */
const CONNECTION_MESSAGE = "connection";
/** The kit message key of the "Bilgisayarı uyandır" answer (T65.2). */
const PC_WAKE_MESSAGE = "pc-wake";
const GAME_MODE_MESSAGE = "game-mode-off";

export default function App({ adapter, controller }: Props) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const phase = derivePhase(state);
  const confirm = currentConfirm(state);
  const onDevice = talksOnDevice(state, adapter);

  const visible = useSyncExternalStore(
    useCallback((cb: () => void) => adapter.onVisibilityChange(cb), [adapter]),
    () => adapter.isVisible(),
  );
  const reducedMotion = useMemo(() => adapter.prefersReducedMotion(), [adapter]);

  // The tray passes the development Core's address in the query (`?core=`, loopback ws only;
  // ui/coreAddress.ts). It wins over the stored address for this page only and is not stored:
  // the stored one is written only when the user presses "Bağlan" (saveConnection).
  const [coreUrl, setCoreUrl] = useState(
    () =>
      trayCoreUrl(adapter.clientKind, typeof window !== "undefined" ? window.location : undefined) ??
      adapter.storage.get(STORAGE_KEYS.coreUrl) ??
      "",
  );
  const [token, setToken] = useState(() => adapter.storage.get(STORAGE_KEYS.token) ?? "");
  const [quality, setQuality] = useState<Quality>(() =>
    resolveQuality(adapter.storage.get(STORAGE_KEYS.quality), adapter.deviceClass()),
  );
  const [voiceReplies, setVoiceReplies] = useState(() => adapter.storage.get(STORAGE_KEYS.voiceReplies) !== "0");
  // The Core speaks on every host (single voice), so the voice choice applies everywhere.
  const [voice, setVoice] = useState<string | null>(() => adapter.storage.get(STORAGE_KEYS.ttsVoice) || null);
  const [tuning, setTuning] = useState<SpeechTuning>(() => ({
    speed: tuningValue(adapter.storage.get(STORAGE_KEYS.ttsSpeed), SPEED_RANGE),
    steps: tuningValue(adapter.storage.get(STORAGE_KEYS.ttsSteps), STEPS_RANGE),
  }));
  // "Hey Shadow" (T42, docs/20): only the app on the phone or tablet listens in its page; on a PC the tray does.
  const wakeHere = adapter.kind === "android";
  const [wakeOn, setWakeOn] = useState(() => adapter.storage.get(STORAGE_KEYS.wakeword) !== "0");
  const [listener] = useState(() => new WakeListener(controller, async () => (await import("./wake/tools.ts")).listenerTools(controller.wakeword)));
  const wakeStatus = useSyncExternalStore(listener.subscribe, listener.status);
  const [panel, setPanel] = useState<Panel>("none");
  const closePanel = useCallback(() => setPanel("none"), []);
  const backToSettings = useCallback(() => setPanel("settings"), []);
  // Where closing the Development panel returns to (it opens from Settings or the badge).
  const [devFrom, setDevFrom] = useState<"none" | "settings">("none");
  const closeDev = useCallback(() => setPanel(devFrom), [devFrom]);
  // Where closing the answer returns to (T88.4: tapped in the inbox, or a system notification).
  const [answerFrom, setAnswerFrom] = useState<"none" | "notifications">("none");
  const [answerTurn, setAnswerTurn] = useState("");
  const closeAnswer = useCallback(() => setPanel(answerFrom), [answerFrom]);
  const openAnswer = (turnId: string, from: "none" | "notifications") => {
    setAnswerFrom(from);
    setAnswerTurn(turnId);
    setPanel("answer");
  };
  // The tapped system notification (T88.4, Android shell); kept until the inbox says what it is.
  const openedNotification = adapter.app?.openedNotification;
  const [openedId, setOpenedId] = useState(() => openedNotification?.current() ?? null);
  const [openedDone, setOpenedDone] = useState<{ id: string } | null>(null);
  // `#dev` asked for the Development panel; it opens once the Core offers it.
  const [devWanted, setDevWanted] = useState(atDevHash);
  // `#notifications` asked for the inbox; it opens once the Core offers it.
  const [notificationsWanted, setNotificationsWanted] = useState(atNotificationsHash);
  // `#permissions` asked for the İzinler page; it opens once the Core offers it (`pc_permissions`).
  const [permissionsWanted, setPermissionsWanted] = useState(atPermissionsHash);

  // Connect on start when a configuration is stored; reconnect when it changes.
  useEffect(() => {
    if (!coreUrl || !token) return;
    controller.connect(coreUrl, token);
    return () => controller.disconnect();
  }, [controller, coreUrl, token]);

  useEffect(() => {
    controller.setVoiceReplies(voiceReplies);
  }, [controller, voiceReplies]);

  useEffect(() => {
    controller.setVoice(voice);
  }, [controller, voice]);

  useEffect(() => {
    controller.setSpeechTuning(tuning);
  }, [controller, tuning]);

  // The settings panel needs the voice list: ask when it is open and none is
  // loaded (also after a reconnect, which resets the list).
  const voicesStatus = state.voices.status;
  const connectedNow = state.connection.status === "connected";
  useEffect(() => {
    if (panel === "settings" && connectedNow && voicesStatus === "idle") controller.requestVoices();
  }, [controller, panel, connectedNow, voicesStatus]);

  // The memory panel asks for the contents each time it opens, and again
  // after a reconnect (the welcome resets them).
  const memoryOn = memoryAvailable(state);
  useEffect(() => {
    if (panel === "memory" && memoryOn) controller.requestMemory();
  }, [controller, panel, memoryOn]);
  // Leaving the panel (closed, or replaced by another one, e.g. through
  // `#dev`) abandons its request: a late answer must not change anything.
  useEffect(() => {
    if (panel !== "memory") return;
    return () => controller.closeMemory();
  }, [controller, panel]);

  // The Development panel asks for the items each time it opens, and again
  // after a reconnect (the welcome resets them).
  const devOn = devAvailable(state);
  useEffect(() => {
    if (panel === "dev" && devOn) controller.requestDev();
  }, [controller, panel, devOn]);

  // The inbox asks for the list each time it opens (the badge comes from the
  // list sent after welcome and the broadcasts).
  const notificationsOn = notificationsAvailable(state);
  useEffect(() => {
    if (panel === "notifications" && notificationsOn) controller.requestNotifications();
  }, [controller, panel, notificationsOn]);

  // The İzinler page lists its rows each time it opens (and again after a
  // reconnect); a list with new rows is answered with `pc_permissions_seen` by
  // the controller while the page is open. Closing it stops that.
  const pcPermissionsOn = pcPermissionsAvailable(state);
  useEffect(() => {
    if (panel !== "permissions" || !pcPermissionsOn) return;
    controller.openPcPermissions();
    return () => controller.closePcPermissions();
  }, [controller, panel, pcPermissionsOn]);

  // The settings list the scheduled jobs each time they open, as the panel below.
  const jobsOn = jobsAvailable(state);
  useEffect(() => {
    if (panel === "settings" && jobsOn) controller.requestJobs();
  }, [controller, panel, jobsOn]);
  useEffect(() => {
    if (panel !== "settings") return;
    return () => controller.closeJobs();
  }, [controller, panel]);

  // And the health data types, in the same way.
  const healthOn = healthAvailable(state);
  useEffect(() => {
    if (panel === "settings" && healthOn) controller.requestHealth();
  }, [controller, panel, healthOn]);
  useEffect(() => {
    if (panel !== "settings") return;
    return () => controller.closeHealth();
  }, [controller, panel]);

  // The "Cihaz adları" panel lists the names each time it opens (and again
  // after a reconnect, which resets them); leaving it abandons its request.
  const namesOn = namesAvailable(state);
  useEffect(() => {
    if (panel === "names" && namesOn) controller.requestNames();
  }, [controller, panel, namesOn]);
  useEffect(() => {
    if (panel !== "names") return;
    return () => controller.closeNames();
  }, [controller, panel]);

  // The open panel for the hash listener (a hash for the open panel is dropped there).
  const panelRef = useRef<Panel>(panel);
  useEffect(() => {
    panelRef.current = panel;
  }, [panel]);
  useEffect(
    () =>
      watchTrayHash(
        window,
        () => panelRef.current,
        (target) =>
          target === "dev"
            ? setDevWanted(true)
            : target === "notifications"
              ? setNotificationsWanted(true)
              : setPermissionsWanted(true),
      ),
    [],
  );
  // Drop a consumed `#dev` / `#notifications` / `#permissions` once its panel opens, so the tray can target it again in this tab.
  useEffect(() => {
    clearTrayHash(window, panel);
  }, [panel]);
  // Open it once the Core offers it (state adjusted during render, no effect needed).
  if (devWanted && devOn) {
    setDevWanted(false);
    setDevFrom("none");
    setPanel("dev");
  }
  if (notificationsWanted && notificationsOn) {
    setNotificationsWanted(false);
    setPanel("notifications");
  }
  if (permissionsWanted && pcPermissionsOn) {
    setPermissionsWanted(false);
    setPanel("permissions");
  }

  // A tapped notification opens its answer (or the inbox) once the list is there (T88.4).
  useEffect(() => openedNotification?.onOpen(() => setOpenedId(openedNotification.current())), [openedNotification]);
  const openedTarget = openedId === null ? null : notificationTarget(state, openedId);
  if (openedTarget && openedId !== null) {
    setOpenedDone({ id: openedId });
    setOpenedId(null);
    if (openedTarget.panel === "answer") openAnswer(openedTarget.turnId, "none");
    else setPanel(openedTarget.panel);
  }
  // Only now: a page that is reloaded before this still finds it at the shell.
  useEffect(() => {
    if (openedDone) openedNotification?.clear(openedDone.id);
  }, [openedNotification, openedDone]);
  useEffect(() => {
    if (panel !== "answer") return;
    controller.openAnswer(answerTurn);
    return () => controller.closeAnswer();
  }, [controller, panel, answerTurn]);
  // Not in the Core's records (or it cannot be asked): the history, which the controller refreshes.
  if (panel === "answer" && state.answer?.status === "missing") setPanel("history");

  // Back in the foreground: skip the remaining reconnect backoff. Visibility
  // never touches a recording here: in a browser tab it keeps running while
  // hidden, and on Android the permission dialog pauses the activity too, so
  // stopping a recording on pause is the shell's job.
  useEffect(() => {
    if (!visible) return;
    controller.resume();
  }, [controller, visible]);

  // Asked at start and again on each return to the foreground; a failed open shows a hint (T16.3).
  const [geminiOn, setGeminiOn] = useState(() => adapter.gemini?.available() ?? false);
  useEffect(() => watchGemini(adapter, setGeminiOn, () => controller.geminiFailed()), [adapter, controller]);

  useEffect(() => () => controller.dispose(), [controller]);

  // Back (T64.7, ui/backStack.ts): the Android shell's Back key/gesture while a layer is open, and
  // Escape everywhere, close the top layer. A browser's own Back is left alone.
  const shellBack = adapter.app?.back;
  useEffect(() => startBackHandling(window, shellBack), [shellBack]);

  // Measured overflow guard (T51.3, ui/topbar.ts). Callback refs: the bar mounts only after the connect
  // screen, so the watch starts (and stops) with it. Undefined without ResizeObserver: the icon count decides.
  const [topbarEl, setTopbarEl] = useState<HTMLElement | null>(null);
  const [brandProbeEl, setBrandProbeEl] = useState<HTMLElement | null>(null);
  const [topbarActionsEl, setTopbarActionsEl] = useState<HTMLElement | null>(null);
  const [topbarTight, setTopbarTight] = useState<boolean | undefined>(undefined);
  // Layout effect: the first measurement lands before the first paint, no flash of the brand.
  useLayoutEffect(() => {
    if (!topbarEl || !brandProbeEl || !topbarActionsEl) return undefined;
    return watchTopbar({ bar: topbarEl, brandProbe: brandProbeEl, actions: topbarActionsEl }, measureTopbar, setTopbarTight);
  }, [topbarEl, brandProbeEl, topbarActionsEl]);

  const level = useCallback(() => Math.max(adapter.mic.level(), adapter.playback.level()), [adapter]);

  // The Core's home address (T65.2, Android shells): on the connect screen next to the address.
  const homeAddress = adapter.app?.homeAddress;
  const saveConnection = (url: string, newToken: string, home?: string) => {
    adapter.storage.set(STORAGE_KEYS.coreUrl, url);
    adapter.storage.set(STORAGE_KEYS.token, newToken);
    // After the address: the shell keeps the stored address when the page saves back the home
    // address it was shown, which it can tell only while the old home address is still stored.
    if (homeAddress && home !== undefined && home !== homeAddress.current()) homeAddress.set(home);
    // With the shell's addresses the form shows the away address, but the shell hands out the one
    // in use (the home address while it is selected, T64.1): connect to what it now answers.
    const active = (homeAddress && adapter.storage.get(STORAGE_KEYS.coreUrl)) || url;
    setCoreUrl(active);
    setToken(newToken);
    setPanel("none");
    // Same values again (e.g. after "unauthorized"): the effect will not
    // re-run, so reconnect explicitly.
    if (active === coreUrl && newToken === token) controller.connect(active, newToken);
  };

  const changeQuality = (q: Quality) => {
    adapter.storage.set(STORAGE_KEYS.quality, q);
    setQuality(q);
  };

  const changeVoice = (v: string | null) => {
    if (v) adapter.storage.set(STORAGE_KEYS.ttsVoice, v);
    else adapter.storage.remove(STORAGE_KEYS.ttsVoice);
    setVoice(v);
  };

  const changeTuning = (t: SpeechTuning) => {
    for (const [key, value] of [[STORAGE_KEYS.ttsSpeed, t.speed], [STORAGE_KEYS.ttsSteps, t.steps]] as const) {
      if (value === undefined) adapter.storage.remove(key);
      else adapter.storage.set(key, String(value));
    }
    setTuning(t);
  };

  const openSettings = () => {
    // Retry a list that could not be fetched last time.
    if (state.voices.status === "unavailable") controller.requestVoices();
    setPanel("settings");
  };

  const changeWake = (v: boolean) => {
    adapter.storage.set(STORAGE_KEYS.wakeword, v ? "1" : "0");
    setWakeOn(v);
  };

  const changeVoiceReplies = (v: boolean) => {
    adapter.storage.set(STORAGE_KEYS.voiceReplies, v ? "1" : "0");
    setVoiceReplies(v);
    if (!v) controller.stopSpeaking();
  };

  const openDev = (from: "none" | "settings") => {
    setDevFrom(from);
    setPanel("dev");
  };
  // Gemini hand-off (T15): only where the host can open it (the Android shell); never in a browser.
  const gemini = adapter.gemini;
  // Leaving for Gemini or the update screen: nothing listening or speaking behind; the running turn's text still arrives.
  const handOff = (open: () => void) => {
    controller.leaveForOtherApp();
    open();
  };
  // "Bilgisayarı uyandır" (T65.2): the Core wakes the PC (`pc_wake`), on every host whose Core offers
  // it. Suggested by the PC band while the PC is off, always in the menu (manual wake, also in
  // development mode); the answer is a message box. Not connected: the message says why.
  const wakePc = pcWakeOffered(state) ? () => void controller.wakePc() : undefined;

  const devCount = devBadgeCount(state);
  const unreadCount = notificationsBadgeCount(state);
  const inboxUnreadable = notificationsUnavailable(state);
  const pcUnseen = pcPermissionsBadgeCount(state);
  const pcBandState = pcBand(state);

  // The shell's Core screen (T64.6, Android only): the shell checks the Core and sends each result,
  // also a repeat, which brings a screen closed with "Adresi değiştir" back (as the native panel did).
  const coreCheck = adapter.app?.coreCheck;
  const [shellCore, setShellCore] = useState(() => coreCheck?.current() ?? null);
  // "Tekrar dene" (T83.1): "Bağlanıyor…" until the shell's next status.
  const [coreRetry] = useState(() => new CoreRetry());
  const coreRetryView = useSyncExternalStore(coreRetry.subscribe, coreRetry.view, coreRetry.view);
  const closeCoreScreen = () => {
    coreRetry.reset();
    setShellCore(null);
  };
  // Subscribes, then reads again: a status sent before the subscription is not lost.
  useEffect(
    () => (coreCheck ? watchCoreCheck(coreCheck, (s) => coreRetry.status(s, setShellCore)) : undefined),
    [coreCheck, coreRetry],
  );
  useEffect(() => () => coreRetry.reset(), [coreRetry]);
  const coreView = shellCore && coreScreenView(shellCore);
  const onCoreAction = (id: CoreScreenAction) => {
    if (!coreCheck) return;
    if (id === "retry") coreRetry.start(() => coreCheck.retry(), () => controller.coreReached());
    else if (id === "settings") coreCheck.openAppSettings();
    else {
      // Back to the page, at its connection settings (both Core addresses, T65.2).
      closeCoreScreen();
      setPanel("connect");
    }
  };

  // The shell's update screen (T64.6, Android only): opened by the launcher shortcut, the version
  // panel or an install result; the shell runs the flow and sends each state.
  const updateFlow = adapter.app?.update;
  const [shellUpdate, setShellUpdate] = useState(() => updateFlow?.current() ?? null);
  useEffect(() => (updateFlow ? watchUpdate(updateFlow, setShellUpdate) : undefined), [updateFlow]);
  const updateView = shellUpdate && updateScreenView(shellUpdate);
  const updateOpen = updateView !== null;
  // Like leaving for the old update screen: nothing keeps listening or speaking behind it.
  useEffect(() => {
    if (updateOpen) controller.leaveForOtherApp();
  }, [updateOpen, controller]);
  const onUpdateAction = (id: UpdateAction) => {
    if (updateFlow && shellUpdate) runUpdateAction(updateFlow, shellUpdate, id);
  };

  const status = state.connection.status;
  const unauthorized = status === "unauthorized";
  const connectScreen = !coreUrl || !token || unauthorized || panel === "connect";

  // T42: the settings use the microphone and the speaker themselves (examples, "Dene").
  const wakeHeld = connectScreen || panel === "settings" || updateOpen;
  useEffect(() => listener.attach(), [listener]);
  const noWakeModel = state.wakewordModel === null;
  useEffect(() => {
    if (noWakeModel) void forgetModel();
  }, [noWakeModel]);
  useEffect(() => listener.set({ enabled: wakeHere && wakeOn, visible, held: wakeHeld }), [listener, wakeHere, wakeOn, visible, wakeHeld]);

  // The connection message box (T64.5, ui/connectionAlert.ts): the explanation the top bar's short status
  // leaves out. Tracked here, above the connection screen's early return, so a user's close lasts the
  // whole outage. The outage follows the status during render (no extra frame with a stale box).
  const [outage, setOutage] = useState(NO_OUTAGE);
  const outageNow = nextOutage(outage, status);
  if (outageNow !== outage) setOutage(outageNow);
  const connMessage = outageMessageVisible(outageNow, connectScreen || coreView !== null || updateOpen)
    ? connectionMessage({
        connectedOnce: state.connectedOnce,
        coreUrl,
        attempt: state.connection.attempt,
      })
    : undefined;
  const connMessageTitle = connMessage?.title;
  const connMessageText = connMessage?.text;
  useEffect(() => {
    if (connMessageTitle === undefined || connMessageText === undefined) {
      hideMessage(CONNECTION_MESSAGE);
      return;
    }
    showMessage(
      CONNECTION_MESSAGE,
      { title: connMessageTitle, text: connMessageText, closeLabel: MESSAGE_CLOSE_LABEL },
      () => setOutage(dismissOutage),
    );
  }, [connMessageTitle, connMessageText]);
  useEffect(() => () => hideMessage(CONNECTION_MESSAGE), []);

  // The wake's answer (T65.2): a message box until the user closes it; a new press replaces it.
  // Not over the Core or update screen (as the connection message): its Back would close the
  // screen under it; it comes back with the page.
  const pcWakeShown = state.pcWake.shown;
  const pcWakeMessage = pcWakeShown && coreView === null && !updateOpen ? pcWakeText(pcWakeShown) : undefined;
  useEffect(() => {
    if (pcWakeMessage === undefined) {
      hideMessage(PC_WAKE_MESSAGE);
      return;
    }
    showMessage(PC_WAKE_MESSAGE, { title: WAKE_PC_LABEL, text: pcWakeMessage, closeLabel: MESSAGE_CLOSE_LABEL }, () =>
      controller.dismissPcWake(),
    );
  }, [pcWakeMessage, controller]);
  useEffect(() => () => hideMessage(PC_WAKE_MESSAGE), []);

  // The answer to "Oyun modunu kapat" (T91), shown the same way.
  const gameModeShown = state.gameModeOff.shown;
  const gameModeMessage = gameModeShown && coreView === null && !updateOpen ? gameModeOffText(gameModeShown) : undefined;
  useEffect(() => {
    if (gameModeMessage === undefined) {
      hideMessage(GAME_MODE_MESSAGE);
      return;
    }
    showMessage(GAME_MODE_MESSAGE, { title: GAME_MODE_OFF_LABEL, text: gameModeMessage, closeLabel: MESSAGE_CLOSE_LABEL }, () =>
      controller.dismissGameModeOff(),
    );
  }, [gameModeMessage, controller]);
  useEffect(() => () => hideMessage(GAME_MODE_MESSAGE), []);

  // What Back closes (T64.7), each as its own close button does. The side panel or the connection
  // settings on screen (their render conditions below), back to where it was opened from; the
  // connection screen shown for a missing or refused configuration is the main screen, not a layer.
  const panelFeature = PANEL_FEATURE[panel];
  const panelShown = connectScreen
    ? panel === "connect" && !!coreUrl && !!token && !unauthorized
    : panel !== "none" && (panelFeature === undefined || hasFeature(state, panelFeature));
  useBackLayer(panelShown, panel === "memory" || panel === "connect" ? backToSettings : panel === "dev" ? closeDev : panel === "answer" ? closeAnswer : closePanel);
  // The connection message: as its close button (closed for the rest of this outage).
  useBackLayer(connMessage !== undefined, () => setOutage(dismissOutage));
  // The wake message: as its close button.
  useBackLayer(pcWakeMessage !== undefined, () => controller.dismissPcWake());
  useBackLayer(gameModeMessage !== undefined, () => controller.dismissGameModeOff());
  // The Core screen: back to the page, as "Adresi değiştir" (the next check shows it again).
  useBackLayer(coreView !== null, closeCoreScreen, BackLevel.coreScreen);
  // The update screen: closed; a running step goes on in the shell and shows its result.
  useBackLayer(updateOpen, () => updateFlow?.cancel(), BackLevel.updateScreen);

  // Over everything, the connection screen too, as the native panel covered the whole page; the
  // page stays mounted underneath (CoreScreenHost), so the connection form keeps what was typed.
  // The update screen goes over that too (an update may be what fixes the connection).
  const withCoreScreen = (page: ReactNode) => (
    <UpdateScreenHost view={updateView} screenKey={shellUpdate?.state ?? "idle"} onAction={onUpdateAction}>
      <CoreScreenHost view={coreView} retry={coreRetryView} onAction={onCoreAction}>
        {page}
      </CoreScreenHost>
    </UpdateScreenHost>
  );

  if (connectScreen) {
    return withCoreScreen(
      <ConnectScreen
        initialUrl={coreUrl}
        initialToken={token}
        defaultUrl={defaultCoreUrl(adapter.clientKind, typeof window !== "undefined" ? window.location : undefined)}
        error={unauthorized ? noticeText("unauthorized") : undefined}
        onSubmit={saveConnection}
        onCancel={coreUrl && token && !unauthorized ? () => setPanel("none") : undefined}
        homeAddress={homeAddress}
      />,
    );
  }

  const connected = status === "connected";
  const notice = state.notice;
  const accent = PHASE_COLOR[phase];
  // Too many icons for a phone-wide bar: the brand text gives way (T16.3, ui/topbar.ts). The fallback
  // without a measurement (T51.3): a count on the "⋮" button (new İzinler rows) widens it like a badge,
  // counted as one more icon.
  const crowded =
    topbarIconCount({
      services: connected && serviceIssues(state.services) !== null,
      dev: devCount > 0,
      notifications: notificationsOn,
      gemini: gemini !== undefined && geminiOn,
    }) +
      (pcUnseen > 0 ? 1 : 0) >=
    CROWDED_FROM;

  return withCoreScreen(
    <div className={`app phase-${phase}`} style={{ "--accent": accent } as CSSProperties}>
      <header
        ref={setTopbarEl}
        className={
          topbarTight === undefined
            ? crowded
              ? "topbar topbar-crowded"
              : "topbar"
            : topbarTight
              ? "topbar topbar-tight"
              : "topbar"
        }
      >
        <span className="brand">SHADOW</span>
        {/* The brand's width for the measured guard: never hidden, out of the flow, unseen (T51.3). */}
        <span ref={setBrandProbeEl} className="brand brand-probe" aria-hidden="true">
          SHADOW
        </span>
        <span className={`conn conn-${status}`} role="status">
          <span className="conn-dot" aria-hidden="true" />
          {/* Short on purpose (T63): the retry countdown is in the chat's notice, not in the bar. */}
          <span className="conn-label">{connectionLabel(status, state.connectedOnce)}</span>
        </span>
        <nav ref={setTopbarActionsEl} className="topbar-actions">
          {/* Only while connected: after a disconnect the last list is stale. */}
          {connected && <ServiceIndicator services={state.services} />}
          {/* Inbox: always reachable with the Core feature; the count only while something is unread. */}
          {notificationsOn && (
            <button
              type="button"
              className="btn btn-icon notifications-badge"
              aria-label={
                inboxUnreadable
                  ? "Bildirimler: okunamadı"
                  : unreadCount > 0
                    ? `Bildirimler: ${notificationsUnreadText(unreadCount)}`
                    : "Bildirimler"
              }
              onClick={() => setPanel("notifications")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2Zm6-6V11a6 6 0 0 0-4.5-5.8V4.5a1.5 1.5 0 0 0-3 0v.7A6 6 0 0 0 6 11v5l-2 2v1h16v-1l-2-2Z" />
              </svg>
              {/* "!" while the Core cannot read its notifications file (the count is then unknown). */}
              {inboxUnreadable ? (
                <span className="dev-count" aria-hidden="true">
                  !
                </span>
              ) : (
                unreadCount > 0 && (
                  <span className="dev-count" aria-hidden="true">
                    {unreadCount > 99 ? "99+" : unreadCount}
                  </span>
                )
              )}
            </button>
          )}
          {/* A plain sparkle, not Google's logo. */}
          {gemini && geminiOn && (
            <button
              type="button"
              className="btn btn-icon gemini-btn"
              aria-label="Gemini'yi aç"
              title="Gemini'yi aç"
              onClick={() => handOff(() => gemini.open())}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2Z" />
              </svg>
            </button>
          )}
          {/* Rightmost, in the corner (T16.2); more entries will join later. */}
          <AppMenu
            items={[
              // Recent conversations and settings live here too, not as top bar icons (space on the phone).
              {
                id: "history",
                label: "Son konuşmalar",
                onSelect: () => {
                  controller.requestHistory();
                  setPanel("history");
                },
              },
              { id: "settings", label: "Ayarlar", onSelect: openSettings },
              // Manual wake (T22.2, through the Core since T65.2): with a Core that offers it, whatever the PC state.
              ...(wakePc ? [{ id: "wake", label: WAKE_PC_LABEL, onSelect: wakePc }] : []),
              // Development: only while something is open (also reachable from Ayarlar); its count joins the
              // "⋮" badge. A count only, never a notification or a sound.
              ...(devCount > 0
                ? [
                    {
                      id: "dev",
                      label: "Geliştirme",
                      onSelect: () => openDev("none"),
                      count: devCount,
                      countLabel: devOpenText(devCount),
                    },
                  ]
                : []),
              // Only with the Core feature `pc_permissions`; the count is the rows not yet seen (no sound, ever).
              ...(pcPermissionsOn
                ? [
                    {
                      id: "permissions",
                      label: PC_PERMISSIONS_TITLE,
                      onSelect: () => setPanel("permissions"),
                      count: pcUnseen,
                      countLabel: pcPermissionsUnseenText(pcUnseen),
                    },
                  ]
                : []),
              // Only with the Core feature `names`; no count (docs/14 Decision 8).
              ...(namesOn ? [{ id: "names", label: NAMES_TITLE, onSelect: () => setPanel("names") }] : []),
              { id: "version", label: "Güncelleme ve sürüm", onSelect: () => setPanel("version") },
            ]}
          />
        </nav>
      </header>

      <Stage phase={phase} status={status} quality={quality} active={visible} reducedMotion={reducedMotion} level={level} wake={phase !== "listening" && (wakeStatus === "listening" || wakeStatus === "failed") ? wakeStatus : undefined} />

      <section className="chat" aria-label="Konuşma">
        {/* Rehearsal Core (T11.5): stays while connected to it, goes with a welcome without `rehearsal`. */}
        {rehearsalBand(state) && <Band>{REHEARSAL_BAND}</Band>}
        {/* Development Core (T21.1): stays while connected to it, goes with a welcome without `dev_core`. */}
        {devCoreBand(state) && <Band>{DEV_CORE_BAND}</Band>}
        {/* Its link to the Pi is not up (T21.4): writes are kept in dev/dropped-writes.jsonl; goes when `dev_link` says connected. */}
        {devLinkDownBand(state) && <Band>{DEV_LINK_DOWN_BAND}</Band>}
        {/* Another X.Y than the Core (T12.3): informs only, the connection stays; a welcome without `version_base` removes it. */}
        {versionBaseBand(state) && <Band>{versionBaseBandText(controller.clientVersion, state.coreVersion)}</Band>}
        {/* The PC state (T13.4): off / no session / development mode; nothing in `full` or before the first `pc` frame. */}
        {pcBandState && (
          <Band>
            {PC_BAND_TEXT[pcBandState]}
            {wakePc && pcBandOffersWake(pcBandState) && (
              <button type="button" className="btn btn-ghost band-action" onClick={wakePc}>
                {WAKE_PC_LABEL}
              </button>
            )}
          </Band>
        )}
        {/* Game mode on the PC (T91), also when it was turned on from the tray: the way back while voice is off. */}
        {gameModeBand(state) && (
          <Band>
            {GAME_MODE_BAND}
            <button
              type="button"
              className="btn btn-ghost band-action"
              disabled={state.gameModeOff.pending}
              onClick={() => controller.gameModeOff()}
            >
              {state.gameModeOff.pending ? GAME_MODE_OFF_PENDING : GAME_MODE_OFF_LABEL}
            </button>
          </Band>
        )}
        <Conversation
          messages={state.messages}
          canGrant={canGrantPermission(state)}
          onGrant={(offerId, scope) => controller.grantPermission(offerId, scope)}
          canTalk={adapter.mic.available !== false}
        />

        {notice && (
          <div className="notice" role="alert">
            <p>{noticeMessage(notice)}</p>
            <button type="button" className="btn btn-ghost" onClick={() => controller.dismissNotice()}>
              Tamam
            </button>
          </div>
        )}
        {status === "incompatible" && (
          <div className="notice" role="alert">
            <p>{noticeText("incompatible")}</p>
          </div>
        )}
        {status === "reconnecting" && (
          <div className="notice notice-soft">
            <p>{reconnectNoticeText(state.connection.retryInMs)}</p>
            <button type="button" className="btn btn-ghost" onClick={() => controller.resume()}>
              Şimdi dene
            </button>
          </div>
        )}
        {!confirm && state.lastResolved && (
          <p className="resolved" key={state.lastResolved.requestId} role="status">
            {resolvedText(state.lastResolved.approved, state.lastResolved.by)}
          </p>
        )}
        {confirm && <ConfirmCard key={confirm.requestId} confirm={confirm} byVoice={!onDevice} onAnswer={(a, r) => controller.respondConfirm(a, r)} />}

        <Composer
          phase={phase}
          capture={state.capture}
          connected={connected}
          canStop={canStop(state)}
          stt={sttStatus(state.services)}
          onDevice={onDevice}
          confirming={confirmPending(state)}
          canTalk={adapter.mic.available !== false}
          onSendText={(t) => controller.sendText(t)}
          onTalkStart={() => void controller.startTalk()}
          onTalkStop={() => void controller.stopTalk()}
          justSentItself={() => controller.justSentItself()}
          onStop={() => controller.stop()}
          onNewConversation={canStartConversation(state) ? () => controller.newConversation() : undefined}
        />
      </section>

      {panel === "history" && (
        <HistoryPanel
          items={state.history}
          loaded={state.historyLoaded}
          connected={connected}
          onRefresh={() => controller.requestHistory()}
          onClose={closePanel}
        />
      )}
      {panel === "answer" && <AnswerPanel answer={state.answer} connected={connected} onClose={closeAnswer} />}
      {panel === "settings" && (
        <SettingsPanel
          quality={quality}
          voiceReplies={voiceReplies}
          reducedMotion={reducedMotion}
          coreUrl={coreUrl}
          voicePicker={
            <VoicePicker
              catalog={state.voices}
              chosen={voice}
              connected={connected}
              canPreview={canPreviewVoice(state)}
              preview={state.voicePreview}
              awaitingSpeech={state.awaitingSpeech}
              playing={state.playing}
              onChange={changeVoice}
              onPreview={(v) => controller.previewVoice(v)}
              onRetry={() => controller.requestVoices()}
              tuning={hasFeature(state, "speech_tuning") ? tuning : undefined}
              onTuning={changeTuning}
            />
          }
          wake={
            hasFeature(state, "wakeword") && (
              <WakeSection
                adapter={adapter}
                controller={controller}
                head={state.wakewordHead ?? null}
                model={state.wakewordModel}
                whileSpeaking={state.wakewordWhileSpeaking}
                connected={connected}
                here={wakeHere ? { on: wakeOn, status: wakeStatus, onChange: changeWake } : undefined}
              />
            )
          }
          // Hidden without the Core feature `jobs`; shown (disabled) while reconnecting.
          jobs={
            hasFeature(state, "jobs") && (
              <JobsSection
                jobs={state.jobs}
                connected={connected}
                onSet={(jobId, enabled, time, office) => controller.setJob(jobId, enabled, time, office)}
                onRetry={() => controller.requestJobs()}
              />
            )
          }
          health={
            hasFeature(state, "health") && (
              <HealthSection
                health={state.health}
                connected={connected}
                phone={adapter.health ?? (adapter.kind === "android" ? "old_app" : undefined)}
                onSet={(typeId, enabled) => controller.setHealth(typeId, enabled)}
                onDelete={(typeId) => controller.deleteHealth(typeId)}
                onRefresh={() => controller.requestHealth()}
              />
            )
          }
          onOpenMemory={memoryOn ? () => setPanel("memory") : undefined}
          onOpenDev={devOn ? () => openDev("settings") : undefined}
          devOpen={devCount}
          onQuality={changeQuality}
          onVoiceReplies={changeVoiceReplies}
          onChangeConnection={() => setPanel("connect")}
          onClose={closePanel}
        />
      )}
      {panel === "memory" && (
        <MemoryPanel
          memory={state.memory}
          connected={connected}
          available={hasFeature(state, "memory")}
          onRefresh={() => controller.requestMemory()}
          onDelete={(entryId) => controller.deleteMemoryEntry(entryId)}
          onClose={backToSettings}
        />
      )}
      {/* Hidden without the Core feature `dev` (e.g. after reconnecting to an older Core). */}
      {panel === "dev" && hasFeature(state, "dev") && (
        <DevPanel
          dev={state.dev}
          causeEnabled={devMisunderstoodAvailable(state)}
          connected={connected}
          onRefresh={() => controller.requestDev()}
          onAction={(itemId, action) => controller.devAction(itemId, action)}
          onClose={closeDev}
        />
      )}
      {/* Hidden without the Core feature `pc_permissions` (e.g. after reconnecting to an older Core). */}
      {panel === "permissions" && hasFeature(state, "pc_permissions") && (
        <PermissionsPanel
          permissions={state.pcPermissions}
          connected={connected}
          onRefresh={() => controller.requestPcPermissions()}
          onSwitch={(rowId, enabled) => controller.setPcPermission(rowId, enabled)}
          // T39: "Kaldır" only with the Core feature `pc_permissions_delete` (an older Core would refuse the frame).
          canDelete={pcPermissionsDeleteAvailable(state)}
          onDelete={(rowId) => controller.deletePcPermission(rowId)}
          onClose={closePanel}
        />
      )}
      {/* Hidden without the Core feature `names` (e.g. after reconnecting to an older Core). */}
      {panel === "names" && hasFeature(state, "names") && (
        <NamesPanel
          names={state.names}
          connected={connected}
          onRefresh={() => controller.requestNames()}
          onDelete={(nameId) => controller.deleteName(nameId)}
          onClose={closePanel}
        />
      )}
      {panel === "version" && <VersionPanel app={adapter.app} onCheckUpdates={handOff} onClose={closePanel} />}
      {/* Hidden without the Core feature `notifications`. */}
      {panel === "notifications" && hasFeature(state, "notifications") && (
        <NotificationsPanel
          notifications={state.notifications}
          connected={connected}
          canSuppress={notificationsSuppressAvailable(state)}
          canFeedback={notificationsUrgencyFeedbackAvailable(state)}
          onRefresh={() => controller.requestNotifications()}
          onAction={(id, action) => controller.notificationAction(id, action)}
          onOpenAnswer={(turnId) => openAnswer(turnId, "notifications")}
          onClose={closePanel}
        />
      )}
    </div>,
  );
}
