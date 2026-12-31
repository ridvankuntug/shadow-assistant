import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AssistantController } from "../assistant/controller.ts";
import { canGrantPermission } from "../assistant/state.ts";
import { STORAGE_KEYS, type PlatformAdapter } from "../platform/types.ts";
import { ConfirmCard } from "../ui/ConfirmCard.tsx";
import { ConnectScreen } from "../ui/ConnectScreen.tsx";
import { Conversation } from "../ui/Conversation.tsx";
import { defaultCoreUrl } from "../ui/coreAddress.ts";
import { MESSAGE_CLOSE_LABEL, MINI_CONNECTION_LABEL, MINI_ENLARGE_LABEL, MINI_FALSE_WAKE_LABEL, noticeText } from "../ui/strings.ts";
import { MiniTalk } from "./miniTalk.ts";
import { keptTurn, miniContent, offersFalseWake, shownTurn, wakeBusy } from "./miniView.ts";
import type { TrayHost } from "./trayHost.ts";
import "./mini.css";

type Props = { adapter: PlatformAdapter; controller: AssistantController; host: TrayHost };

/** The connection form has no height of its own (it fills the window). */
const SETUP_HEIGHT = 520;

/**
 * The PC tray's mini window (T41.2, docs/13 §3.3): no scene and no menu, only what the last press led to. It tells
 * the tray how large it is and when there is nothing to show; the tray shows, sizes and hides the window.
 */
export function MiniApp({ adapter, controller, host }: Props) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const [talk] = useState(() => new MiniTalk(controller));
  const talkStatus = useSyncExternalStore(talk.subscribe, talk.status);
  const wakeReport = useSyncExternalStore(talk.subscribe, talk.wakeReport);
  const [coreUrl, setCoreUrl] = useState(() => adapter.storage.get(STORAGE_KEYS.coreUrl) ?? "");
  const [token, setToken] = useState(() => adapter.storage.get(STORAGE_KEYS.token) ?? "");
  const configured = coreUrl !== "" && token !== "";
  const [setup, setSetup] = useState(false);
  const [joining, setJoining] = useState(false);
  const [lastTurn, setLastTurn] = useState<string | null>(null);
  const [hover, setHover] = useState(false);

  const turn = shownTurn(state, lastTurn);
  const kept = keptTurn(state, lastTurn);
  if (kept !== lastTurn) setLastTurn(kept);
  const content = useMemo(
    () => miniContent({ state, talk: talkStatus, turn, setup, joining }),
    [state, talkStatus, turn, setup, joining],
  );
  const { view, listening, finished, linger } = content;
  const shown = view !== "hidden";
  // The tray forgets the pointer too when the window closes.
  if (!shown && hover) setHover(false);

  useEffect(() => talk.attach(), [talk]);
  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(() => {
    if (!configured) return;
    controller.connect(coreUrl, token);
    return () => controller.disconnect();
  }, [controller, configured, coreUrl, token]);
  // Shown again: skip the rest of a reconnect backoff.
  useEffect(() => {
    if (shown) controller.resume();
  }, [controller, shown]);

  /** Nothing of the last press stays on screen; a card or a running recording is not touched. */
  const forget = useCallback(() => {
    setLastTurn(null);
    setJoining(false);
    controller.dismissNotice();
  }, [controller]);

  useEffect(
    () =>
      host.onMessage((message) => {
        if (message.type === "pointer") {
          setHover(message.over);
          return;
        }
        if (message.type === "quiet") {
          controller.setQuiet(message.on);
          return;
        }
        if (message.type === "wakeModel") {
          // Without an answer the tray asks again with a later page.
          controller.wakeword.model().then(
            (m) => host.post({ type: "wakeModelFile", onnx: m.onnx }),
            () => {},
          );
          return;
        }
        if (message.type === "wake") {
          // Without a device key there is nothing to talk to; the form is for a key press.
          if (!configured) return;
          if (message.state === "audio") talk.wakeAudio(message.data);
          else if (message.state === "cancel") talk.wakeCancel();
          else {
            // What is being spoken comes back when nothing is said.
            if (controller.getState().playing === null) forget();
            setSetup(false);
            talk.wakeListening(message.report);
          }
          return;
        }
        forget();
        if (message.type === "cancel") talk.cancel();
        else {
          // Talking closes the connection form, unless there is no connection to talk over.
          setSetup(!configured);
          if (configured) talk.press();
        }
      }),
    [host, talk, controller, configured, forget],
  );

  // T42: the tray listens for "Hey Shadow" with the model and the head from here, and not while this page uses the sound itself.
  // `undefined`: the Core has not named one (yet), or does not know the wake word.
  const model = state.wakewordModel;
  useEffect(() => {
    if (model !== undefined) host.post({ type: "wakeModel", model });
  }, [host, model]);
  const head = state.wakewordHead;
  useEffect(() => {
    if (head !== undefined) host.post({ type: "wakeProfile", head });
  }, [host, head]);
  const { busy, speaking } = wakeBusy(state, talk.wakeRuns());
  useEffect(() => {
    host.post({ type: "wakeBusy", busy, ...(speaking ? { speaking } : {}) });
  }, [host, busy, speaking]);

  useEffect(() => {
    if (!finished || hover) return;
    const timer = setTimeout(() => {
      talk.cancel();
      forget();
    }, linger);
    return () => clearTimeout(timer);
  }, [finished, linger, hover, talk, forget]);

  // The card's own height, whatever the window's is now; again when it grows with the answer.
  const card = useRef<HTMLDivElement>(null);
  const posted = useRef("");
  const report = useCallback(() => {
    const height = view === "setup" ? SETUP_HEIGHT : view === "hidden" ? 0 : Math.ceil(card.current?.offsetHeight ?? 0);
    const key = `${view} ${height} ${listening}`;
    if (key === posted.current) return;
    posted.current = key;
    host.post({ type: "view", view, height, listening });
  }, [host, view, listening]);
  useLayoutEffect(() => {
    report();
    if (!card.current) return;
    const observer = new ResizeObserver(report);
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [report]);

  const close = () => {
    talk.cancel(false);
    controller.stop();
    setSetup(false);
    forget();
  };

  const falseWake = () => {
    // Looked at now, not as drawn: a click may come together with the end of the recording or with a card.
    const s = controller.getState();
    const report = talk.wakeReport();
    if (!offersFalseWake(s, report, shownTurn(s, lastTurn))) return;
    host.post({ type: "falseWake" });
    talk.dropFalseWake();
    // What was on screen before the wake comes back.
    if (keptTurn(s, lastTurn) === report?.turn) forget();
    else if (s.notice?.turnId === report?.turn) controller.dismissNotice();
  };

  if (!shown) return null;
  if (view === "setup") {
    return (
      <div className="mini-setup">
        <ConnectScreen
          initialUrl={coreUrl}
          initialToken={token}
          defaultUrl={defaultCoreUrl(adapter.clientKind, window.location)}
          error={state.connection.status === "unauthorized" ? noticeText("unauthorized") : undefined}
          onSubmit={(url, newToken) => {
            adapter.storage.set(STORAGE_KEYS.coreUrl, url);
            adapter.storage.set(STORAGE_KEYS.token, newToken);
            talk.cancel();
            forget();
            setSetup(false);
            setJoining(true);
            setCoreUrl(url);
            setToken(newToken);
            // Same values again: the effect does not run, so connect here.
            if (url === coreUrl && newToken === token) controller.connect(url, newToken);
          }}
          onCancel={close}
        />
      </div>
    );
  }
  const falseWakeButton = offersFalseWake(state, wakeReport, turn) && (
    <button type="button" className="mini-false-wake" title={MINI_FALSE_WAKE_LABEL} aria-label={MINI_FALSE_WAKE_LABEL} onClick={falseWake} />
  );
  return (
    <div
      ref={card}
      className={`mini mini-${view}`}
      // At once; the tray looks only once a second (and catches what the page gets no event for).
      onPointerMove={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
    >
      {view === "bubble" ? (
        <>
          <p className="mini-line" role="status">
            <span className={listening ? "mini-dot mini-dot-live" : "mini-dot"} aria-hidden="true" />
            {content.label}
          </p>
          {falseWakeButton}
        </>
      ) : (
        <>
          <header className="mini-bar">
            <span className="brand">SHADOW</span>
            {listening && <span className="mini-dot mini-dot-live" role="status" aria-label={content.label} />}
            <button type="button" className="btn btn-ghost" onClick={() => host.post({ type: "open" })}>
              {MINI_ENLARGE_LABEL}
            </button>
            {/* A card is answered with its own buttons. */}
            {!content.confirm && (
              <button type="button" className="btn btn-ghost" onClick={close}>
                {MESSAGE_CLOSE_LABEL}
              </button>
            )}
            {falseWakeButton}
          </header>
          {content.messages.length > 0 && (
            <Conversation
              messages={content.messages}
              canGrant={canGrantPermission(state)}
              onGrant={(offerId, scope) => controller.grantPermission(offerId, scope)}
            />
          )}
          {content.text !== null && (
            <p className="mini-text" role="status">
              {content.text}
            </p>
          )}
          {content.offline && (
            <button type="button" className="btn btn-ghost mini-connection" onClick={() => setSetup(true)}>
              {MINI_CONNECTION_LABEL}
            </button>
          )}
          {content.confirm && (
            <ConfirmCard
              key={content.confirm.requestId}
              confirm={content.confirm}
              onAnswer={(approved, remember) => controller.respondConfirm(approved, remember)}
            />
          )}
        </>
      )}
    </div>
  );
}
