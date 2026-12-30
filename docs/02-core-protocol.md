# Core WebSocket protocol v1

The Core exposes one WebSocket endpoint that every client (web UI, Android
shell) uses. TypeScript types for all frames live in a single module:
[`core/src/protocol.ts`](../core/src/protocol.ts). The UI keeps its own copy in
`ui/src/protocol/types.ts`; tests hold the two together (see *Protocol examples*).

- Endpoint: `ws://<core-host>:<CORE_PORT>/ws` (default port `8700`, default bind `127.0.0.1`).
- Health: `GET http://<core-host>:<CORE_PORT>/health` →
  `200 {"status":"ok","service":"core","version":"…","services":[{"name":"…","enabled":true,"status":"down","detail"?:"timeout"}]}`
  (`status` and `detail` as in *Service health*; `status` is `unknown` before the first check round and
  `detail` is present only when the check set one. No URLs, tokens or error messages.)
  Only for requests from a loopback address (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`; the tray on the
  same machine) the body also has
  `"inbox":{"dev":<open>,"notifications":<unread>,"notificationsUnavailable":<bool>}`: the
  Development badge count (see *Development*), the number of unread notifications (see
  *Notifications*) and whether the notifications file could not be read on the last attempt
  (added in protocol 1 without a version bump, T7.w.12). While `notificationsUnavailable` is
  `true`, `notifications` is the last count read (0 if none since startup), not a real count:
  show the inbox as unreadable ("!"), not as empty. It turns `false` again with the next call
  that reads the file (a `notifications_list`, an action, a producer's call). Older Cores omit the field;
  treat a missing field as `false`. With the feature `pc_permissions` the object also has
  `"pc":<unseen>`: the PC permission rows not yet seen on the İzinler page (see *PC
  permissions*; added in protocol 1 without a version bump, T17.2; 0 while the list is
  unavailable). Numbers and a flag only, no titles. Remote callers get the body without `inbox`.
  The PC tray, which is not on the Pi Core's loopback, gets the same version, service lines and
  `inbox` counts (with `pc`) as the `core_status` frame on the agent channel `/agent` instead
  (T67, [docs/13 §1.8](13-pi-core-and-agents.md#18-core-status-for-the-tray-core---service)):
  sent after `agent_welcome` and whenever a value other than `checkedAt` changes; the PC
  service forwards it to the tray over its pipe, marked `stale` while the channel is down
  (docs/13 §3.2). Not a `/ws` frame; clients never see it.
- Device state: `POST http://<core-host>:<CORE_PORT>/device/state` (bearer token; see *Device state*).
- Device health: `GET` / `POST http://<core-host>:<CORE_PORT>/device/health` (bearer token; see *Device health*).
- Push registration: `GET` / `POST http://<core-host>:<CORE_PORT>/device/push` (bearer token; see *Push notifications*).
- Core proof: `POST http://<core-host>:<CORE_PORT>/device/prove` (no token): the Core shows that it knows the
  phone's token before the phone sends it over a connection without TLS (T104, [docs/22](22-core-proof.md)).
- Every frame is a JSON **text** frame with a `type` field. Binary frames are rejected.
- `id` is a client-generated turn id (string, 1–128 chars). The Core echoes it on
  every frame that belongs to that turn.
- Max frame size: 36 MB (base64 audio included). Max `text` length: 4000 chars.

## Authentication

1. The first client frame **must** be `hello`, sent within **5 s** of connecting.
2. The token goes in the `hello` frame, never in the URL.
3. On success the Core replies `welcome` followed by `state: idle` and, once the
   first health round has finished, `services` (see *Service health*).
4. On a missing/late/invalid hello or a wrong token the Core sends
   `{"type":"error","code":"unauthorized","message":"…"}` and closes with code **4401**.
5. An unsupported `protocol` number gets `error bad_request` and close code **4400**.
6. `hello.role` (optional, T21.3): absent for every client. `"dev"` opens the
   development Core's write link (see *Development Core link*); any other value
   gets `error bad_request` and close **4400**. A device listed in
   `CORE_DEV_ROLE_DEVICES` is refused (`unauthorized`, **4401**) when it says
   hello without `role:"dev"`.

Device tokens come from `DEVICE_TOKEN_<NAME>` environment variables (one per
device, at least 16 characters; empty values are ignored). The device name is
the lower-cased `<NAME>` (e.g. `browser`, `android`). Tokens are compared in
constant time and are never logged. Without any configured token the Core
refuses to start.

## Connection liveness

Two independent checks; neither needs anything new from a client (T79.5).

- **Client side:** the UI sends the `ping` frame every 20 s and closes with 4000
  (`no pong`) when no `pong` comes within 10 s, then reconnects.
- **Core side**, on every authenticated client socket and on the development Core's
  write link (T82.5; the link also pings from its own end): every **30 s** the Core looks whether
  any byte arrived since the last check. Any traffic counts: a `ping` frame, a
  pong, part of a large `audio` frame still being uploaded. If nothing arrived it
  sends a WebSocket **ping control frame** (not a JSON frame). After **2**
  unanswered pings the next check drops the connection, i.e. 90-120 s after the
  last byte. The session is then treated as for any other lost connection
  (*Turn handover*). A `hello` of the same device may find the dead socket earlier.

Every WebSocket implementation must answer a control ping (RFC 6455 §5.5.2);
browsers do it themselves, page JavaScript never sees it. Consequences:

- A client whose page is running is never pinged by the Core (its own 20 s `ping`
  is enough traffic). A connected but quiet one gets about one ping a minute.
- A phone whose app process is frozen in the background answers nothing. The
  Core keeps its connection for at least 60 s of that (up to 120 s, depending on
  when the last byte came); after that it finds the connection closed and
  reconnects. A running turn outlives the connection (*Turn handover*).
- Until a dead socket is dropped, notifications and urgent speech sent to it are
  lost for that client: at most about 2 minutes.

The Core's log line of a dropped socket reads
`disconnected (code 1006, closed by server (no answer to pings), after N s)`; a
connection the network or the phone's OS cut reads
`code 1006, connection lost without a close frame`.

## Turn handover

A phone that goes to the background loses its socket. Its running turn must not
be lost: it goes on for a limited time, and its answer goes to the same device's
next connection or, without one, to the notification inbox.

### Decision

**The `Session` object outlives its socket.** On a socket close with work
pending, the session is *detached* instead of closed. The next `hello` of the
same device is bound to that same session (*resume*) instead of a new one. The
turn, its confirm broker, `cancel`, the `busy` rule, the write gate's utterance
window and the conversation log all stay where they are; only the `send`
callback changes. No protocol frame or field, no stored-data change.

Rejected:

- *A new session that adopts the old one's turn*: confirm answers, `cancel`,
  voice answers and `busy` would all have to be forwarded between two sessions.
- *Only finish the turn and always use the inbox*: a 5 s network change would
  turn every answer into a notification, and the turn could not be stopped.
- *A client-sent resume token*: a protocol change that adds no safety; the
  device token already identifies the device.

**Same device** = the device name `authenticate()` returns for the token of this
`hello` (the name bound to the token, never `hello.client` or any other declared
value). Nothing is resumed before every `hello` check has passed; a failed
`hello` touches no session. `role:"dev"` links are never resumed. Two physical
devices that share one token are one device for the Core (already so for the
conversation); give each its own token.

### States and times

*Pending work* = a running turn, an utterance still being transcribed, or a
final answer not confirmed as delivered (below). A turn the user stopped is not
pending work.

| State | Event | Result |
|---|---|---|
| attached | socket closes, nothing pending | `close("socket_closed")`, as today |
| attached | socket closes, pending work | **detached**; the 120 s limit starts |
| detached | `hello` of the same device | **attached** (resume); timers stop |
| detached | turn ends normally or with an error | answer *held* until 15 s after the detach (at once if that is past), then to the inbox, then closed |
| detached | 120 s over, turn still running | turn aborted, failure notice to the inbox, closed |
| detached | turn ended by an earlier "Durdur" | closed, no notice |
| any | Core shutdown | see *Special cases* |

| Constant | Value | Why |
|---|---|---|
| `DETACHED_TURN_MAX_MS` | 120 s | Equals the default model attempt limit (`CORE_TURN_TIMEOUT_MS`) and `pc_wake`'s wait, so a normal turn ends by itself first. Counted from each detach. |
| `RECONNECT_GRACE_MS` | 15 s | The quick reconnects seen live take 0-15 s; they get the answer in the chat, not as a notification. |
| `TAKEOVER_PROBE_MS` | 3 s | Well under the UI's 10 s `welcome` timeout. |

They are code constants, not settings.

**Delivery check.** A write to a dead socket does not fail, so `send` proves
nothing. After a turn's final frames (`assistant_done`, or the turn's `error`;
not `tts_unavailable`) the server sends one WebSocket ping with a sequence number
as payload; its pong means everything before it arrived. Until then the session
keeps the final frames as *undelivered* (of the last 5 turns at most). A turn the
user stopped keeps nothing; one that was cut off without the user (its device
session closed) counts as failed.

**The old socket still looks open** (up to 120 s, *Connection liveness*). On a
`hello`, if attached sessions of the same device have pending work, the server
pings each and waits at most `TAKEOVER_PROBE_MS` (a second round follows when
another `hello` took the session meanwhile, so at most 6 s):

- pong or any received byte: a live second tab. It keeps its session, and the
  new socket gets a new one.
- silence, or the socket closes meanwhile: it is terminated and its session
  detached at once, so this `hello` can resume it.

Without such a session nothing is probed and `welcome` is as fast as today.
Frames the client sends during the probe are kept in order and handled after
`welcome` (at most 200 frames and one maximum frame size together, else close 1009). Of several detached sessions the one with the newest turn is resumed;
the others end in the inbox.

### What the client sees on resume

`welcome` carries the resumed session's `sessionId`. In place of the usual
`state idle` come:

1. `transcript` again, for a voice turn (it may have been lost);
2. turn running: `state` (`thinking` / `awaiting_confirm`), then
   `assistant_delta` with an empty `text` (names the running turn; left out for
   a turn that is being stopped), then each open `confirm_request`. An accepted
   message that is not a turn yet (still transcribed, or waiting for the old turn
   to stop) is named the same way, so it can be stopped; if no turn comes of it,
   `state idle` follows. While such messages still wait, every `state idle` is
   followed by their names again (`thinking`, empty deltas): a client takes `idle`
   as the end of all it knew. The `idle` is never left out, because a client holds
   its next message until the one it stopped is over;
3. answer held: the final frames, then `state idle`.

Then `services`, `pc` and the rest as usual.

- **Text.** If any delta was produced before the resume, no further delta is
  sent; `assistant_done` brings the full text and replaces the partial one
  (nothing is missing or doubled). Otherwise the turn streams normally.
- **Speech.** Nothing is spoken twice: once a delta was produced or a confirm
  summary spoken before the resume, or the client kind changed, the turn stays
  silent. A turn cut before its first word is spoken normally. A held answer is
  never spoken.
- `speech_prefs` count as off after a detach until the client sends them again;
  a detached session is not a notification listener or speaker.

### Confirmations

Nothing can be approved while detached. An open card keeps its `requestId` and
its original `expiresAt`; a card opened while detached gets the normal timeout.
On resume the still-open card is sent again and is answered as usual; if it
expires first the call is denied (`timeout`) and the answer says so. The time is
not extended: a late "evet" to an old question is the risk to avoid. The same
`requestId` in the same broker means one approval runs the call once. An "evet"
spoken to a socket that was lost before its transcription finished is not
applied, also when the device is back by then; the card is asked again. A "hayır"
is applied.

### Writes run once

- The turn is never restarted: a resume changes only the output.
- A write already started is not undone, also not on the 120 s limit.
- Today's UI never resends a turn: `client.send` drops frames while not
  connected, a queued turn is marked failed on disconnect, and ids are new per
  message. As a guard, a resumed session refuses a `user_text` / `audio` whose id
  it accepted before the detach (`busy` while that turn runs, else
  `bad_request`); it never starts a turn. A client must not resend by itself
  under a new id. (The last 200 accepted ids are remembered.)

### Stop and new messages

- `cancel` with the turn's id works on the resumed socket as on the old one.
- A new `user_text` / `audio` while a **resumed** turn runs and no card is open
  is a barge-in: the Core cancels the turn, waits for it to end, then starts the
  new one. The current UI does this itself by sending `cancel` first, but only
  for turns it knows; without this rule an older UI would get `busy` and could
  not stop the turn. It applies once per resume; a further message meanwhile is
  `busy`. With a card open the rules stay as today. The waiting message counts as
  pending work, and `cancel` with its id drops it.

### Inbox item

Raised at most once, from the held final frames, which are taken in the same
step that ends the session's resumability. So a turn goes to a session or to the
inbox, never both by design. (If the socket dies between an answer and its pong,
an already seen answer can come again; that is preferred to losing it.) Two
requests of one session, e.g. an unconfirmed answer and the turn after it, are
two items.

| | Answer | Failure (error, 120 s limit, shutdown) |
|---|---|---|
| `title` | `Yanıt hazır, geçmişe bak` | `İsteğin tamamlanamadı` |
| `body` | none | `Bağlantı koptu ve istek bitirilemedi.` and, if the gate allowed a write or confirm call in the turn, ` Başlamış bir işlem yapılmış olabilir; yeniden istemeden önce kontrol et.` |

`source: "turn"`, `urgency: "normal"` (never spoken), no key: every item is its
own event, and "Tekrar gösterme" must not leave a record behind. An empty answer
has the title `İstek bitti, yanıt metni yok`. No item has `spoken`. The answer item
carries the turn's id (`turnId`, T88.4), so a tap can open the answer itself.

**Privacy (T82.1).** The inbox is shared by the home: an item is broadcast to every
authenticated device and may show as a system notification. So the item, also as
stored on disk, holds neither the question nor the answer; no log line holds either.
The answer is in the conversation history, which a user opens on purpose. If its log
line could not be written, it is written once more before the item is raised; if that
fails too, the item is a failure (`Yanıt sohbet geçmişine kaydedilemedi.`). At shutdown
a write that is still running counts as done. The answer is never sent as a turn to
another device's session. Items raised before T82.1 keep their text until deleted.

### `pc_wake` (T78.1)

A lost socket no longer cancels the turn, so `pc_wake` keeps waiting inside its
call and the turn's own answer tells the outcome. The tool's detached notice
(`notifyLater`) stays unchanged for a wait that is really stopped: "Durdur" (the
outcome still comes, user decision) and the 120 s limit. To avoid two items, the
limit raises no failure notice when a `pc_wake` call is open at that moment. At
shutdown the detached wait dies with the process, so the failure notice is raised
and an outcome of that same call that still comes in the last seconds is not. The
outcome of another wake, stopped earlier, still is.
The outcome of a wake whose request itself fails exactly when the limit cuts it
off is not reported.

### Special cases

- **Voice turn:** a fully received utterance is still transcribed and run. A
  failed or empty transcription while detached is held like a turn error.
- **Tier 0:** the same path; nothing special.
- **Core shutdown:** a detached session raises its held answer, or aborts its turn
  and raises the failure notice, before `session_end`. This happens in the
  `server` close step, or in the flush phase when that step ran out of time; the
  notification flush comes after it. An attached session
  aborts its running turn without an item (its client sees the close), but an
  answer not confirmed as delivered is raised: its socket may be dead.
- **Two live tabs:** an existing session is never moved. If one tab closes
  mid-turn and no new socket comes, the answer goes to the inbox, which the other
  tab sees. Until then a model turn in the other tab gets `busy` (one model turn
  per device), at most 120 s.
- **Log and memory:** one session, one log file, one `user`, `assistant`, `usage`
  and `session_end`. `endActivity` and `maintenance.turnEnded` still run once, in
  `runTurn`; the device counts as busy meanwhile, so no compaction or prewarm
  runs beside the turn. A resume writes no log entry, only a Core log line.
- **Older clients:** need nothing. They see the final text, can answer the card,
  and a new message stops the turn; only the "Durdur" button is missing for a
  resumed turn.

### Known gaps

- An utterance spoken to an open card and still transcribed at a resume is not
  named (it is taken as the card's answer). If the card's turn ends first and the
  utterance becomes a turn of its own, "Durdur" appears only with its first text.
- The UI follows one message at a time: with two utterances still transcribed,
  "Durdur" stops the first named one, and the other can be stopped after it.

### Tasks

Built in T79.3.

1. [x] **`core/src/session.ts`: detach and resume.** Durum: done
   - [x] `send` and the client info become replaceable; add `pending`, `detached`,
     `drop()` (returns the promise settled when the session has ended),
     `resume(client, send, checkpoint)`, `delivered(seq)`.
     `close(reason)` stays the full stop.
   - [x] One helper for final frames (every `assistant_done` and turn / utterance
     error); it keeps them as undelivered and calls `checkpoint(seq)`.
   - [x] Turn flags: output started, resumed, write allowed, `pc_wake` open
     (read before the abort, which closes the call).
   - [x] Timers (injectable for tests), inbox item, shutdown path; add `raise` to
     the session's `notifications` dependency.
   - [x] Confirm, barge-in and repeated-id rules above.
2. [x] **`core/src/server.ts`, `core/src/ws-liveness.ts`: binding** (needs 1).
   Durum: done
   - [x] `probe()` in `ws-liveness.ts`; ping / pong for the delivery check.
   - [x] `hello`: probe, resume or create, early-frame queue; recheck
     `shuttingDown` and the socket's state after the wait.
   - [x] `close` event: `drop()`, at most once per connection, never on a session
     already bound to a newer socket. A detached session stays in `sessions`
     until it has ended. Session stubs in existing tests get a `drop`.
3. [x] **`core/src/pc/wake-tool.ts`: header comment only** (needs 1). Durum: done
4. [x] **Docs** (needs 1-3): remove the "not built" note here; update *Connection
   liveness*, *Turn lifecycle*, *Confirmation flow* (socket close no longer
   denies), the `source` list in *Notifications*, and `docs/09`.
   Durum: done
5. [x] **UI** (`ui/src/assistant/state.ts`, `controller.ts`,
   `ui/src/ui/strings.ts`; reaches the phone with the next app release):
   without it a resumed turn has no "Durdur" button.
   Durum: done
   - [x] A frame of an unknown, not cancelled turn while `serverState` is not
     `idle` makes it the active turn, so "Durdur" appears.
   - [x] An empty `assistant_delta` for a turn cancelled here means the `cancel`
     was lost: send it again.
   - [x] Source label `turn`: "Yanıt".

No Android (Kotlin) change.

### Tests

New `core/test/session-handover.test.ts` (fake timers) and
`core/test/server-handover.test.ts` (real sockets).

| Rule | Test |
|---|---|
| 1. Limited life, right target | Drop mid-turn, resume: answer on the new socket, no inbox item. No resume: one inbox item, not before 15 s. Turn over 120 s: aborted, one failure item. |
| 1. Dead socket | Answer written to a socket that never pongs, then `hello`: resumed within 3 s, answer sent again. A ponged answer is not repeated. |
| 2. Device identity | `hello` of another device with the same `client`: new session, no turn frame. Wrong token: the detached session is untouched. |
| 2. Two live tabs | The first tab answers the probe: it keeps its turn, the second gets a new session. |
| 3. Confirm | Card open at the drop: same `requestId` and `expiresAt` on resume, approval runs the tool once. No resume: denied by timeout, tool not run. "evet" transcribed while detached: not applied. |
| 4. Writes once | A write running at the drop finishes once and its answer is handed over. The same `user_text` id after resume starts nothing. |
| 5. Stop | `cancel` after resume aborts, no inbox item. A new message after resume cancels, then starts. "Durdur" just before the drop: no item. |
| 6. `pc_wake` | Drop during the wait: only the turn's answer, no `pc-wake` item. "Durdur": exactly one `pc-wake` item. 120 s limit with the wait open: one `pc-wake` item, no failure item. |
| Text and speech | Drop after the first delta: only `assistant_done`, no `speech_chunk`. Drop before it: normal stream, `seq` from 0. |
| Records | Drop, resume, drop, end: one each of `user`, `assistant`, `usage`, `session_end`; `maintenance.turnEnded` once. |
| Shutdown | Detached with a held answer, and with a running turn: one item each before `close()` resolves. |
| Voice, tier 0 | Drop during transcription and during a tier-0 call: both end as above. |

### Out of scope

- Android foreground service (keeping the socket alive in the background) and
  push to a closed app.
- Surviving a Core restart: a detached turn lives in memory only.
- `pc_wake` / `speak` / panel requests that are not turns.
- A per-device inbox (would change the stored item).

## Conversation restore

T88 (feature `conversation`). A page that was loaded again (or a new session of the
device) shows the device's last conversation, and a message cut off by a lost
connection becomes the whole answer. Both read the conversation records
(*Conversation records*); nothing is run, sent to the model or spoken again.

```json
{"type":"conversation","id":"k1","items":[
  {"id":"t1","role":"user","text":"…","ts":1800000000000},
  {"id":"t1","role":"assistant","text":"…","ts":1800000004000},
  {"id":"t2","role":"user","text":"…","ts":1800000060000,"state":"unanswered"}],
 "forgotten":0}
```

- **Whose:** only sessions whose `session_start` names exactly the device of the
  socket's token. Never another device's, never a scheduled job's or a delayed
  run's, on the development Core never the mirror's. `turn_request` also finds this
  device's delayed runs (usage limit), because their inbox item names them.
- **How far back:** `CORE_CONTINUITY_MIN` (default 30 min), the same window after
  which the model starts a new conversation. The last message must be younger than
  that, and the conversation goes back to the first pause longer than that, or to
  where the user started a new one (*New conversation*). At most
  50 messages, from files written in the last 24 h. `turn_request` looks through the
  last 14 day folders, as the history does.
- **`state`:** `cancelled` on an answer that was stopped, `unanswered` on a request
  that failed or whose session ended (also with the Core) without an answer. A
  request that still runs has no `state`; its answer comes with the ordinary frames.
  Neither has one whose model turn ended without text: it is over, nothing is missing.
- **`forgotten`:** how many of the first items the model does not remember: a
  conversation dropped after a usage limit or API error, a new model conversation, or
  no resumable one. Clients say so under them ("Shadow buradan öncesini
  hatırlamıyor."). A compaction does not count: its summary stays.
- **Client:** asks once per page, after a `welcome`, while it shows no message. It
  joins the items with what arrived meanwhile by id and role, so nothing appears
  twice. If the user cleared the conversation, neither a late reply nor a later
  connection brings it back.
- **After a reconnect** the client asks `turn_request` for each message the lost
  connection cut off. An answer replaces the part on screen; no item, `unanswered` or
  no reply within 8 s marks it "Yarım kaldı"; `running` changes nothing, and an inbox
  item with that `turnId` makes the client ask again.
- **Known gap:** a tier-0 exchange reaches the model as a note of the next model turn
  of the same session. If the session ends before that, the restored message is shown
  as remembered, but the model does not know it.

### New conversation

T88.6 (feature `conversation_new`), the "Yeni sohbet" button. No voice or text command.

- **Client:** shows it while connected and while the chat shows a message. It stops
  what runs or is spoken as "Durdur" does (`cancel` with `stop`), drops a recording,
  sends `conversation_new` and empties the chat at once. Late frames of the turns left
  behind are ignored; the next message waits for `state idle` if a turn was running.
- **Core:** stops what still runs on this socket (a turn, also one waiting for its
  card, which is declined; an utterance being transcribed; speech), then the device's
  next turn starts a new model conversation. Buffered tier-0 notes, the summary of a
  compaction, the write gate's utterance window, "izin verdim" and "yanlış anladın" do
  not reach back over it either. Memory (docs/06) is not touched.
- **Boundary:** a `conversation_new` line in the conversation records, so a reload, a
  reconnect and a Core restart within `CORE_CONTINUITY_MIN` keep it. A turn belongs to
  the conversation it began in. The continuity pointer is removed too. The history
  keeps and shows everything.
- **Scope:** this device only. If another socket of the same device runs a turn, that
  one ends in the old conversation and the new one starts after it; the other page
  keeps showing its chat until it is loaded again.
- **Not stopped:** a request that waits for the usage limit; its answer goes to the inbox.
- **Lost reply:** the client sends the same id again after the next `welcome`, unless a
  later message was answered meanwhile. The same id again changes nothing in the same
  session. `error internal`: the boundary could not be written; the model starts anew,
  but a reload may show the old messages.

## Protocol versioning

Two numbers are involved: the **protocol number** (`hello.protocol` /
`welcome.protocol`, today `1`) and the **release version** `X.Y.<n>`, whose
base `X.Y` comes from the repository's root `VERSION` file and whose patch
`<n>` is a CI run counter.

**The protocol number goes up only when an older peer would break:**

- an existing frame or field is removed, renamed, or changes meaning;
- a field or frame that an older peer does not send becomes required;
- the `hello` exchange or the authentication flow changes.

**It does not go up for:** a new optional field, a new frame type, or an
addition guarded by `welcome.features` (see *Features*). Every "added in
protocol 1 without a version bump" note in this document follows this rule;
it is why clients must ignore unknown frames and fields.

**Compatibility rule (between two peers):**

| Protocol number | Base `X.Y` | Result |
|---|---|---|
| different | any | Connection refused. |
| same | different | Connection accepted, with a warning. |
| same | same | Accepted silently. |

Patch numbers are never compared: they come from different CI counters (the
Android app and the Core are released by separate workflows).

**On `/ws` (T12.3, docs/13 §6.1 M3).** A different `hello.protocol` is refused
(close 4400). Otherwise the Core always accepts and its `welcome` carries
(both optional, added in protocol 1 without a version bump):

- `version`: the Core's release version (`X.Y`, or `X.Y.<n>` in a release
  package; `0.0.0-dev` when the Core has no usable `VERSION`).
- `warnings` (array of strings, absent = none): `version_base` when the `X.Y`
  of `hello.clientVersion` differs from the Core's `X.Y`. A missing or
  unparseable `clientVersion` (anything but `X.Y` / `X.Y.Z`), or a Core on
  `0.0.0-dev`, gives no warning; a version difference never refuses the
  connection. Clients ignore warning names they do not know.

`hello.clientVersion` is the client's `X.Y[.<n>]`: the browser UI sends the
version its build took from the root `VERSION` (env `UI_VERSION` may set
`X.Y.<n>`; the CI release builds set it to the release version), the UI inside the Android shell sends the app's `versionName`
(`X.Y.<n>`, from the bridge's `getInfo().appVersion`). On `version_base` the UI
shows a non-blocking band "Sürüm uyuşmuyor: arayüz X.Y, çekirdek A.B —
güncelleyin" while that connection lasts.

**Agent channel:** the device agent channel (`/agent`) keeps its own number,
starting at `agentProtocol: 1`, and follows the same rule independently of
the client protocol above.

## Protocol examples

The frame types exist twice: `core/src/protocol.ts` and `ui/src/protocol/types.ts`
(T74). [`protocol/examples.json`](../protocol/examples.json) holds example frames of
every message type in both directions, and `npm test` of **both** packages checks its
own type file and parser against them.

- **Source:** `core/test/protocol-examples.ts` (invented values only). The JSON is
  generated; do not edit it by hand.
- **Renew it:** `npm run protocol:examples` in `core/`. The tests never write the file;
  the Core test fails while it is out of date.
- **What is checked** (`protocol/contract.mjs`, with the TypeScript compiler at test
  time): every example fits the type, without unknown fields; every message type, field,
  union value and optional field (with and without it) of the type appears in an example.
  The Core also parses the client frames, the UI the Core frames.
- **No difference is left** between the two type files (T82.6): the UI's types also hold
  what only the development Core's link uses. The UI's parser is more lenient than its types
  for older Cores (a missing `error.message` or `pc_permissions.rows[].group` reads as "").

**Adding or changing a message:**

1. Change `core/src/protocol.ts` (type and, for a client frame, `parseClientFrame`).
2. Add examples in `core/test/protocol-examples.ts`: each new union value, and each
   optional field once with and once without it. The Core test names what is missing.
3. `npm run protocol:examples` in `core/`.
4. Change `ui/src/protocol/types.ts` (type and `parseServerMessage`) until the UI tests pass.
5. Update the tables below.

**Not caught:** a field the UI declares as a plain `string` where the Core has fixed
values (`error.code`, `welcome.features`: open on purpose, unknown values are ignored), a
Core field widened from fixed values to `string`, the content of `dev_write.payload` and
`dev_notify.item` (open objects in the types), a field that is optional in only some
variants of one message type (variants are counted together; today only
`dev_write_result` has any, and the UI does not read it), and rules that are not in the types
(lengths, id patterns, the order of frames).

## Client → Core

| Frame | Meaning |
|---|---|
| `{"type":"hello","protocol":1,"token":"…","client":"web"\|"android","clientVersion":"…"}` | Authenticate (first frame only). The development Core adds `"role":"dev"` (see *Development Core link*). `"pageStart"?` (T88.2): why the Android shell loaded this page, only on the first `hello` of a page: `cold`, `recreated`, `renderer_gone`, `address_home`, `address_away`, `policy`, `permission` or `retry` (docs/03 `getPageStart`). The Core writes it to its connect log line and uses it for nothing; any other value is dropped. |
| `{"type":"user_text","id":"t1","text":"…","onDevice"?:true}` | Start a turn with typed text. `onDevice` (T98.1): the text was spoken and the phone recognized it itself; it only sets the `input` of a `misunderstood` note, see *Voice input*. |
| `{"type":"audio","id":"t2","mime":"audio/webm","data":"<base64>"}` | One complete utterance (push-to-talk). See *Voice input*. |
| `{"type":"confirm_response","requestId":"c1","approved":true,"remember"?:true}` | Answer a confirmation with the on-screen button. `remember: true` = "Evet, hep bu" (only where the request offered `remember`; see *Confirmation flow*). |
| `{"type":"speak","id":"t1","text":"…","voice"?:"tr_TR-dfki-medium","speed"?:1.2,"steps"?:8}` | Ask the Core to synthesize speech via tts-svc (web adapter). `voice`, `speed` and `steps` are optional; see *Voices*. The text is spoken through the *Pronunciation lexicon*. |
| `{"type":"voices","id":"v1"}` | List the selectable tts-svc voices; answered by `voices` or `error tts_unavailable` (with the same `id`). See *Voices*. |
| `{"type":"cancel","id":"t1","stop"?:true}` | Barge-in: stop turn `t1`. `stop` (T91.5): the user pressed "Durdur" for it, so what the turn was still going to do after its answer is taken back too (today: turning game mode on, docs/11 *T91*). Clients leave it out of every other cancel (before a new message, at push-to-talk); an older Core ignores it, an older client never sends it, and both then behave as before. |
| `{"type":"history_request","limit":20}` | Recent conversation items (default 20, max 100). |
| `{"type":"conversation_request","id":"k1"}` | This device's own last conversation (feature `conversation`). See *Conversation restore*. |
| `{"type":"conversation_new","id":"k3"}` | "Yeni sohbet": start a new conversation of this device (feature `conversation_new`); answered by an empty `conversation` or `error internal`. See *New conversation*. |
| `{"type":"turn_request","id":"k2","turnId":"t1"}` | One turn of this device by its message id (feature `conversation`). See *Conversation restore*. |
| `{"type":"ping"}` | Keep-alive; answered with `pong`. |
| `{"type":"speech_prefs","enabled":true,"mode":"audio"\|"text","voice"?:"tr_TR-dfki-medium","speed"?:1.2,"steps"?:8}` | Opt in to streamed speech for this socket's turns (feature `speech_stream`). See *Streamed speech*. |
| `{"type":"memory_list","id":"m1"}` | Ask for the memory contents (feature `memory`). See *Memory*. |
| `{"type":"memory_delete","id":"m2","entryId":"m-7f3a9c"}` | Delete one memory entry (feature `memory`). See *Memory*. |
| `{"type":"dev_list","id":"d1"}` | Ask for the Development items (feature `dev`). See *Development*. |
| `{"type":"dev_action","id":"d2","itemId":"…","action":"add_rule"\|"ignore"\|"fixed"\|"remove_rule"\|"accept"\|"cause_stt"\|"cause_understanding"}` | One action on one Development item (feature `dev`; `accept` only with `ha_urgency_feedback`; `cause_stt` / `cause_understanding` only with `dev_misunderstood`). See *Development*. |
| `{"type":"notifications_list","id":"q1"}` | Ask for the notification inbox (feature `notifications`). See *Notifications*. |
| `{"type":"notification_action","id":"q2","notificationId":"n-…","action":"read"\|"unread"\|"delete"\|"suppress"\|"urgent_yes"\|"urgent_no"}` | One action on one notification (feature `notifications`; `suppress` only with `notifications_suppress`; `urgent_yes` / `urgent_no` only with `ha_urgency_feedback`). See *Notifications*. |
| `{"type":"pc_permissions_list","id":"p1"}` | Ask for the PC permission list (feature `pc_permissions`). See *PC permissions*. |
| `{"type":"pc_permission_set","id":"p2","rowId":"p-3f9a1c2e5b7d0a11","enabled":true}` | Switch one PC permission row (feature `pc_permissions`; only devices in `CORE_PC_PERMISSION_DEVICES`). See *PC permissions*. |
| `{"type":"pc_permission_delete","id":"p4","rowId":"p-3f9a1c2e5b7d0a11"}` | Delete one PC permission row ("Kaldır"; feature `pc_permissions_delete`, T39; only devices in `CORE_PC_PERMISSION_DEVICES`). See *PC permissions*. |
| `{"type":"pc_permissions_seen","id":"p3"}` | Mark every PC permission row seen (feature `pc_permissions`). See *PC permissions*. |
| `{"type":"pc_permission_grant","id":"t2","offerId":"…","scope":"once"\|"always"}` | A button of a `pc_permission_offer` was pressed (feature `pc_permission_offer`; only devices in `CORE_PC_PERMISSION_DEVICES`); answered by a turn under `id`. See *Permission buttons*. |
| `{"type":"jobs_list","id":"j1"}` | Ask for the scheduled jobs (feature `jobs`). See *Scheduled jobs*. |
| `{"type":"job_set","id":"j2","jobId":"evening-check","enabled":true,"time":"23:00"}` | Set one job's switch and time (feature `jobs`; only `CORE_DEV_DEVICES`); optional `office` for its office days. See *Scheduled jobs*. |
| `{"type":"health_list","id":"h1"}` | Ask for the health data types (feature `health`). See *Health*. |
| `{"type":"health_set","id":"h2","typeId":"sleep","enabled":false}` | Whether later data of one type is stored (feature `health`; only `CORE_DEV_DEVICES`). See *Health*. |
| `{"type":"health_delete","id":"h3","typeId":"sleep"}` | Delete everything stored of one type (feature `health`; only `CORE_DEV_DEVICES`). See *Health*. |
| `{"type":"names_list","id":"n1"}` | Ask for the confirmed device names (feature `names`). See *Device names*. |
| `{"type":"names_delete","id":"n2","ids":["n-3f9a1c"]}` | Delete confirmed device names (feature `names`). See *Device names*. |
| `{"type":"pc_game_mode_off","id":"g1"}` | Turn game mode on the PC off (feature `pc_game_mode`); answered by `pc_game_mode_result`. See *PC state*. |
| `{"type":"visibility","visible":false}` | Whether the page is in front (feature `push`): sent after `welcome` and on each change; no answer. Until the first one the Core takes the page as visible. See *Push notifications*. |
| `{"type":"pc_wake","id":"w1"}` | Wake the PC through the Core (feature `pc_wake`); answered by `pc_wake_result`. See *Waking the PC*. |
| `{"type":"wakeword_list","id":"w1"}`, `wakeword_add` `{kind, data}`, `wakeword_get` / `wakeword_delete` `{recordingId}`, `wakeword_clear`, `wakeword_set_head` `{head}`, `wakeword_set_while_speaking` `{on}`, `wakeword_model_get` | The "Hey Shadow" recordings, personal head, switch and installed model (feature `wakeword`). See *Hey Shadow*. |

## Core → Client

| Frame | Meaning |
|---|---|
| `{"type":"welcome","protocol":1,"sessionId":"…","device":"browser","features"?:["speech_stream","speech_tuning","usage_limit","memory","dev","dev_misunderstood","notifications","notifications_suppress","ha_urgency_feedback","pc_permissions","pc_permissions_delete","names","rehearsal","dev_core","dev_role","pc_status"],"version"?:"0.2.61","warnings"?:["version_base"]}` | Authenticated. `features`: see *Features* (`memory` only while memory is enabled, `rehearsal` only while CORE_REHEARSAL is on, `dev_core` only in role dev, `dev_role` only while the development Core link is on, `pc_status` only while the agent channel is configured). `version`, `warnings`: see *Protocol versioning* (T12.3). |
| `{"type":"state","state":"idle"\|"thinking"\|"awaiting_confirm"}` | Server-side state. `listening` and `speaking` are client-local states. |
| `{"type":"transcript","id":"t2","text":"…"}` | Result of speech-to-text for an `audio` frame. |
| `{"type":"assistant_delta","id":"t1","text":"<chunk>"}` | Streaming answer chunk. |
| `{"type":"assistant_done","id":"t1","text":"<full text>"}` | Answer finished (also sent after `cancel`, with the partial text). With an id the client does not know: a message of its own, shown like an answer and not spoken (T91.5: "Oyun modunu açmaktan vazgeçtim; açılmadı."; a client with streamed speech gets an empty `final` chunk for it). |
| `{"type":"tool","id":"t1","name":"<tool>","status":"started"\|"done"\|"denied"\|"error"}` | Tool activity. |
| `{"type":"confirm_request","requestId":"c1","id":"t1","tool":"<tool>","summary":"…","expiresAt":<epoch ms>,"remember"?:{"spoken":"…","target":"…"}}` | The turn is paused until the user confirms. `remember`: the card may offer "Evet, hep bu" (see *Confirmation flow*). |
| `{"type":"confirm_resolved","requestId":"c1","approved":true\|false,"by":"button"\|"voice"\|"timeout"}` | Sent exactly once per `confirm_request`. |
| `{"type":"speech","id":"t1","mime":"audio/wav","data":"<base64>"}` | Synthesized audio for a `speak` request. |
| `{"type":"speech_chunk","id":"t1","seq":0,"final":false,"mime"?:"audio/wav","data"?:"<base64>","text"?:"…"}` | One sentence of a turn's spoken answer, only after `speech_prefs` with `enabled:true`. See *Streamed speech*. |
| `{"type":"memory","id":"m1","brief":{…},"topics":[…],"warnings":[…]}` | Reply to `memory_list` / `memory_delete`. See *Memory*. |
| `{"type":"dev","id":"d1","items":[…],"open":3,"canManage":false}` | Reply to `dev_list` / `dev_action`. See *Development*. |
| `{"type":"dev_count","open":3}` | The Development badge count changed (every authenticated socket; feature `dev`). See *Development*. |
| `{"type":"notifications","id":"q1","items":[…],"unread":1}` | Reply to `notifications_list` / `notification_action`. See *Notifications*. |
| `{"type":"notification","item":{…},"speak"?:true}` | A notification was raised or changed (every authenticated socket; `speak` on at most one). See *Notifications*. |
| `{"type":"notification_removed","notificationId":"n-…"}` | A notification was deleted or resolved (every authenticated socket). See *Notifications*. |
| `{"type":"pc_permissions","id":"p1","rows":[…],"unseen":1,"canManage":true,"available":true}` | Reply to `pc_permissions_list` / `pc_permission_set` / `pc_permission_delete` / `pc_permissions_seen`. See *PC permissions*. |
| `{"type":"pc_permission_offer","id":"t1","offerId":"…","label":"Steam","action":"open_app"}` | The answer of turn `id` refused this PC command; the client may offer to allow it (feature `pc_permission_offer`). See *Permission buttons*. |
| `{"type":"pc_permission_offer_closed","offerId":"…","by":"once"\|"always"\|"expired"\|"dropped"}` | That offer is over. See *Permission buttons*. |
| `{"type":"pc_permissions_count","unseen":1}` | The PC permission badge count changed (every authenticated socket; feature `pc_permissions`). See *PC permissions*. |
| `{"type":"pc","state":"off"\|"no_session"\|"full"\|"dev","since":<epoch ms>,"gameMode"?:true}` | The PC state (feature `pc_status`): after `welcome` + `state` (+ `services`) and to every authenticated socket on change. See *PC state*. |
| `{"type":"pc_game_mode_result","id":"g1","ok":true,"message":"…"}` | Reply to `pc_game_mode_off`, to the requesting socket only. See *PC state*. |
| `{"type":"pc_wake_result","id":"w1","result":"sent"\|"locked"\|"rate_limited"\|"unreachable"\|"not_configured"\|"rejected"\|"failed"\|"read_only","message":"…","retryAfterS"?:30,"waitS"?:240}` | Reply to `pc_wake`, to the requesting socket only. See *Waking the PC*. |
| `{"type":"dev_link","connected":false}` | Only from the development Core (feature `dev_core`): whether its link to the Pi is up; after `welcome` + `state` (+ `services`, `pc`) and to every authenticated socket on change. `false`: the UI shows "[dev] Pi'ye ulaşılamıyor, yazmalar yerelde kaydediliyor". See *Development Core link*. |
| `{"type":"jobs","id":"j1","canManage":true,"items":[…]}` | Reply to `jobs_list` / `job_set`. See *Scheduled jobs*. |
| `{"type":"health","id":"h1","canManage":true,"items":[…],"sync"?:{…}}` | Reply to `health_list` / `health_set` / `health_delete`. See *Health*. |
| `{"type":"wakeword","id":"w1","recordings":[…],"head":{…}\|null}` | Reply to every `wakeword_*` but `wakeword_get` and `wakeword_model_get`. See *Hey Shadow*. |
| `{"type":"wakeword_recording","id":"w2","recordingId":"…","mime":"audio/wav","data":"<base64>"}` | Reply to `wakeword_get`. See *Hey Shadow*. |
| `{"type":"wakeword_model","id":"w3","model":{…},"onnx":"<base64>","negatives":"<base64>"}` | Reply to `wakeword_model_get`. See *Hey Shadow*. |
| `{"type":"wakeword_profile","head":{…}\|null,"model":{…}\|null,"whileSpeaking":true}` | The personal head, the installed model and the switch: after `welcome` and to every client when the head or the switch changes (feature `wakeword`). See *Hey Shadow*. |
| `{"type":"wake_empty","id":"t2"}` | An `audio` with `wake` held nothing but "Hey Shadow": no transcript and no turn follow. See *Hey Shadow*. |
| `{"type":"names","id":"n1","items":[…]}` | Reply to `names_list` / `names_delete`. See *Device names*. |
| `{"type":"voices","id":"v1","default":"tr_TR-dfki-medium","voices":[{"id":"tr_TR-dfki-medium","label":"DFKI (orta kalite)","quality"?:"medium","engine"?:"supertonic"}]}` | Reply to a `voices` request. Added in protocol 1 without a version bump. |
| `{"type":"history","items":[{"id":"…","role":"user"\|"assistant","text":"…","ts":<epoch ms>}]}` | Oldest first. |
| `{"type":"conversation","id":"k1","items":[…],"forgotten":0}` | Reply to `conversation_request`, to the requesting socket only. See *Conversation restore*. |
| `{"type":"turn","id":"k2","turnId":"t1","items":[…],"running"?:true}` | Reply to `turn_request`, to the requesting socket only. See *Conversation restore*. |
| `{"type":"error","id"?:"t1","code":"…","message":"…","retryAt"?:<epoch ms>}` | See *Errors*. `retryAt` only with `usage_limit`. |
| `{"type":"services","items":[{"name":"whisper-svc","status":"ok"\|"loading"\|"down"\|"disabled","checkedAt":<epoch ms>,"detail"?:"timeout"}]}` | Service health; see *Service health*. Added in protocol 1 without a version bump. |
| `{"type":"pong"}` | Reply to `ping`. |

Clients must ignore frame types they do not know (that is how `services` and
`voices` were added without a version bump). They must also ignore unknown
fields of known frames.

### Features

`welcome.features` (optional, array of strings) lists optional capabilities of
this Core. A missing array means none. Clients ignore names they do not know.
The protocol number stays 1.

| Feature | Meaning |
|---|---|
| `speech_stream` | The Core understands `speech_prefs` and sends `speech_chunk` frames to clients that opted in. Without it a client speaks the answer itself after `assistant_done` (`speak`). |
| `speech_tuning` | `speak` and `speech_prefs` take `speed` and `steps` (T59.2, see *Voices*). Without it clients hide "Konuşma hızı" and "Kalite" and send neither (an older Core ignores the fields). It does not say whether the tts-svc behind the Core knows them; an older one ignores them too. |
| `memory` | Memory is enabled: `memory_list` / `memory_delete` are answered. Without it clients hide the memory settings. |
| `usage_limit` | The Core reports a reached subscription usage limit as `error usage_limit` (+ `retryAt`). |
| `dev` | The Development tab is available: `dev_list` / `dev_action` are answered and `dev_count` is sent. Without it clients hide the tab and its badge. |
| `dev_misunderstood` | Misunderstood turns (T28.3, docs/08 §T28.3): the Core records a `kind:"misunderstood"` note when the user says or types a correction phrase ("yanlış anladın") right after a turn, and takes `dev_action` `cause_stt` / `cause_understanding` on it. Listed with `dev`, also by the development Core (which keeps no such notes; its cause actions answer `not_allowed`). Without it clients offer no cause buttons (an older Core answers them with `bad_request`). |
| `notifications` | The notification inbox is available: `notifications_list` / `notification_action` are answered and `notification` / `notification_removed` are sent. Without it clients hide the inbox and its badge. |
| `notifications_suppress` | `notification_action` also accepts `action:"suppress"` ("Tekrar gösterme", see *Notifications*). Without it clients offer only `delete` (an older Core answers `suppress` with `bad_request`). |
| `ha_urgency_feedback` | Learned urgency of Home Assistant alerts (T7.w.11.10): `notification_action` also accepts `urgent_yes` / `urgent_no` ("Bu acildi" / "Acil değildi") on `source:"ha"` items, and the Development tab may list `kind:"ha_urgency"` suggestions that take `dev_action` `accept` ("Kabul") or `ignore` ("Yok say"). Without it clients offer neither (an older Core answers both actions with `bad_request`). |
| `pc_permissions` | The PC permission list (T17.2, docs/11 D3): `pc_permissions_list` / `pc_permission_set` / `pc_permissions_seen` are answered and `pc_permissions_count` is sent. Without it clients hide the İzinler page and its count. |
| `pc_permissions_delete` | `pc_permission_delete` is answered (T39, a row's "Kaldır"; see *PC permissions*). Without it clients show no "Kaldır" (an older Core answers the frame with `bad_request`). Listed together with `pc_permissions`. |
| `pc_permission_offer` | Permission buttons on a refused PC command (T93): `pc_permission_offer` / `pc_permission_offer_closed` are sent and `pc_permission_grant` is taken. Listed only while PC commands can run without a model. An older client ignores the frames; without the feature no offer ever comes. See *Permission buttons*. |
| `names` | Confirmed device names (T4.4b, docs/14 Decisions 6-8): `names_list` / `names_delete` are answered with `names`. Without it clients hide the "Cihaz adları" panel. (`confirm_request.remember` needs no feature: it is optional and old clients ignore it.) |
| `jobs` | Scheduled jobs (T72.3, docs/19): `jobs_list` / `job_set` are answered with `jobs`. Without it clients hide "Zamanlanmış işler". Not listed in role dev and rehearsal, where no job runs. |
| `health` | Health data from the phone (T101, docs/21): `health_list` / `health_set` / `health_delete` are answered with `health`. Without it clients hide "Sağlık". Not listed in role dev. |
| `conversation` | The device's own conversation can be read back (T88): `conversation_request` / `turn_request` are answered with `conversation` / `turn`. Without it a reloaded page starts empty and a cut message stays as it is. See *Conversation restore*. |
| `conversation_new` | The device can start a new conversation (T88.6): `conversation_new` is answered with an empty `conversation`. Without it clients show no "Yeni sohbet" (an older Core answers the frame with `bad_request`). See *New conversation*. |
| `rehearsal` | The Core runs in rehearsal mode (T11.5, CORE_REHEARSAL on): its notification producers are not started (except the Claude login check, T20) and urgent notifications are not spoken; the inbox still works. Clients show a "prova" band while it is listed. Old clients ignore it. |
| `dev_core` | The Core is the development Core (T21.1, docs/13 §7.7, `SHADOW_ROLE=dev`): its log lines and its own notification titles carry `[dev] ` and urgent notifications are not spoken. Clients show a "dev" band while it is listed. It also sends `dev_link` (T21.4, see *Development Core link*). Not the same as `dev` (the Development tab). Old clients ignore it. |
| `dev_role` | This Core takes the development Core's write link (`hello.role:"dev"`, T21.3, docs/13 §7.7): listed only in role prod while `CORE_DEV_ROLE_DEVICES` and `CORE_AGENT_SOURCE` are set and valid. See *Development Core link*. Normal clients ignore it. |
| `pc_status` | The Core sends the PC state as `pc` frames (T13.4, docs/13 §2.4). Listed only while the agent channel `/agent` is configured (CORE_AGENT_TOKEN + CORE_AGENT_SOURCE); without it the Core cannot know the PC state and sends no `pc` frame. See *PC state*. Not to be confused with the assistant's model tool `pc_status` (T68.1, docs/11, docs/13 §2.2), which reads the same agent state for the model. |
| `pc_game_mode` | `pc` frames carry `gameMode` and `pc_game_mode_off` is answered with `pc_game_mode_result` (T91). Listed together with `pc_status`. See *PC state*. |
| `pc_wake` | The Core wakes the PC (T65.1, docs/13 §4.4 option C): `pc_wake` is answered with `pc_wake_result`. Listed only while CORE_WAKE_URL and CORE_WAKE_TOKEN_FILE are set and valid; without it a client keeps its own wake path (an older Core answers `pc_wake` with `bad_request`, a Core without the settings with `result:"not_configured"`). See *Waking the PC*. |
| `push` | The Core sends push notifications (T60) and takes `visibility`. Listed only while they are configured; not in role dev and rehearsal. See *Push notifications*. |
| `wakeword` | "Hey Shadow" (T42, docs/20): `audio.wake`, the `wakeword_*` frames and `wakeword_profile`. Not listed in role dev. |

Old clients ignore `features`. A Core sends `speech_chunk` only after the
client's first `speech_prefs`, so clients that never send it see no change.

Tool names in `tool` and `confirm_request` frames are the service's own tool
names (e.g. `homeassistant__GetLiveContext`, `intent__HassTurnOff`), without the
Agent SDK's `mcp__<service>__` prefix.

### Errors

| `code` | When |
|---|---|
| `unauthorized` | Bad/missing hello or token (socket is closed with 4401). |
| `bad_request` | Malformed frame, invalid base64/empty audio, audio > 25 MB, no speech recognized, speech service rejected the input, unsupported protocol. |
| `stt_unavailable` | whisper-svc not configured, unreachable, loading (503) or timed out. With `agent://` addresses (docs/13 §5.2) also, at once, while the PC is `off` or `dev` or its service has no speech forwarder. |
| `tts_unavailable` | tts-svc not configured, unreachable, loading or timed out; also a selected voice that is still being downloaded/loaded (retry shortly) or failed to load, and a `voices` request while tts-svc is not ready. PC `off` / `dev`: as `stt_unavailable`. |
| `model_error` | The model turn failed (API, max turns, …). The client should show a short failure message; partial text may follow as `assistant_done`. |
| `model_login` | The model turn failed because the Core's Claude login was rejected (not logged in, expired or revoked; T20). `message` is a Turkish text the client can show as is (clients without this code show it as an unknown error with its message). The Core also keeps a `claude-login` inbox item while the login is down (docs/09 *(d)*). Otherwise like `model_error`. |
| `busy` | A turn is already running (one turn per session at a time). On the development Core link: too many frames (see *Development Core link*). |
| `usage_limit` | The subscription's usage limit is reached. Optional `retryAt` (epoch ms) is when it resets. The turn is not retried or escalated. When the Core itself will try the request once more after the reset (T73.2, docs/04 *Waiting for the usage limit*), the turn ends with a normal `assistant_done` that says so instead of this error. The client should show the reset time when it is known. |
| `unknown_item` | `dev_action` names an `itemId` that is not (or no longer) listed; `notification_action` names a `notificationId` that does not exist (or was deleted); `pc_permission_set` / `pc_permission_delete` names a `rowId` that is not in the list. |
| `not_allowed` | `dev_action`: the action is not valid for the item (e.g. `fixed` on a rule), or this device may not do it (`add_rule` / `remove_rule` outside `CORE_DEV_DEVICES`). Any frame other than `dev_write` / `dev_notify` on the development Core link. `notification_action` `urgent_yes` / `urgent_no`: the item's Home Assistant alert type is not known yet (a repair the Core has not listed from HA since it started; try again later). `pc_permission_set` / `pc_permission_delete` from a device not in `CORE_PC_PERMISSION_DEVICES` (unset = nobody). `job_set`, `health_set`, `health_delete` from a device not in `CORE_DEV_DEVICES` (unset = nobody). |
| `notifications_unavailable` | `notifications_list` / `notification_action` while the Core cannot read its notifications file (see *Notifications*): the inbox is unknown, not empty. |
| `pc_permissions_unavailable` | `pc_permission_set` / `pc_permission_delete` / `pc_permissions_seen` while the PC permission list could not be loaded (see *PC permissions*); nothing is changed. Added in protocol 1 (T17.2). |
| `internal` | Unexpected server error. |

Clients must treat unknown `code` values as generic errors.

## Streamed speech

With the feature `speech_stream`, the Core splits the answer into sentences while
it streams, applies the *Pronunciation lexicon* and sends ordered
`speech_chunk` frames to clients that opted in. Design:
[`docs/07-speed.md` §A2](07-speed.md#a2-sentence-by-sentence-speech).

`speech_prefs` (client → Core) can be sent at any time; the latest one applies
to later chunks:

| Field | Type | Meaning |
|---|---|---|
| `enabled` | boolean, required | `false`: no chunks (voice replies are off). |
| `mode` | `"audio"` \| `"text"`, required | `audio`: tts-svc clips (web). `text`: the lexicon-applied sentence text, for a client that speaks with on-device TTS (Android). |
| `voice` | string, optional | As `speak.voice`: absent, `null`, empty, over-long or unknown ids use the default voice. A non-string `voice` is a `bad_request`. Used in `audio` mode. |
| `speed`, `steps` | number, optional | As in `speak`, see *Voices*. Used in `audio` mode. |

Before the first `speech_prefs` the Core sends no chunks.

`speech_chunk` (Core → client):

```json
{"type":"speech_chunk","id":"t1","seq":0,"final":false,"mime":"audio/wav","data":"<base64>"}
{"type":"speech_chunk","id":"t1","seq":1,"final":false,"text":"Salon ışığı açıldı."}
{"type":"speech_chunk","id":"t1","seq":2,"final":true}
```

- `audio` mode carries `mime` + `data`, `text` mode carries `text`.
- `seq` starts at 0 per turn and has no gaps; frames are sent in `seq` order.
- The last frame of a turn has `final: true`. It may carry no `data`/`text`
  when it only marks the end.
- After a `cancel` of the turn no further chunks are sent, and no `final` is
  required. Clients drop chunks of turns they cancelled.
- A synthesis failure sends one `error tts_unavailable` with the turn `id`,
  stops synthesis for that turn and sends a payload-less `final` chunk. The text
  answer is still complete.
- A turn with an empty answer sends no chunks.
- With streaming on, a client does not send `speak` for the answer (it would be
  spoken twice). `speak` stays for voice previews and for Cores without the
  feature.

## Memory

With the feature `memory`. Design: [`docs/06-memory.md`](06-memory.md).

```json
{"type":"memory","id":"m1",
 "brief":{"chars":412,"budget":800,"entries":[{"id":"m-a1b2c3","text":"Kullanıcının adı Rıdvan."}]},
 "topics":[{"topic":"ev","title":"Ev ve cihaz adları","chars":96,
            "entries":[{"id":"m-7f3a9c","text":"Otomodos = oturma odası","updatedAt":1767340800000}]}],
 "warnings":[{"code":"note_over_budget","topic":"tercihler"}]}
```

- `memory_list` is answered with `memory` (same `id`).
- `memory_delete` deletes one entry (brief or note); the fact is tombstoned so
  it is not learned again. It is answered with a fresh `memory` frame (same
  `id`). An unknown (or already deleted) `entryId` gets `error bad_request`
  (with `id`); a write failure gets `error internal` (with `id`).
- With memory disabled (`CORE_MEMORY=off`) both requests get `error bad_request`
  ("memory is disabled").
- `entries[].updatedAt` (epoch ms) is optional. `warnings[].code` is one of
  `note_over_budget`, `note_full` (both with `topic`) and `memory_full`; clients
  show unknown codes as free text.
- Memory frames go only to the requesting socket.

## Development

With the feature `dev`. Design:
[`docs/08-learning-fast-path.md` §T7.w.4](08-learning-fast-path.md#t7w4-development-tab-ui-and-tray).
The tab lists learned fast-path rules and dev-notes; it is display plus three
actions, never a push or a sound.

```json
{"type":"dev","id":"d1","open":2,"canManage":false,
 "items":[{"itemId":"r-lr-3f9a1c2e","type":"rule","kind":"learned_rule","status":"candidate",
           "message":"…","count":3,"firstSeen":"2026-11-07T18:00:00.000Z","lastSeen":"2026-11-08T07:30:00.000Z",
           "rule":{"tokens":["<ad>","yüzde","<sayi>","yap"],"tool":"light__HassLightSet",
                   "domains":["light"],"numberRange"?:{"min":20,"max":80},"observations":3}},
          {"itemId":"…","type":"note","kind":"wandering","status":"open","message":"…","count":2,
           "firstSeen":"…","lastSeen":"…"}]}
```

| Field | Meaning |
|---|---|
| `itemId` | Opaque id; send it back as `dev_action.itemId`. |
| `type` | `rule` (learned rule) or `note` (dev-note). |
| `kind` | Note kind (`new_tool`, `tool_changes`, `rule_unmatched`, `missing_capability`, `wandering`, `tool_error`, `rule_suspended`, `unknown_name`, `misunderstood`, `ha_urgency`) or `learned_rule`. Clients show unknown kinds as-is. `tool_changes` (T27): the `tool_added` / `tool_removed` notes of one service and Core-local day as one item (message e.g. "home-assistant: 51 araç eklendi, 1 araç kayboldu (2026-12-10)"); its `status` is `open` if any member is open, else `ignored` if any is, else `fixed`; `count` is the members' sum; `ignore` / `fixed` on it sets every member note. A Core before T27 sends `tool_added` / `tool_removed` items, one per tool. |
| `status` | Rules: `candidate`, `active`, `suspended`. Notes: `open`, `ignored`, `fixed`. Clients show unknown values as-is. |
| `count`, `firstSeen`, `lastSeen` | Occurrences / observations and ISO 8601 times, as stored. |
| `rule` | Only on rules: pattern `tokens` (slots `<ad>` device name, `<sayi>` number, `<hedef>` an app, game or site on the PC: only with `CORE_PC_LEARNING`, `domains` then empty), `tool`, `domains`, optional `numberRange` (not sent today: the rule file keeps no range), `observations`. |
| `rule.results`, `rule.hitRate`, `rule.lowHitRate` | Optional, active and suspended rules only (T75, [docs/08](08-learning-fast-path.md#outcome-tracking-t75)): `results` `{"worked","mixed","failed","unknown"}`, counts since the last activation; `hitRate` percent (0–100) of the known results that worked, absent while there are fewer than 5; `lowHitRate: true` on an active rule under 60 %: the tab suggests a review (not counted in `open`; the Core never changes the rule for it). Clients drop malformed values and keep the rule; a Core before T75 sends none. |
| `commands` | Optional, turn notes only (T69): the last (at most 3) user commands that produced the note, newest first, each `{"text","at"}` (a clipped copy of at most 120 characters; `at` = turn start, ISO 8601). Absent on older notes and on other items; clients drop malformed entries. |
| `changes` | Optional, `tool_changes` items only (T27): `{"added": [...], "removed": [...]}`, the tool names, each list sorted. Clients drop non-string names and an object with no name left. |
| `input`, `cause`, `tier`, `route` | Optional, `misunderstood` items only (T28.3): `input` `voice` \| `text` (how the flagged turn came in; `voice` also for a `user_text` with `onDevice`); `cause` `stt` \| `understanding` \| `unknown` (the error source; a `text` note is always `understanding`); `tier` 0–3, the final tier that answered the flagged turn; `route` the rule id that routed it (absent when no rule did). The flagged turn's recognized text is the item's single `commands` entry. Clients drop unknown values. |
| `open` | Badge count: rule candidates + suspended rules + open notes (a `tool_changes` item counts once). |
| `canManage` | Whether this device may use `add_rule` and `remove_rule`. |

Items are display only: they carry the fields of the files, never user text
(except a turn note's `commands`, T69), arguments, entity or room names, error
messages, URLs or tokens. An
`unknown_name` note (added in protocol 1, T7.w.10i: a tier-0 rule found no
entity for a spoken name) keeps that name only in the Core's local
`dev-notes/turns.json`; its item carries the fixed `message` like any other.

- `dev_list` is answered with `dev` (same `id`).
- `dev_action` `action` is one of `add_rule` ("Kuralı ekle": candidate → active;
  "Yeniden aç": suspended rule → active with its failure count reset; both
  re-validated first), `ignore` ("Yok say": a rule candidate or a suspended rule →
  rejected, a note → `ignored`; an active rule answers `not_allowed`), `fixed`
  ("Düzeltildi": notes only) and `remove_rule` ("Kaldır": active rule → rejected;
  it stops running and its phrasing is not suggested again; added later, still
  protocol 1, a Core without it answers `bad_request`). It is answered with a fresh
  `dev` frame (same `id`). Actions are idempotent: repeating one (e.g.
  `add_rule` on an active rule, `remove_rule` on a rule already removed, which is
  no longer listed) is answered with the fresh list.
- Errors (with `id`): an unknown `itemId` → `unknown_item`; an action not valid
  for the item (e.g. `remove_rule` on a candidate, a suspended rule or a note),
  `add_rule` / `remove_rule` from a device not listed in `CORE_DEV_DEVICES`
  (unset = nobody), or a suspended rule the current router.yaml no longer
  allows → `not_allowed`; a malformed frame (missing `itemId`, unknown
  `action`) → `bad_request`.
- **HA urgency suggestions** (T7.w.11.10, feature `ha_urgency_feedback`): a
  `type:"note"` item with `kind:"ha_urgency"`, `status:"open"` (counted in
  `open`), `message` "HA uyarı türü “<type>” acil sayılsın mı?" or "… acil
  saymayalım mı?" (`<type>` is the alert type key, e.g. `pn:http-login`), `count`
  the same-direction signals, `firstSeen` / `lastSeen` the first and last of
  them. Its `itemId` is `h-…` and stands for one type **and** direction.
  `dev_action` `accept` ("Kabul") sets the type's level to the suggested one,
  `ignore` ("Yok say") keeps it; both clear the counter, so the item leaves the
  list. Any device may do either (`canManage` is not needed: it changes only
  which HA alerts are spoken). `fixed`, `add_rule` and `remove_rule` on it →
  `not_allowed`; `accept` on any other item → `not_allowed`; a suggestion that
  changed meanwhile (an opposite signal reset it) → `unknown_item`. Added
  within protocol 1: a new `kind` and a new `action` value; an older client
  shows the item as a note whose "Yok say" works.
- **Misunderstood turns** (T28.3, feature `dev_misunderstood`): a `type:"note"`
  item with `kind:"misunderstood"`, `message` "yanlış anlaşılan komut (sesli)" /
  "… (yazılı)", `count` 1, the fields `input` / `cause` / `tier` / `route` above
  and the flagged turn's text in `commands`; open ones count in `open`.
  `dev_action` `cause_stt` ("Ses tanıma") and `cause_understanding` ("Anlama")
  set the cause of a `voice` note; they change neither `status`, `count` nor
  `lastSeen`, are idempotent, may be changed again, and any device may use
  them (`canManage` is not needed). On a `text` note, on any other item and on
  the development Core → `not_allowed`. `ignore` / `fixed` work as on other
  notes. Added within protocol 1: a new `kind`, new optional fields and new
  `action` values; an older client shows the item as an unknown note kind with
  its `commands` and working "Yok say" / "Düzeltildi".
- The device is the one from the token, never `hello.client`.
- `dev_count` is sent to every authenticated socket when the badge count
  changes, only by a Core with the feature `dev` (clients that do not know the
  frame ignore it). `dev` frames go only to the requesting socket.

## Development Core link

T21.3 / T21.4 (docs/13 §7.7, M7, K10a). The development Core (`SHADOW_ROLE=dev`, on
the PC) never writes memory or dev-notes itself; it sends them, and its
notifications, to the Pi Core over `/ws` with its own device token. The Pi
side is `core/src/dev-role.ts`, the development Core's client
`core/src/dev-link.ts` (see *The development Core's side* below).

```json
{"type":"hello","protocol":1,"token":"…","client":"core","clientVersion":"0.2.61","role":"dev"}
{"type":"dev_write","id":"w-1","kind":"memory_note","payload":{"kind":"preference","text":"Kullanıcı çay sever."}}
{"type":"dev_write_result","id":"w-1","ok":true}
{"type":"dev_notify","id":"w-2","item":{"title":"whisper-svc yanıt vermiyor","body":"…","key":"service:whisper-svc"}}
{"type":"dev_write_result","id":"w-2","ok":false,"code":"rejected","message":"…","reason":"suppressed"}
```

**Who may open it.** All of these, checked after the token and the protocol
number (a failure is `error unauthorized` + close 4401, the same answer for
every check; the Core's log names which one):

- the feature is on (`dev_role` in `welcome`): role prod, `CORE_DEV_ROLE_DEVICES`
  lists a device and `CORE_AGENT_SOURCE` is one IPv4 address (not `0.0.0.0`).
  `CORE_AGENT_TOKEN` is not needed. Otherwise every `role:"dev"` is refused;
- the token's device is in `CORE_DEV_ROLE_DEVICES`;
- the connection came in on a plain listener (never the TLS listener);
- the socket's peer address is `CORE_AGENT_SOURCE` (or its IPv4-mapped IPv6
  form), read from the socket, never from a header. A loopback peer passes only
  when `CORE_AGENT_SOURCE` is `127.0.0.1`.

The link device needs a token of its own: if its token is also another
device's `DEVICE_TOKEN_<NAME>`, the Core refuses to start. A non-string
`role` counts as an unknown role (4400). A device in `CORE_DEV_ROLE_DEVICES` is a write-link device only: its hello
without `role` is refused (4401), also while the link is off, and its bearer
token gets 401 on `POST /device/state`. The link does not depend on the PC's
development switch (`agent_mode`).

**What the session gets and may send.** `welcome` (with `features`, `version`,
`warnings`), then only one `dev_write_result` per frame it sent (also for
`dev_notify`), in the order sent. No `state`, `services`, `pc`, `dev_count`,
`pc_permissions_count`, `notification` or any other broadcast; it is not a
speaker for urgent speech and has no model turn, tool, history or
confirmation. It may send only `dev_write` and `dev_notify`; every other frame
(`user_text`, `audio`, `ping`, `confirm_response`, `speech_prefs`, the list and
action frames, …) gets `error not_allowed` (with its `id` when it had one) and
does nothing. Both frames are strict: an unknown field is `bad_request`.

**Limits.** A frame over 64 KiB (text or binary) closes the socket (1009);
nothing sent after it is applied. A binary frame gets `bad_request`. At most 60
frames per 10 s per session (refused and binary frames count) and at most 32
waiting to be applied; beyond either `error busy` (with `id`), nothing applied.
At most 100 `dev` items in the inbox and 64 services in the dev-notes catalog
for a `catalog` op that adds one (`rejected`, `reason:"full"`).

**`dev_write_result`.** `{"ok":true}`, or `{"ok":false,"code","message","reason"?}`:

| `code` | When |
|---|---|
| `bad_request` | The payload is not the fixed shape below (unknown field, wrong type, too long, invalid value). Nothing written. |
| `rejected` | The Pi's store refused it; `reason` is the store's reason: memory `secret`, `personal_number`, `health`, `private_path`, `transient`, `permission`, `lesson`, `tombstone`, `duplicate`, `memory_full`, `note_full`, `brief_full`, `invalid_text`; notifications `suppressed` ("Tekrar gösterme" on its key) or `full`. |
| `unknown_item` | `memory_forget`: none of the ids exists; `dev_note` `status`: no note has the key. |
| `unsupported` | `memory_update` (reserved, not taken), or memory is off on the Pi (`CORE_MEMORY=off`). |
| `unavailable` | The memory or notifications file cannot be read or written now. |
| `internal` | Anything else. |

**Payload shapes** (fixed by T21.3). Every write goes through the Pi's own
store and its checks; records the link creates carry `origin:"dev"` (additive:
older records have no `origin`, an unknown value read from a file is dropped).

| `kind` | `payload` | Applied as |
|---|---|---|
| `memory_note` | `{"kind":"alias"\|"preference"\|"person"\|"routine"\|"fact"\|"identity","text":"…","keywords"?:["…"]}` or `{"kind":"lesson","rule":"ask_first"\|"never","target":"…","keywords"?:["…"]}`; `text` 1-160 chars, at most 6 keywords of 1-40 chars. | The `memory_note` tool's checks, then the store's normal form, output filters, tombstones and budgets. Entry `source` `{"by":"tool","origin":"dev"}`. |
| `memory_forget` | `{"ids":["m-7f3a9c",…]}`, 1-200 entry ids; nothing else (no `all`, no text). | Existing entries removed and tombstoned (as a UI delete); unknown ids change nothing. The development Core sends its `all` as the ids its mirror holds and does not send a text alone. |
| `memory_update` | Reserved. | Always `unsupported`. |
| `dev_note` | `{"op":"catalog","service":"<name>","tools":[{"name":"<name>","classified":false,"level":"read"\|"write"\|"confirm"\|"deny"}],"exactRules":["<name>"]}` (at most 1000 tools / rules) | `DevNotes.recordCatalog`; notes it creates get `origin:"dev"`. |
| | `{"op":"turn","note":{"kind":"missing_capability","reason","tool","service"?}}`, `{"kind":"wandering","trigger","tier","routeSource","routeRule"?,"tools"}`, `{"kind":"tool_error","service","tool","errorClass"}`, `{"kind":"rule_suspended","ruleId","reason"}`, `{"kind":"unknown_name","name"}` (enum values as in dev-notes; tool, service, route and rule names are identifiers; no `message`, no `turnId`) | `TurnNotes.record` (the Pi builds the message); a new note gets `origin:"dev"`. |
| | `{"op":"status","file":"tools"\|"turns","key":"<note key>","status":"ignored"\|"fixed"}` | The note's Development-tab status; its `origin` is unchanged. |

Names (`service`, tool and rule names) are identifier characters only
(`A-Z a-z 0-9 _ . : -`, 1-128). Notes that already existed on the Pi keep their
`origin` (none) when the link counts them again.

**`dev_notify`** `item`: `{"title":"…","body"?:"…","key"?:"…"}`; title 1-200
chars after any leading `[dev]` markers are removed, body at most 2000, key
1-128. Stored with `source:"dev"`, `urgency:"normal"`, `origin:"dev"` and the
title without the marker; every client gets it as any inbox item, with the
title `[dev] …` (exactly one prefix) and `origin:"dev"`. Never spoken (no urgent
dev item exists), so quiet hours do not matter; "Tekrar gösterme" works on a
keyed item as on any other. A `key` updates the link's own item of that key
(in the `dev` source only, never one of the Pi's).

### The development Core's side (T21.4)

**Settings** (environment or `.env`, read only in role dev):
`SHADOW_DEV_PI_URL` = `ws://<pi-lan-address>:<port>/ws` (plain `ws://` only;
`wss://`, a user/password, a query, a fragment or another path are refused)
and `SHADOW_DEV_PI_TOKEN` = the development Core's device token on the Pi
(16+ characters). Missing or invalid: no connection, one warning at startup
naming the setting (never its value), and every write is dropped as
`not_configured`. A role-prod Core does not read them and builds no link.

**Connection.** One `/ws` connection, `hello {protocol:1, token, client:"core",
clientVersion, role:"dev"}`. The link is up only after a `welcome` whose
`features` list `dev_role`. A `welcome` without it (a Pi that does not take
the link), an `error` before `welcome`, or a close 4400 / 4401 is a refusal:
the next attempt waits 5 minutes (a wrong token is never pressed in a loop).
Any other failure (connection refused, no `welcome` within 10 s, a drop)
retries after 1 s, doubling up to 60 s; the delay starts over only after the
link stayed up 30 s. While up, a WebSocket ping every 30 s (a control frame,
not the `ping` frame, which the link may not send); no pong by the next one
ends the socket. Link state changes are logged once each, with the Pi's
`host:port`, never the token.

**Writes.** Each memory or dev-notes write is one `dev_write`, each
notification the development Core raises one `dev_notify`, with ids
`w-<n>`. Each waits at most 10 s for its `dev_write_result`; at most 32 wait
at once (the Pi's own queue limit). Nothing is queued while the link is not
up and nothing is ever resent.

**Dropped writes (M7).** A write that the Pi does not take is appended, with
its full content, to `<data>/dev/dropped-writes.jsonl` as one JSON line
`{"ts":<epoch ms>,"kind":"memory_note"|"memory_forget"|"memory_update"|"dev_note"|"notify","payload":{…},"reason":"…","detail"?:"…"}`
(`kind:"notify"`: a `dev_notify`, `payload` = its `item`), plus one warning
log line with kind and reason only. `reason`:

| `reason` | When |
|---|---|
| `not_configured` | `SHADOW_DEV_PI_URL` / `SHADOW_DEV_PI_TOKEN` missing or invalid. |
| `no_link` | The link is not up (Pi unreachable, connecting, refused). |
| `timeout` | No `dev_write_result` within 10 s. The Pi may still have applied it. |
| `disconnected` | The link closed while the result was awaited. The Pi may have applied it. |
| `busy` | 32 writes already waiting here, or the Pi answered `error busy`. |
| `too_large` | The frame would be over 64 KiB; it is not sent (the Pi would close the link for it). |
| `shutdown` | The Core stopped first (1 s grace for results in flight); also any write after that. The Pi may have applied it. |
| `bad_request`, `rejected`, `unknown_item`, `unsupported`, `unavailable`, `internal` | The Pi answered `ok:false` with this `code`; its `reason` (e.g. `duplicate`, `suppressed`) is `detail`. Kept too, so no refusal is silent. |

The producer is told: the memory tools answer that nothing was saved or
deleted (the Pi "did not take it" for a Pi refusal, "could not be reached"
otherwise); a UI `memory_delete` answers `error bad_request` for
`unknown_item` (as in role prod), `error internal` otherwise.

**Notifications.** Every item the development Core raises stays in its own
inbox (`<data>/dev/notifications/`), so the development UI and the tray (the
`inbox` counts of its loopback `GET /health`) show it whether or not the Pi
took it. After each raise it is also sent as `dev_notify`: `title` as stored
(without `[dev] `; the Pi adds it), `body` when not empty, and for a keyed item
`key` = `<source>:<key>` (`<source>:h-<40 hex of SHA-256(key)>` when longer
than 128 characters), so items of different producers stay apart in the
Pi's one `dev` source. A keyed item raised again with the same title and body
and without `renotify` is not sent again. A resolved or deleted item is not
removed on the Pi (the link has no such frame).

**Band.** The development Core sends `dev_link {connected}` (see *Core →
Client*) after `welcome` and on every change; `connected:false` (not
configured, unreachable, refused) shows "[dev] Pi'ye ulaşılamıyor, yazmalar
yerelde kaydediliyor" under the "dev" band. A client that does not know the
frame ignores it; the Pi never sends it.

## Notifications

With the feature `notifications`. Design:
[`docs/08-learning-fast-path.md` §T7.w.5](08-learning-fast-path.md#t7w5-notification-store).
One shared inbox for the home, kept by the Core in
`<SHADOW_DATA_DIR>/notifications/notifications.json`. Items come from producers
inside the Core (backup, service health, Home Assistant, Claude login; see
[`docs/09`](09-notification-producers.md)); clients list them and mark them read / unread or
delete them. Development items are not notifications; one card says how many of them wait for
approval (source `decision`, [docs/19 D13](19-scheduled-jobs.md#d13-the-suggestions-card)).

```json
{"type":"notifications","id":"q1","unread":1,
 "items":[{"id":"n-0123456789abcdef","source":"service","urgency":"normal","title":"…","body":"…",
           "createdAt":"2026-11-07T18:00:00.000Z","updatedAt":"2026-11-07T18:05:00.000Z",
           "readAt":null,"raised":2}]}
```

| Field | Meaning |
|---|---|
| `id` | `n-` + 16 hex characters; send it back as `notification_action.notificationId`. |
| `source` | Short producer name (`service`, `backup`, `ha`, `device-state`, `turn`, `test`). Clients show unknown values as-is. |
| `urgency` | `normal` or `urgent`. Clients treat unknown values as `normal`. |
| `title`, `body` | Short Turkish text; `body` may be empty. |
| `spoken` | Optional (T76, added in protocol 1 without a version bump): one line, at most 200 characters, to say instead of title + body when the frame has `"speak":true`. The field alone never makes a client speak: on a `normal` item it is only carried. Absent = title + body are read. System notifications and the inbox show title + body. |
| `turnId` | Optional (T88.4, added in protocol 1 without a version bump): on `source:"turn"` items that announce an answer, the message id of that turn. An id only (`[A-Za-z0-9_-]`, at most 128), never text (T82.1). A tap asks for it with `turn_request`; the Core gives a turn only to the device that asked it, so on another device (or without the field) the tap opens the history. |
| `createdAt`, `updatedAt` | ISO 8601. A producer raising the same condition again replaces title / body / urgency and bumps `updatedAt`; `raised` grows only when it is meant to be noticed again. |
| `readAt` | ISO 8601 when read on any device, `null` while unread. Shared by every device. |
| `raised` | How many times it was raised to be noticed: 1 for a new item, one more each time the producer reminds of it (`renotify`). A changed text alone does not count (T97.2). Clients show an unread item again when it changes. |
| `origin` | Optional (T21.3): `"dev"` on an item the development Core sent over its write link (`source` is then `dev` and `title` starts with `[dev] `). Absent on the Core's own items. |
| `urgencyFeedback` | Optional (T49, added in protocol 1 without a version bump): `false` on a `source:"ha"` item that never takes `urgent_yes` / `urgent_no` (the `ha:access` item; the Core would answer `bad_request`). Clients then do not offer "Bu acildi" / "Acil değildi" on it. Absent = offered as before (feature `ha_urgency_feedback` + `source:"ha"`). |

The producer's dedupe key is not sent. Items are kept until the user deletes
them or the producer resolves them.

- `notifications_list` is answered with `notifications` (same `id`): every item,
  most recently updated first, and `unread`.
- `notification_action` `action` is one of `read`, `unread`, `delete` and
  `suppress` (the last with the feature `notifications_suppress`). It is
  answered with a fresh `notifications` frame (same `id`). `read` / `unread` are
  idempotent (repeating one changes nothing and broadcasts nothing). Errors
  (with `id`): an unknown or already deleted `notificationId` → `unknown_item`;
  a malformed frame (missing `notificationId`, unknown `action`) → `bad_request`.
- Every change goes to **every authenticated socket**: `notification` with the
  whole item for a new or changed item (raised again, read, unread), and
  `notification_removed` for a deleted or resolved one (its system notification goes too, also on
  phones that are not connected: *Push notifications*). The socket that asked
  gets the broadcast too. Clients that do not know these frames ignore them.
- **Urgent items are spoken once, on one device.** When an urgent item is
  raised (new, or raised again as a new reminder), the `notification` frame to
  exactly one socket carries `"speak":true`: among the sockets whose client
  sent `speech_prefs` with `enabled:true`, the one whose device had the most
  recent turn (ties: that socket's own latest turn, then the newest socket).
  That client speaks `spoken`, or title + body without it, through its usual speech path. With no such
  socket the item is **pending speech** (kept in the Core's memory only, lost
  on a Core restart): the next socket that turns speech on (its first
  `speech_prefs` with `enabled:true` after `welcome`, or on again after off)
  gets `notification` with `"speak":true` for it, to that socket only, if the
  item still exists and is still urgent and unread; then it is no longer
  pending. Read, delete or resolve on any device cancels it. So a reconnect
  speaks only items still pending speech, once, on one socket. Otherwise
  `speak` is never sent again for the item: not in `notifications`, not when
  it is read or changed without a new reminder. Being spoken does not mark an
  item read. Added within protocol 1 (T7.w.11.4): no new frame; a client that
  already speaks `speak:true` and records shown items needs no change.
- **Only a socket that can say it speaks it (T80.1).** A socket whose
  `hello.client` is `android` (the app has its own TextToSpeech fallback) is
  preferred over any other socket with speech on; among them the turn order
  above applies. A socket of any other client (the web page) only plays tts-svc
  audio, so it gets `"speak":true` (on a raise or a speech-on) only when no
  `android` socket has speech on and tts-svc answers at that moment; otherwise
  the item stays pending speech for the next socket that can say it. When a
  non-`android` socket turns speech on while an `android` socket has speech
  on, the pending items go to the `android` socket instead. A pending
  item older than 12 hours (since the raise that made it pending) is dropped
  unspoken; it stays in the inbox. No new frame or field.
- **Quiet hours** (T7.w.11.9; Core setting `CORE_QUIET_HOURS`, default
  00:00-09:00 Core host local time, `off` disables): inside the window no
  socket gets `"speak":true`. An urgent item raised then is broadcast and
  shown like any item and becomes pending speech; a socket turning speech on
  inside the window speaks nothing and leaves it pending. Nothing is spoken by
  itself when the window ends, not even by a socket already connected with
  speech on: the next socket that turns speech on after the window speaks it
  once (same rules as above: still existing, urgent and unread).
- **`suppress` ("Tekrar gösterme", T7.w.11.7)** deletes the item exactly like
  `delete` (same `notifications` reply, same `notification_removed` broadcast
  to every socket) and also keeps that condition from being shown again while
  it lasts: the Core records the item's producer `source` + dedupe key (never
  sent to clients) in `<SHADOW_DATA_DIR>/notifications/suppressed.json`
  (source, key and time only, no title or body). While the record exists the
  producer's raises of that key create, change, broadcast and speak nothing
  (no pending speech either). When the producer sees the condition end it
  resolves the key, which removes the record, so the next occurrence is shown
  again. The record survives a Core restart; producers adopt it at startup,
  so a condition that ended while the Core was down still clears it. `delete`
  records nothing ("Gördüm": a condition that lasts may come back once after
  a Core restart). `suppress` on an item without a producer key (a one-off
  item) only deletes it. Errors as for `delete`. An unreadable or invalid
  `suppressed.json` is logged and treated as empty (items are shown, never
  lost); an invalid one is kept as `suppressed.json.corrupt-<ts>`. Added within
  protocol 1: a new action value only; clients that never send it see no change.
- **`urgent_yes` / `urgent_no` ("Bu acildi" / "Acil değildi", T7.w.11.10,
  feature `ha_urgency_feedback`)** give one urgency signal for the item's Home
  Assistant alert **type** (not the item): only on `source:"ha"` alert items
  (an item of another source, or the `ha` access item "HA uyarıları okunamıyor",
  → `bad_request`). Nothing in the inbox changes and nothing is broadcast; the
  answer is the fresh `notifications` frame. A second signal of the same item in
  the same direction is not counted again. After 3 signals in one direction that
  differs from the type's current level the Development tab lists a suggestion
  (see *Development*); only "Kabul" there changes the level, and only for items
  raised afterwards (an open item keeps its urgency until the producer raises it
  again). Errors: unknown `notificationId` → `unknown_item`; type not known yet
  → `not_allowed`; the record file could not be read or written → `internal`.
  The Core keeps type key, direction, counter and approved level in
  `<SHADOW_DATA_DIR>/notifications/ha-urgency.json` (no title, body or item id).
  Added within protocol 1: new action values only.
- A phone whose app is not connected sees the items in `notifications_list` on
  its next connect; each new one also reaches it as a push while that is configured
  (see *Push notifications*).
- While the Core cannot read its notifications file (locked or otherwise
  unreadable, or invalid and not movable aside), `notifications_list` and every
  `notification_action` answer `error` `notifications_unavailable` (with `id`):
  nothing is changed or broadcast, and the file is never replaced by an empty
  inbox. Clients show the inbox as unknown, not as empty (the UI: "Bildirimler
  okunamadı" in the panel, "!" on the bell) until a `notifications` reply
  arrives. The Core logs the cause and reads the file again on the next
  request. Added within protocol 1: an older client shows it as a generic
  error. An invalid file that could be moved aside is kept as
  `notifications.json.corrupt-<ts>` and the inbox starts empty (one warning in
  the Core log).

## Push notifications

T60. The Core sends them through Firebase Cloud Messaging (FCM) so that the phone
shows a notification while the app is in the background or closed. Off until it is
configured ([docs/05 §7](05-deploy.md#push-notifications-t60)).
Code: [`core/src/push/`](../core/src/push/), Android `Push*.kt`.

**What is sent**

- Every **inbox item**, normal or urgent, when it is created and when it is raised again
  with `renotify` (not for a changed text): to every registered phone, whether it seems
  connected or not (the Core cannot tell a dead socket). A normal one comes without sound.
- An **answer** that ends after the user has left the app: to the device that asked,
  once per turn. Left = the page said `visible:false`, or the socket was gone for the
  whole grace time (*Turn handover*). After a reconnect of the Android app the Core waits
  for its next `visibility`: it may have reconnected in the background.
  Confirmations and stopped turns are not sent; a failure only as its inbox item.
- The inbox item that announces an answer (`turnId`) goes, as the same notification
  (`turn:<turn id>`), only to the phones that were not sent the answer itself.
- An item that is **gone** (resolved, deleted or "Tekrar gösterme", T97.2): a silent message
  names it, and every registered phone takes its notification away, also with the app closed;
  see *Clearing*.
- Quiet hours concern speech only; at night the phone's own "do not disturb" decides.

**Once.** The app keeps on disk which raise (`raised`) of which item it has taken
(`n-…`; for an answer `turn:<turn id>`, raise 1), from a push or from the page
(`claimItem`, [docs/03 §4.1](03-platform-adapter.md#41-methods)); a raise not newer than that is not
shown again, however late or often it arrives. In front, a push waits up to 3 s for the page to claim
the item, and is shown if it does not.

**Clearing** (T97.2). The Core collects the items that went for 2 s and sends them together,
at most 16 per message, so clearing the inbox is a few messages. The phone removes their
notifications without a sound and keeps the raise on record: a push of the item that arrives after
that is not shown. The condition coming back is a new item with a new id, so it is shown; so
would be a newer raise of the same id, and a clearing message older than the raise on the phone
changes nothing (order, replay). An item with `turnId` is cleared under `turn:<turn id>` too.

- Normal priority: a sleeping phone gets it when it next wakes, since Google slows down an app
  that wakes the phone for messages nobody sees. A notification may therefore stay for a
  while on a phone that lies still.
- FCM keeps it 12 h as well. When it could not be sent, the Core tries again every 30 min for
  12 h, in memory only (a restart forgets it; a normal stop first sends what waits, for at most 2 s).
- What was missed anyway is put right when the app gets its inbox: the page has the
  notifications of items that are no longer listed removed (`shownItems`, `dismissItem`,
  [docs/03 §4.1](03-platform-adapter.md#41-methods)). While it is connected it does so at each
  `notification_removed`. An answer's notification without an inbox item stays until it is tapped or swiped.
- The page's own "N yeni bildirim" summary (id `summary`, T98.3) goes when none of the items it
  counted is unread any more: read, deleted or resolved, here or on another device. Opening the
  panel reads nothing, so it removes nothing. A second summary replaces the first and stands for the
  unread items of both. After a page restart the page no longer knows what was counted; the summary
  then stands for everything unread at that moment, so it may stay longer but never goes too early.
  Only the page does this: with the app closed the summary stays until the app next gets its inbox.
- An app from before T97.2 ignores the message by its `v`; with a Core from before T97.2 the
  page still clears what it learns of itself.

**What Google sees:** that the Core sent the app on this phone a data message, when,
with which priority, and its size in steps of 512 bytes; from `v` and the priority also whether it is a
notification or a clearing message. No text, title or id. The data of a notification
is `{"v":"1","d":"<base64url: iv(12) + ciphertext + tag(16)>"}`, AES-256-GCM with the
phone's own key and `shadow-push:v1:<keyId>` as additional data. Inside:
`{"sentAt","item","raise","title","body","urgent"}` (title at most 120
characters, body 1000), padded with spaces. A clearing message has `"v":"2"`, `shadow-push:v2:<keyId>`
and inside `{"clear":[["<item>",<raise>],…]}`. The phone refuses a message it cannot open,
a raise it has and a notification older than 13 h (FCM keeps it for at most 12 h).

**Registration** (`/device/push`, plain listeners only, the same device token and
error answers as *Device state*, `405` with `Allow: GET, POST`):

| Request | Answer |
|---|---|
| `GET` | `200` `{"firebase":{"applicationId","apiKey","projectId","senderId"},"keyId":"…"\|null}`: the client values the app starts Firebase with, and the key the Core has for this device |
| `POST` `{"token":"<FCM token>","keyId":"…","key":"<32 bytes, base64url>"}` | `204`; replaces the device's registration |
| either, while push is off (or an older Core) | `404` |

The app makes the key, keeps it encrypted under its Android Keystore key and sends a new
one with each new FCM token. The Core stores registrations in
`<SHADOW_DATA_DIR>/push/registrations.json`, drops one when FCM says the app is gone
or the device's `DEVICE_TOKEN_<NAME>` no longer exists. Neither tokens, keys nor texts
are logged. A failed send is repeated at most three times (after 2, 15 and 60 s, or as FCM
asks), then given up: the item is in the inbox either way (a clearing message: see *Clearing*).

## PC permissions

With the feature `pc_permissions` (T17.2). Design:
[`docs/11-pc-control.md` §D3](11-pc-control.md#d3-permission-list-store-row-identity-protocol-who-may-switch).
One row per PC action + target with a switch; everything is off by default. A
row is added (off) only by a refused PC request (from T17.4 on); the page never
adds rows. With the feature `pc_permissions_delete` (T39) a row can be deleted
("Kaldır"); the next refused request for the same target adds it again, off.
Display plus one switch (and "Kaldır"), never a push or a sound.

```json
{"type":"pc_permissions","id":"p1","unseen":1,"canManage":true,"available":true,
 "rows":[{"rowId":"p-3f9a1c2e5b7d0a11","action":"open_app","kind":"app","group":"apps","label":"Steam",
          "enabled":false,"seen":false,"requests":2,
          "createdAt":"2026-11-14T18:00:00.000Z","lastRequestedAt":"2026-11-14T18:05:00.000Z",
          "changedAt"?:"…"}]}
```

| Field | Meaning |
|---|---|
| `rowId` | `p-` + 16 hex digits (deterministic for action + target); send it back as `pc_permission_set.rowId`. |
| `action` | `open_app`, `focus_app` (T92), `close_app`, `force_close_app`, `open_site`, `web_search`, `media_search`, `volume`, `media`, `lock`, `sleep`, `shutdown`, `restart`, `play_game`. Clients show unknown values as-is. |
| `kind` | Target kind: `app`, `steam`, `epic`, `battlenet`, `site`, `search`, `system`. |
| `group` | The page heading (T35.1), computed by the Core from the target: `power` (lock, sleep, shut down, restart), `apps`, `games` (Steam / Epic / Battle.net), `sites`, `search` (web, YouTube, YouTube Music), `watch` (Prime Video, HBO Max, Anizium), `audio` (volume, media keys). Additive: older Cores do not send it (clients then guess from `kind` / `action`); clients show an unknown value under a generic heading. |
| `label` | The target's display name (`Steam`, `youtube.com`, `Ses düzeyi`); the client adds the verb of `action` ("Steam · aç"). |
| `enabled`, `seen` | The switch; `seen: false` = added by a refused request and not yet seen on the page. |
| `requests`, `createdAt`, `lastRequestedAt`, `changedAt` | How often it was asked for, ISO 8601 times; `changedAt` only after a switch. |
| `unseen` | Badge count: rows with `seen: false`. |
| `canManage` | Whether this device may send `pc_permission_set` and `pc_permission_delete`. |
| `available` | `false` when the Core could not load its list (then `rows` is empty and `unseen` 0). |

Rows never carry the target id, spoken aliases, search texts or device names.
Rows are sorted most recently requested first.

- `pc_permissions_list` is answered with `pc_permissions` (same `id`), also
  while the list is unavailable (`available: false`).
- `pc_permission_set` sets `enabled` to the given value (explicit, never a
  toggle: a repeat changes nothing and answers the fresh list) and marks the
  row seen; answered with a fresh `pc_permissions`. Every change is logged with
  the device.
- `pc_permission_delete` (feature `pc_permissions_delete`, T39) removes the
  row; answered with a fresh `pc_permissions` (without it). Every delete is
  logged with the device. The row is not remembered anywhere: the next refused
  request for the same target adds it again through the normal refusal path,
  **off** and unseen, counter 1 ("izinli değil"). Deleting an unseen row moves
  the badge (`pc_permissions_count`).
- `pc_permissions_seen` marks every row seen (the UI sends it after the list
  arrived on the open page); answered with a fresh `pc_permissions`.
- Errors (with `id`): `pc_permission_set` / `pc_permission_delete` from a device not listed in
  `CORE_PC_PERMISSION_DEVICES` (unset or empty = nobody) → `not_allowed`, checked
  first; list unavailable → `pc_permissions_unavailable`; unknown `rowId` →
  `unknown_item`; the file could not be written → `internal` (nothing changed);
  malformed frame (`rowId` not `p-` + 16 hex digits, `enabled` not a boolean, or
  a missing `id`) →
  `bad_request`. `pc_permissions_seen` while unavailable →
  `pc_permissions_unavailable`.
- `pc_permissions_list` and `pc_permissions_seen` are open to every authenticated
  device (they do not change what the PC does).
- The device is the one from the token, never `hello.client`.
- **Only these frames switch or delete a row**, and `pc_permission_grant` with
  `scope:"always"` (T93, *Permission buttons*). `user_text` and `audio` only
  start turns; no router rule, model tool or learned rule produces
  `pc_permission_set` / `pc_permission_delete` or reaches the store's switch or
  delete (docs/11 D3 "Structural separation", pinned by core tests). A stolen
  token of a listed device can still send them: keep the list short.
- `pc_permissions_count` is sent to every authenticated socket when the unseen
  count changes, only by a Core with the feature `pc_permissions`.
  `pc_permissions` frames go only to the requesting socket.
- Store: `<SHADOW_DATA_DIR>/pc/permissions.json`, read once at startup, written
  atomically on every change. A corrupt file is moved aside
  (`permissions.json.corrupt-<ts>`); a corrupt or unreadable file leaves the
  list **unavailable** until the Core restarts: nothing is written (the
  quarantined copy keeps the grants), every PC command is refused. It stays
  unavailable after a restart while the file is missing and a `.corrupt-<ts>`
  copy is next to it. Recovery is by hand (restore the quarantined copy or a
  backup; delete the copies to start empty on purpose) and a restart.

### Permission buttons (T93)

Feature `pc_permission_offer`. A PC command refused because its row is off or
missing can be allowed on its own answer:

```
→ assistant_done {id:"t1", text:"Steam için bu komut izinli değil. …"}
→ pc_permission_offer {id:"t1", offerId, label, action}      then state idle
← pc_permission_grant {id:"t2", offerId, scope:"once"|"always"}
→ state thinking, pc_permission_offer_closed {offerId, by:"once"}
→ assistant_done {id:"t2", text:"Steam bilgisayarda açıldı."}, state idle
```

- The offer goes to the turn's own socket, only to a device in
  `CORE_PC_PERMISSION_DEVICES`, and only when the turn ended with an answer and
  refused exactly one call. `label` and `action` are display values, as in a
  `pc_permissions` row.
- The grant carries the opaque `offerId` and the button, nothing else. The Core
  checks the device again (`not_allowed`), refuses it with `busy` while a turn
  runs, and takes the offer at once: one use, whatever comes of it.
- `once` runs the refused call although its row is off and changes nothing in the
  list. `always` switches the row on (as `pc_permission_set`) and then runs it.
  Confirmations, the fullscreen question and all other checks are unchanged.
- The run is a turn under the grant's `id`: `confirm_request`, `tool`, `cancel`
  and the turn handover work as for `user_text`. The press is not logged as words
  of the user; only the answer is in the history.
- An unknown, used, foreign or late `offerId` runs nothing: a normal answer says
  that the button is no longer valid, with `pc_permission_offer_closed`.
- An offer ends with `by:"once"` / `"always"` (carried out), `"expired"` (5
  minutes) or `"dropped"`: any other message of the user, a newer refusal, a new
  conversation, a row that could not be switched on (docs/11 *T93*).
- It lives in the Core session. A client removes unused buttons when its
  connection drops; a resumed session (*Turn handover*) sends an offer that is
  still open again. After a page reload the restored answer has no buttons.

## Scheduled jobs

With the feature `jobs` (T72.3). Design: [`docs/19-scheduled-jobs.md`](19-scheduled-jobs.md).
The Core's jobs (morning summary, evening check) run once a day at their time, only read,
and put one card into the inbox (source `job`). Every job is off by default.

```json
{"type":"jobs","id":"j1","canManage":true,
 "items":[{"jobId":"evening-check","title":"Akşam kontrolü","hint":"…","enabled":true,"time":"23:00",
           "last"?:{"day":"2026-12-22","outcome":"done","note"?:"12 ışık, 3 kapı/pencere; 1 açık"}},
          {"jobId":"morning-summary","title":"Sabah özeti","hint":"…","enabled":true,"time":"09:00",
           "office"?:{"time":"07:45","days":[1,3,5]}}]}
```

| Field | Meaning |
|---|---|
| `canManage` | Whether this device may send `job_set` (`CORE_DEV_DEVICES`). |
| `jobId` | Send it back as `job_set.jobId`. |
| `title`, `hint` | Turkish texts of the Core; clients show them as they are, so a new job needs no new client. |
| `enabled`, `time` | The switch and the time (`HH:MM`, the Core host's local time). |
| `office` | Office days (T84.1): on the weekdays in `days` (1 = Monday … 7 = Sunday, each at most once) the job runs at `office.time` instead of `time`; no day = `time` every day. Present only for a job that can have them, also while none is marked; absent = one time (also every job of an older Core). |
| `last` | The last run; absent while it never ran. `day`: local day of the run. `note`: fixed words and numbers, no device name. |
| `last.outcome` | `started` (running), `done` (card), `clear` (nothing to say, no card), `failed`, `timeout`, `interrupted` (the Core stopped during the run), `cancelled` (switched off during the run), `suppressed` (the card is hidden by "Tekrar gösterme"), `skipped` (usage limit, model jobs only). Clients show an unknown value without a text. |

- `jobs_list` is open to every authenticated device. `job_set` sets `enabled` and `time`
  (explicit, a repeat changes nothing); each change is logged with the device.
  Both are answered with a fresh `jobs` frame to the requesting socket only.
- `job_set.office` `{time, days}` is optional and replaces the office days as a whole. **Absent =
  they stay as they are**, so a client that does not know them changes only the switch and
  `time`, the time of the other days. For a job without `office` in its item, or malformed → `bad_request`.
- Switching off stops a run in progress and removes the job's card. Switching on,
  or a new time for today, counts from now: a time already past starts the next day.
- Errors (with `id`): device not in `CORE_DEV_DEVICES` → `not_allowed`, checked
  first; unknown `jobId` → `unknown_item`; malformed frame (`time` not `HH:MM`) →
  `bad_request`; the file cannot be read or written → `internal` (nothing changed).
- Only `job_set` changes a job: no turn, router rule, tool or learned rule does.
- Store: `<SHADOW_DATA_DIR>/jobs/jobs.json`, written on every change.

## Health

With the feature `health` (T101). Design: [`docs/21-health-data.md`](21-health-data.md) (D3, D6).
The data itself comes over *Device health*; these frames only switch and delete, and carry no health value.

```json
{"type":"health","id":"h1","canManage":true,
 "items":[{"typeId":"steps","label":"Adım","group":"Hareket","enabled":true,"last"?:"2026-12-28"}],
 "sync"?:{"at":1798525300000,"device":"phone","backfill":true}}
```

| Field | Meaning |
|---|---|
| `canManage` | Whether this device may send `health_set` / `health_delete` (`CORE_DEV_DEVICES`). |
| `typeId` | Send it back in `health_set` / `health_delete`. |
| `label`, `group` | Turkish texts of the Core. Items come in table order; a new `group` value starts a group. |
| `enabled` | Whether data measured from now on is stored. Every type is on by default. |
| `last` | Last local day with data; absent = none. |
| `sync` | The phone's last complete run (`backfill`: history is still being read); absent = never. |

- `health_list` is open to every authenticated device. All three are answered with a fresh `health`
  frame to the requesting socket only; each change is logged with the device and the type.
- `health_set` is explicit, a repeat changes nothing. What was measured while a type was off is not
  stored later either.
- `health_delete` removes the type's stored data up to now, and older data that arrives later stays out.
  Clients send it only after a confirmation by touch, never by voice.
- Errors (with `id`): device not in `CORE_DEV_DEVICES` → `not_allowed`, checked first; unknown `typeId`
  → `unknown_item`; malformed frame → `bad_request`; the files cannot be read or written → `internal`. After an
  `internal` on `health_delete` the delete may have begun: the Core finishes it at its next start or before it
  stores the type again; sending it again is harmless.
- Only these frames switch or delete: no turn, router rule, tool or learned rule does.

## Hey Shadow

With the feature `wakeword` (T42). Design: [`docs/20-wake-word.md`](20-wake-word.md).

- `audio.wake: true` (optional): recorded because the phrase was heard, from that moment on. A
  phrase that is in it all the same is removed from the transcript. Nothing left (or nothing
  recognised) → `wake_empty` instead of `transcript`, no error; the last conversation turn stays
  as it was. The same while a confirmation is open: a wake turn never answers a card.
- Unlike other messages it may be sent while a turn runs. That turn goes on; only when a command
  is found does the Core stop it itself (after the `transcript`) and start the new one.
- `wakeword_add` `{kind: "phrase"|"other", data}`: a base64 WAV, 16 kHz mono 16-bit, 0.3 to
  180 s. `phrase`: "Hey Shadow" is said in it; `other`: it is not.
- `wakeword_set_head` `{head}`: the personal head, or `null` for none: `{version, sha256,
  weights, bias, threshold, trainedAt, recordings}`. `recordings: 0`: the model's own weights
  with another threshold. `wakeword_clear` deletes the recordings **and** the head.
- `wakeword_set_while_speaking` `{on}`: whether every device listens also while Shadow speaks;
  stored by the Core, on by default, not touched by `wakeword_clear`. `wakeword_profile` names it
  as `whileSpeaking`. An older Core leaves it out: then no device does, and none offers the switch.
- `model`: the installed "Hey Shadow" model as `{version, sha256, dim, frames, weights, bias,
  threshold, negatives, negativesSha256}` (the hashes are those of the two files), or `null`:
  none is installed and no device listens. An older Core leaves it out, which means the same.
  It changes only with a restart of the Core. `wakeword_model_get` brings the files; without
  a model it is `unknown_item`. A client keeps them by hash, asks only when the hash is a new
  one, and does not use a file whose hash is another.
- `recordings[]`: `{recordingId, kind, durationMs, addedAt}`, newest first.
- Every authenticated device may use them. Errors (with `id`): another audio format, a length
  out of range or no room (300 recordings, 40 MB) → `bad_request`; unknown recording →
  `unknown_item` (deleting one that is gone is no error); a file error → `internal`.

## Device names

With the feature `names` (T4.4b). Design:
[`docs/14-intent-gate-and-confirmed-names.md`](14-intent-gate-and-confirmed-names.md)
Decisions 6-8. A confirmed name maps the words the user said for a device to a
device fingerprint (canonical name, domain, areas). Entries are created only by
"Evet, hep bu" on a confirm card (see *Confirmation flow*); there is no add or
edit frame.

```json
{"type":"names","id":"n1",
 "items":[{"id":"n-3f9a1c","spoken":"bahçe pompasnı",
           "target":{"name":"Bahçe Pompası","domain":"switch","areas":["Bahçe"]},
           "status":"active","missingSince":null,
           "lastUsedAt":"2026-11-21T18:40:00.000Z","uses":4}]}
```

| Field | Meaning |
|---|---|
| `id` | `n-` + 6 hex digits; send it back in `names_delete.ids`. |
| `spoken` | The user's words for the device. |
| `target` | The device fingerprint as seen when confirmed: `name` (canonical), `domain`, `areas` (may be empty). |
| `status` | `active`, or `passive` after 30 days without a break missing from the live context (never used again; a fresh "Evet, hep bu" for the same words replaces it). Clients show unknown values as-is. |
| `missingSince` | ISO 8601 of the first live context that lacked the device since it was last seen; `null` while it is seen. An active entry with a time is not used while missing ("Bulunamadı"). |
| `lastUsedAt`, `uses` | Last tier-0 use (ISO 8601, `null` = never) and the use count. |

Items never carry the match keys.

- `names_list` is answered with `names` (same `id`).
- `names_delete` deletes the given entries (any status), in order, and is
  answered with a fresh `names` frame. Ids that are not (or no longer) stored
  are ignored. `ids` must hold 1-200 non-empty strings (duplicates are
  dropped), else `error bad_request`.
- File that cannot be read: `names_list` is answered with an empty `items`
  list (no error); `names_delete` answers `internal` ("device names are
  unavailable"). A corrupt file is moved aside at load, so the list then
  starts empty.
- A write failure in `names_delete` stops the batch with `internal` ("device
  names could not be written"); ids before it in the batch stay deleted. A
  Core without a store answers both requests with `bad_request` ("device
  names are disabled").
- Every authenticated device may list and delete (as with memory). The panel
  does not depend on memory being on.
- `names` frames go only to the requesting socket.
- Store: `<SHADOW_DATA_DIR>/device-names/names.json`, written atomically; a
  corrupt file is moved aside and the Core starts with no confirmed names.

## Voices

`{"type":"voices","id":"v1"}` returns the voices tts-svc can speak with:

```json
{"type":"voices","id":"v1","default":"tr_TR-dfki-medium",
 "voices":[{"id":"tr_TR-dfki-medium","label":"DFKI (orta kalite)","quality":"medium"},
           {"id":"tr_TR-fahrettin-medium","label":"Fahrettin (orta kalite)","quality":"medium"},
           {"id":"tr_TR-fettah-medium","label":"Fettah (orta kalite)","quality":"medium"},
           {"id":"tr_TR-f2-supertonic","label":"Supertonic F2 (kadın)","engine":"supertonic"}]}
```

- `default` is tts-svc's default voice (`TTS_VOICE`); it is always the first entry of `voices`.
- `voices` lists loaded voices and voices tts-svc can download on first use
  (tts-svc `/health` `available`). `label` is a human-readable Turkish name built
  from the id; `quality` is Piper's quality (`x_low`, `low`, `medium`, `high`) and
  is absent for ids outside Piper's `<lang>-<name>-<quality>` scheme.
- `engine: "supertonic"` marks the five female Supertonic 3 voices
  (`tr_TR-f1-supertonic` … `tr_TR-f5-supertonic`, F2 listed first): they take
  `steps` and have no `quality`.
- The list comes from tts-svc's `GET /health` and is cached for 30 s. If tts-svc is
  not configured, unreachable or not ready, the reply is
  `{"type":"error","id":"v1","code":"tts_unavailable","message":"…"}`.

`speak.voice` selects a voice by `id`. It is optional: absent, `null`, empty or
unknown ids (not in the current list) use the default voice — never an error. A
non-string `voice` is a `bad_request`. The choice is per `speak` frame; the Core
stores no per-client voice.

`speed` and `steps` (feature `speech_tuning`, T59.2) say how the voice speaks. Both
are optional in `speak` and `speech_prefs`, absent or `null` = the default, and
apply also when the default voice speaks. The Core clamps a number outside the
range (tts-svc does the same); anything else is a `bad_request`. The protocol
number stays 1.

| Field | Range | Default | Meaning |
|---|---|---|---|
| `speed` | 0.7-1.5 | 1 | Pace relative to the voice's normal one, for every voice. |
| `steps` | 5-12, integer | 8 | Quality of `engine: "supertonic"` voices: higher = better but slower. Other voices ignore it. |

The clips keep the voice's own sample rate (Piper 22.05 kHz, Supertonic 44.1 kHz);
players take it from the WAV header.

A Supertonic voice that cannot speak (its ~400 MB model is still downloading, or
a synthesis fails or would take too long) is reported as `error tts_unavailable`;
no other tts-svc voice steps in.
The rest of this section is about Piper voices.

The first `speak` with a voice that tts-svc has not loaded yet makes tts-svc
download (~63 MB, SHA-256 verified) and load it. tts-svc waits up to
`TTS_VOICE_LOAD_WAIT_S` (default 20 s, below the Core's 30 s tts-svc timeout)
and then answers "still loading"; the Core reports that as
`error tts_unavailable` ("… still loading voice …; try again shortly") while the
download continues, so a later `speak` succeeds. A voice already on disk loads
in a few seconds and normally succeeds on the first request. Clients may fall
back to the default voice (omit `voice`) when this happens.

## Pronunciation lexicon

Before synthesis the Core writes clock times as words (`14:46` → "on dört kırk altı", see
[04 §Clock rules](04-router.md#clock-rules-t89)) and passes the text through a pronunciation lexicon,
so the Turkish voices say e.g. "Shadow" as "Şadov". Only the text sent to
tts-svc changes; the client's displayed text, transcripts and conversation
records keep the original. The lexicon is the repo-root `pronunciations.yaml`
(path override: `SHADOW_PRONUNCIATIONS_FILE`), a flat `word or phrase: spelling`
mapping read once at Core start. A missing file means no rewriting; an invalid
file is ignored with a warning (the Core still starts).

Matching: whole words only (Unicode letters, digits and `_` are word
characters, so `Shadowlar` is untouched unless listed itself); case-insensitive
including Turkish I/ı/İ/i, the replacement inserted as written (`SHADOW` →
`Şadov`); a suffix after `'` or `’` is kept (`Shadow'u` → `Şadov'u`); multi-word
keys allowed, longest key first. The matching code (`core/src/pronunciation.ts`)
has no I/O, so the same entries could later be offered to clients that speak
with on-device TTS; today Core-side `speak` and `speech_chunk` use it.

## Service health

The Core checks every `services.yaml` entry every `CORE_HEALTH_INTERVAL_MS`
(default 30000), each check bounded by `CORE_HEALTH_TIMEOUT_MS` (default 3000).
Polling runs continuously, whether or not a client is connected; a round starts
only after the previous one finished, so checks never overlap.

| Kind | Check | `ok` / `loading` |
|---|---|---|
| `http` | `GET <url><health>` | 200 → `ok`; 200 `{"status":"idle"}` → `ok` with detail `idle`; 503 `{"status":"loading"}` → `loading`; anything else → `down` |
| `mcp` (SSE, e.g. Home Assistant) | `GET <url>` with the bearer token, `Accept: text/event-stream`; the stream is closed right after the response headers — no MCP message is sent, no tool is listed or called | 200 `text/event-stream` → `ok` |
| `mcp` (streamable HTTP) | same GET | any non-auth answer below 500 except 404 → `ok` |
| `vault` | the vault folder exists | → `ok` |

A disabled service (in the file, or by a missing environment variable) is
reported as `disabled` and never checked.

**Hysteresis (T7.w.13).** A service shown as `ok` or `loading` is shown as
`down` only after 2 failed checks in a row (`DEFAULT_HEALTH_DOWN_AFTER`,
`core/src/health.ts`; not an environment setting): one lost check (a timeout
while the PC is busy, a service restart) keeps the shown status and is only
logged, and a real outage still shows within two intervals (60 s at the
default 30 s). A single check that is not `down` is shown at once (recovery is
not delayed), and the first round shows what it found. Clients (`services`),
`GET /health` and the tray all see the shown status, never the raw check; a
held-back failure updates only `checkedAt`, so it sends no frame.

`items` is the full list in `services.yaml` order. It is sent to each
authenticated client after `welcome` + `state` (once the first round has
finished) and to all clients whenever a `status` or `detail` changes;
`checkedAt` alone changing does not trigger a frame. `detail` is a short code,
never a URL, host or token; a value outside this table is sent as `error`:

| `detail` | Meaning |
|---|---|
| `timeout` | No answer within `CORE_HEALTH_TIMEOUT_MS`. |
| `unreachable` | Connection refused / DNS / network error. |
| `unauthorized` | 401/403 (wrong or expired token). |
| `error` | The service reports `{"status":"error"}` (or a 200 with an unknown `status`). |
| `idle` | `ok`: the service's model is unloaded to save memory and reloads on the next request (whisper-svc idle unload); the first request after idle is slower. |
| `bad_response` | 200 but not an event stream (e.g. a proxy page). |
| `http_<status>` | Any other HTTP status. |
| `not_found` | The vault folder is missing. |
| `not_configured` | `disabled`: a required environment variable is missing. |
| `off` | `disabled`: `enabled: false` in `services.yaml`. |
| `pc_off` | `down`: the service runs on the PC and the PC is `off` (*PC state*); not checked, no outage notification (T13.3). Only with the agent channel on. |
| `pc_dev` | `down`: as `pc_off`, the PC is in development mode (`dev`). |
| `pc_game_mode` | `disabled`: game mode on the PC stopped the service (whisper-svc / tts-svc); no problem is shown and no outage notification is raised. The tray's `core_status` still gets `down`. |

Clients must treat unknown `status` or `detail` values as "not ok" / free text.
Features keep their own errors: e.g. an `audio` frame while whisper-svc is down
still gets `error stt_unavailable`.

## PC state

With the agent channel on (feature `pc_status`), the Core derives one PC state
from the `/agent` channel and the service's last report (docs/13 §2.1):

| `state` | Meaning | UI band |
|---|---|---|
| `off` | No agent channel (the PC is off, or its service is not running). | "Bilgisayar kapalı" |
| `no_session` | Channel up; nobody signed in, or the tray is not running. | "Bilgisayar açık, oturum yok" |
| `full` | Channel up; a session with the tray. | none |
| `dev` | The PC service switched to the development Core (docs/13 §2.3). | "Bilgisayar geliştirme kipinde" |

`{"type":"pc","state":…,"since":<epoch ms>}` is sent to each authenticated
client right after `welcome` + `state` (+ `services`, when the first health
round has finished), and to every authenticated client whenever `state`
changes. `since` is the time of the last change of `state`; a Core restart
starts at `off`. Locked / fullscreen are not states and are not in the frame (a
change of them alone sends nothing). Game mode is not a state either, but
`"gameMode":true` is in the frame while it is on (T91, absent otherwise), and a
change of it alone sends the frame again with the same `since`.

**Turning game mode off (T91, feature `pc_game_mode`):** while `gameMode` is
true the UI shows "Oyun modunu kapat". It sends
`{"type":"pc_game_mode_off","id":"g1"}`; the Core checks the permission row
(docs/11 T91), asks the PC and answers
`{"type":"pc_game_mode_result","id":"g1","ok":true|false,"message":"…"}`.
`message` is Turkish and shown as is, also for a refusal (row off, PC not
connected, PC app too old, docker error). The answer can take up to 2 minutes;
the band itself follows the next `pc` frame.

Clients treat an unknown `state` as `off` and ignore unknown fields; clients
that do not know the frame ignore it (protocol stays 1). Without the feature
(an older Core, or the agent channel not configured) a client shows no PC band.
The wake offer next to "Bilgisayar kapalı" (T22.2, T65.2): the UI shows a
**Bilgisayarı uyandır** button in the band for `off` only (not for `dev`) on
every client whose Core lists feature `pc_wake`; it sends `pc_wake` to the Core
(*Waking the PC* below), and the band follows the `pc` frames until the state
becomes `full` or `no_session` (docs/13 §2.4). The Android app no longer runs a
native wake flow (T65.2).

## Waking the PC

With feature `pc_wake` (T65.1, docs/13 §4.4 option C) a client asks the Core to
wake the PC instead of calling wake-svc itself: `{"type":"pc_wake","id":"w1"}`
on the authenticated socket (the device token of `hello` is the only
credential; a frame before `hello` closes the socket with 4401 like any other).
The Core asks wake-svc on its own box (`POST /wake`, docs/12 D1) with the wake
token it reads from its own file; the client never sees wake-svc's address or
token, and the Core sends no magic packet itself. wake-svc's lockout and wake
limits are unchanged and are the only ones (the Core adds none).

The answer goes to the requesting socket only, never as an `error`:

| `result` | Meaning | Extra fields |
|---|---|---|
| `sent` | wake-svc took the request (its `202`): the packets left; **not** proof that the PC woke. | `waitS`: how long the PC usually needs (240 s, docs/12 D2) |
| `locked` | wake-svc locked the Core after wrong tokens (`429 auth_locked`); nothing was sent. | `retryAfterS` when known |
| `rate_limited` | A wake went out moments ago (`429 rate_limited`, or another `429`); the PC may already be starting. | `retryAfterS` when known |
| `unreachable` | wake-svc did not answer (refused, timeout after 5 s, broken answer). | – |
| `not_configured` | Waking is not set up on this Core, or its token file is missing or unusable (outside Windows also when the file is open to others or writable by its group; owner/group read such as 0400, 0440, 0600, 0640 is fine). | – |
| `rejected` | wake-svc refused the Core's token (`401`): the Core's token file does not match wake-svc's. Until that file changes (content, size or modification time) or the Core restarts, the Core answers `rejected` without asking wake-svc again, so it never fills wake-svc's wrong-token lockout. | – |
| `failed` | wake-svc could not send (`503 send_failed`) or answered something else. | – |
| `read_only` | The Core runs with CORE_READ_ONLY on; wake-svc was not asked. | – |

`message` is a Turkish text the client can show as is (the same text the
assistant's `pc_wake` tool gets). Clients treat an unknown `result` like
`failed` and ignore unknown fields. The PC state (`pc` frame) still tells when
the PC is up; `pc_wake_result` only says whether the request left.

The assistant has the same action as the tool `pc_wake` (service
`shadow-wake`, level `write`, only with the agent channel): offered while the
PC state is `off`; in `dev` it is listed with a description telling the model
not to offer it but to run it on an explicit request; hidden while the PC is on
(`no_session`, `full`). Unlike `pc_wake_result`, the tool waits after a `sent`
for the agent channel (at most ~2 min; for the model it ends 15 s before the
turn's or the call's limit, so less there; ends early on cancel) and answers "Bilgisayar açıldı." or "henüz
bağlanmadı" (T68.3); the tier-0 rule "bilgisayarı aç" says the same.

## Turn lifecycle

```
user_text / audio→transcript
  → state thinking
  → assistant_delta* , tool* , (confirm_request → state awaiting_confirm → confirm_resolved → state thinking)*
  → assistant_done
  → state idle
```

Only one turn runs per session. A second `user_text` (or a non-answer `audio`)
during a turn gets `error busy`. `cancel` with the running turn's `id` aborts the
model turn, denies any pending confirmation (`confirm_resolved` with
`approved: false, by: "button"`; the conversation log records `cancel`), sends
`assistant_done` with the text streamed so far and returns to `idle`.
Conversation context is kept across turns of the same session. A closed socket
does not abort the turn: see *Turn handover*, also for the one case in which a
new message during a turn is not `busy` but stops it.

## Voice input

`audio` carries one complete utterance, base64-encoded, with its mime type
(`audio/webm`, `audio/ogg`, `audio/wav`, `audio/mpeg`, `audio/mp4`, …). The Core
sends it to whisper-svc (`language=tr`) and emits `transcript`. Then:

1. If a confirmation is pending and the transcript is a yes/no answer, it
   resolves that confirmation (`by: "voice"`) and no new turn starts.
2. Otherwise, if a turn is running, `error busy`.
3. Otherwise the transcript is handled exactly like `user_text`.

The Android app recognizes speech on the phone while whisper-svc is not available (T97.1,
docs/03 §4.7) and sends the text as `user_text` with `onDevice: true` (T98.1). For the Core such a
turn is a typed one (routing, speech, `source: "text"` in the log), and it never answers a
confirmation: only `audio` does. `onDevice` is what the client says, so it gives no right; its one
effect is that "yanlış anladın" notes the turn as a voice one (`input: "voice"`, cause not known
yet). A Core from before T98.1 ignores it and notes a text turn.

An empty transcript produces `error bad_request` ("no speech recognized"). A transcript that is
nothing but a subtitle credit Whisper writes for silence ("Altyazı M.K."; the list is in
`core/src/phantom-text.ts`) counts as empty, also with `wake`.

## Confirmation flow

A tool whose permission level is `confirm` pauses the turn:
`state awaiting_confirm` + `confirm_request`. It is resolved by whichever comes
first:

- the button: `confirm_response` with the `requestId`;
- voice: the next transcript that is a whole short utterance (max 3 words) made
  only of yes-words — `evet`, `onayla`, `onaylıyorum`, `tamam`, `olur` — or only
  of no-words — `hayır`, `iptal`, `vazgeç`, `vazgeçtim` (fillers `lütfen`, `et`
  allowed). Matching is case- and diacritic-insensitive (`HAYIR` = `hayir`);
  a voice answer applies to the oldest pending request. A yes with `hep` or
  `hatırla` ("evet hep bu", "evet hatırla") is "Evet, hep bu"; a plain "evet"
  approves once. Only the transcript of an `audio` frame counts: `user_text` ("evet" too) is
  refused with `busy` while a card is open;
- timeout: `expiresAt` (default 60 s, `CORE_CONFIRM_TIMEOUT_MS`) → denied;
- `cancel` of the turn → denied, reported as `by: "button"` (a client action).

A closed socket resolves nothing: nobody can approve then, and the card is sent
again to the device's next connection with its original `expiresAt` (*Turn
handover*).

`confirm_resolved` is emitted exactly once; later answers for the same
`requestId` are ignored. A denied tool produces `tool … status: denied` and the
model is told not to retry.

**"Evet, hep bu"** (T4.4b, docs/14 Decision 7). A `confirm_request` may carry
`remember: {spoken, target}`: the user's words for the device (`spoken`, from a
tier-0 `<ad>` slot that found no device) and the device's name (`target`). A
client then offers a third choice, "Evet, hep bu", and answers it with
`confirm_response` `approved: true, remember: true`; without `remember` in the
request the card has Evet / Hayır only (old clients ignore the field). The Core
offers it only when the write gate raised the call for a target the user did
not name, the call has a single `name` target, exactly one unresolved spoken
name is in the last three user utterances, and the call reaches exactly one
device; never in a question turn and never for a `services.yaml` confirm alone.
`remember: true` counts only for the request that carried the offer and only
with `approved: true` (anything else is a plain answer); the name is stored only
if the call then succeeds. Next time tier 0 resolves those words to that device
without a card (HA names and aliases always win).

## Permission gate

Every tool call the model attempts goes through the gate
([`core/src/permissions.ts`](../core/src/permissions.ts)); the level comes from
[`services.yaml`](../services.yaml):

| Level | Behaviour |
|---|---|
| `read` | Runs. |
| `write` | Runs; recorded in the conversation log and the Core log. |
| `confirm` | Waits for the user (see above). |
| `deny` | Tool rules only (T27): the tool is turned off. Every call is refused without asking, whatever the arguments; the model is told the tool is off (gate reason `tool_off`, no dev-note). |
| unknown tool/service | Treated as `confirm`. |
| unclassified tool of a mirrored MCP service (no rule names it) | `confirm`, whatever the service default; noted in dev-notes ("new tool: classify"). |
| built-in tools (Bash, Read, Write, WebFetch, …) | Always denied; they are also removed from the model's tool list. |

Lookup per tool: exact name rule → first matching glob rule (file order,
case-insensitive) → the service's `permission` default. `confirm_inputs` raises
a call to `confirm` when an argument (e.g. `domain`, `device_class`) has a listed
value — used for locks, alarms and garage doors that generic intents like
`HassTurnOn`/`HassTurnOff` can also drive. `CORE_READ_ONLY=1` denies every
non-`read` tool without asking (smoke tests).

Home Assistant's tools (HA 2026.12, T27; user rule 2026-12-10), named one by
one in `services.yaml` so a future tool is never freed by a pattern:

| Level | Tools |
|---|---|
| `read` | `GetLiveContext`, `GetDateTime`, `todo__get_items`, and the reading tools: `automation__get_config` / `list_automations`, `blueprint__get_blueprint` / `list_blueprints`, `config__get_*` (area, config entries, core config, device, entity, floor, flows in progress, label), `config__search_integrations`, `energy__get_preferences`, `hassio__get_apps`, `history__get_history` / `search_statistics`, `homeassistant__render_template` / `search_actions`, `repairs__get_issues`, `scene__get_config` / `list_scenes`, `script__get_config` / `list_scripts`, `search__search`, `system_health__get_system_info`, `trace__get_trace` / `list_traces` |
| `write` | `intent__HassTurnOn` / `HassTurnOff` / `HassCancelAllTimers`, `light__*`, `fan__*`, `todo__HassList*`, the simple media player controls (T38, user decision 2026-12-12: `*__HassMediaPause` / `Unpause` / `Next` / `Previous`, `*__HassSetVolume`, `*__HassMediaPlayerMute` / `Unmute`; one glob per intent, any integration prefix) |
| `confirm` | log reading (`hassio__get_logs`, `system_log__get_entries`), `homeassistant__call_action`, `config__create_*` (area, floor, label), `config__update_*_settings` (area, device, entity, floor, label), scripts (`script__*`), `assist_satellite__*` (e.g. `broadcast`), the other media player intents (T38: `*__HassSetVolumeRelative`, `*__HassMediaSearchAndPlay`), risky device classes (`*Lock*`, `*Alarm*`, …), every tool no rule names |
| `deny` | `config__delete_*`, `config__remove_entity`, `config__update_core_config`, `config__reload_config_entry`, `config__start_flow`, `config__configure_flow`, `energy__update_preferences`, `repairs__start_fix_flow`, `repairs__configure_fix_flow` |

The robot vacuum has a tool of the Core's own (`shadow-vacuum` / `vacuum`, T94, level
`write`, fixed in code): start, stop, return to base, nothing else
([04](04-router.md#vacuum-rules-t94)). `call_action` on a vacuum still asks.

The series list has its own tools too (`shadow-series`: `series_list` `read`,
`series_save` and `series_remove` `write`, fixed in code, T35.2). The two changes ask
unless the user's current sentence says exactly this
([11](11-pc-control.md#d6-searches-youtube-youtube-music-prime-video-hbo-max-anizium), "Series list").

### Core MCP gateway (T7.y)

The model never talks to a service directly. The Core runs one MCP gateway
([`core/src/mcp-gateway.ts`](../core/src/mcp-gateway.ts), provider-neutral):

- Home Assistant's tool list is **mirrored** over the Core's own SSE connection
  (the same one tier 0 uses, [`mcp-direct.ts`](../core/src/mcp-direct.ts)): same
  names, descriptions, JSON schemas and server instructions. The vault and
  memory tools and the built-in `shadow-device` tool (see *Device state*) are served by the same gateway. The model gets neither the HA
  address nor the token.
- Each call: known tool → the gate above (`Session.gate()`) → forward. A denied,
  cancelled or failed call is an ordinary tool result with `isError: true`;
  the turn goes on. Service errors reach the model as a short generic text,
  details only the Core log.
- Results and tool-level errors of a remote service, and the external parts of
  the local tools' answers, are wrapped as data ([18](18-external-text.md)).
- Claude Agent SDK: one in-process MCP server per gateway service
  ([`gateway-sdk.ts`](../core/src/gateway-sdk.ts)), so tool names stay
  `mcp__<service>__<tool>`. The SDK's `canUseTool` only lets gateway tools
  through to the gateway (where the decision is taken) and denies everything
  else; built-in tools are also removed (`tools: []`) and listed in
  `disallowedTools`. A confirmation now waits inside the tool call, so the
  server's call timeout is `CORE_CONFIRM_TIMEOUT_MS` + the service timeout + 10 s.
- The remote list is cached (served at once; refreshed in the background after
  60 s; a real change is pushed to live sessions with `tools/list_changed`).
  Each fresh list is recorded in `<SHADOW_DATA_DIR>/dev-notes/tools.json`: new
  unclassified tools, added/removed tools (a rename shows as both) and exact
  `services.yaml` rules whose tool is no longer listed — one entry each, with a
  counter and last-seen time. A list in which a rule classifies a tool closes
  its open "new tool: classify" entry (`fixed`, T27).

## Device state (T11)

Besides the WebSocket, the phone reports device state over plain HTTP on the
same port. Today this is only the Galaxy Buds **case battery**, which the phone
gets from the Buds Case Widget. The percentage can only be read while the case
lid is open (in practice when the earbuds are taken out), so a reading says
nothing about charging; an old reading stays valid and is reported with its age.

`POST http://<core-host>:<CORE_PORT>/device/state`
([`core/src/server.ts`](../core/src/server.ts),
[`core/src/device-state.ts`](../core/src/device-state.ts))

- **Auth:** `Authorization: Bearer <device token>`, the same `DEVICE_TOKEN_<NAME>`
  tokens as the WebSocket (constant-time comparison, never logged). The device
  name comes from the token, never from the body. A token in the URL/query is
  ignored (and does not authenticate).
- **Body:** `Content-Type: application/json` (parameters such as
  `; charset=utf-8` allowed), at most **4096 bytes**:

  ```json
  {"caseBattery":{"percent":57,"atEpochMs":1793793600000,"source":"buds-case-widget"}}
  ```

  | Field | Rule |
  |---|---|
  | `caseBattery` | required object |
  | `percent` | integer 0–100 |
  | `atEpochMs` | integer (epoch ms, when the phone read it); at most 5 min ahead of the Core clock and at most 365 days in the past |
  | `source` | optional string, at most 64 characters (`null` counts as absent) |

  Unknown top-level and `caseBattery` fields are ignored.
- **Responses**, checked in this order:

  | Status | Body | When |
  |---|---|---|
  | `405` | `{"error":"method_not_allowed"}`, `Allow: POST` | any method other than `POST` on this path |
  | `401` | `{"error":"unauthorized"}` | missing, malformed or unknown token (the body is not read) |
  | `415` | `{"error":"unsupported_media_type"}` | content type is not `application/json` |
  | `413` | `{"error":"payload_too_large"}` | declared or actual body over 4096 bytes (reading stops there) |
  | `400` | `{"error":"bad_request","message":"…"}` | not JSON, or a field breaks the rules above |
  | `204` | none | accepted (stored, or ignored as older — see below) |
  | `500` | `{"error":"internal"}` | the reading could not be stored (also: a device name that cannot be a file name — only `a-z`, `0-9`, `_`, `-`, not a Windows device name such as `nul`; the Core warns about such tokens at startup) |

  Error answers sent before the body was fully read close the connection. A
  body that does not arrive within 10 s, or a client that disconnects mid-body,
  gets no answer (the connection is dropped). With `Expect: 100-continue` the
  method and token are checked before `100 Continue` is sent, so a refused
  client is never asked for its body.
- **Storage:** `<SHADOW_DATA_DIR>/device-state/<device>.json`, one file per
  device, written atomically (temp file + fsync + rename):

  ```json
  {"device":"android","caseBattery":{"percent":57,"atEpochMs":1793793600000,
   "source":"buds-case-widget","receivedAtEpochMs":1793793601234}}
  ```

  A reading replaces the stored one only if its `atEpochMs` is newer or equal;
  an older one (e.g. a delayed retry from the phone) still gets `204` but is not
  written. Requests of one device are serialized. A corrupt file is moved to
  `<file>.corrupt-<ts>` and treated as absent.

### `case_battery` tool

The gateway serves a built-in local service `shadow-device` with one tool,
`mcp__shadow-device__case_battery` (no arguments, level **`read`**,
`readOnlyHint`). It is Core-internal: not declared in `services.yaml`, no health
check, not in the `services` list (a `services.yaml` service named
`shadow-device`, even a disabled one, turns the built-in one off). Over all device files it returns
the reading with the newest `atEpochMs` as Turkish text: percent, reading time
(local `YYYY-MM-DD HH:mm` on the Core machine plus ISO UTC), age ("12 dakika
önce", "3 saat 5 dakika önce", "2 gün 4 saat önce"), the device and `source` (as one quoted line: control
and line-break characters are replaced, so it cannot add lines to the answer), wrapped as external text ([18](18-external-text.md)),
and a note that this is the value from the last time the case was opened and
does not show whether the case is charging. Without any reading it says
"Henüz kılıf bataryası okuması yok".

## Device health (T101)

The phone sends the user's Health Connect data over HTTP on the same port. Design, fields of a record and the
phone's algorithm: [`docs/21-health-data.md`](21-health-data.md) (D2, D3, D5).

`GET` / `POST http://<core-host>:<CORE_PORT>/device/health`
([`core/src/health/route.ts`](../core/src/health/route.ts),
[`core/src/health/store.ts`](../core/src/health/store.ts)). Not on the TLS listener; `404` in role dev.

- **Auth:** as *Device state*; in addition the device must be in `CORE_DEV_DEVICES`.
- **GET** says what to send: `on` = the ids of the types that are on, `since` = older data of the type is not taken.
  Another `epoch` than last time = the phone starts its sync from nothing.

  ```json
  {"version":1,"epoch":"<random>","on":["steps","sleep"],"since":{"sleep":1798500000000}}
  ```
- **POST** brings one type, or the end of a run. `records` (at most 2000), `deleted` (2000), `days` (400) and `window`
  are optional; at most **512 KiB**, 30 s to arrive.

  ```json
  {"type":"steps","window":{"from":1798400000000,"to":1798486400000},
   "records":[],"deleted":["<id>"],"days":{"2026-12-28":{"count":8240}}}
  {"done":true,"backfill":false}
  ```
- **Responses**, checked in this order:

  | Status | Body | When |
  |---|---|---|
  | `405` | `{"error":"method_not_allowed"}`, `Allow: GET, POST` | another method |
  | `401` | `{"error":"unauthorized"}` | missing, malformed or unknown token |
  | `403` | `{"error":"not_allowed"}` | the device is not in `CORE_DEV_DEVICES` (unset = nobody) |
  | `429` | `{"error":"rate_limited"}`, `Retry-After` (seconds) | more than 120 requests in a minute, or a second POST of the device while one is running |
  | `415`, `413` | as *Device state* | |
  | `400` | `{"error":"bad_request","message":"…"}` | the request itself is malformed; a bad record never causes it |
  | `409` | `{"error":"type_off"}` | the type is off or unknown |
  | `503` | `{"error":"unavailable"}` | the Core could not read its health files at startup |
  | `500` | `{"error":"internal"}` | not (completely) stored; the same request can be sent again |
  | `200` | GET: above. POST: `{"stored":n,"removed":n,"refused":n,"invalid":n}` | on disk. `refused`: measured while the type was off or before a delete; `invalid`: malformed, left out |

- A repeated request changes nothing. The log has the device, the type id and the counts, never a value.
- Storage: `<SHADOW_DATA_DIR>/health/`, small files per type and month (docs/21 D3).

## Model and services

- The Agent SDK uses the machine's Claude Code login; `ANTHROPIC_API_KEY` is an
  optional fallback. The user's `~/.claude` settings, CLAUDE.md files, MCP
  servers and plugins are **not** loaded (`settingSources: []`, `strictMcpConfig`).
- Models and routing: each turn is handled by one tier — 0 (no model: a
  [`router.yaml`](../router.yaml) pattern calls a Home Assistant tool directly),
  1 (`CORE_MODEL_TIER1`, default `haiku`), 2 (`CORE_MODEL_TIER2`, else `CORE_MODEL`,
  default `sonnet`) or 3 (`CORE_MODEL_TIER3`, default `opus`, only for explicit
  planning / deep-analysis requests). `CORE_ROUTER=off` restores the single-model
  behaviour. See [`docs/04-router.md`](04-router.md).
- Routing does not change the WebSocket protocol: a tier-0 turn produces the same
  frames as a model turn (`state`, `tool`, `confirm_request` / `confirm_resolved`,
  `assistant_delta`, `assistant_done`) and its tool calls pass the same permission
  gate. A tier-1 answer arrives as a single `assistant_delta` (it is buffered so
  that an escalation to tier 2 stays invisible to the client).
- Home Assistant is reached by the Core (never by the model process) through its
  MCP Server integration over **SSE** (`${HA_URL}/mcp_server/sse`,
  `Authorization: Bearer <HA_CORE_TOKEN>`); see "Core MCP gateway" above.
  HA's `/api/mcp` streamable-HTTP endpoint is not used (broken on the current HA version).
- The `shadow-vault` tools (`list_notes`, `read_note`) read `.md` notes from
  `SHADOW_VAULT_DIR`, limited to the `allow` globs in `services.yaml`. `Private`
  path segments, dot-folders, paths outside the vault (including via symlinks)
  are always refused; each read returns at most `max_bytes`.
- `vault_refresh` (T18.3, `shadow-vault`, level `read`) exists only on the
  Core that syncs the vault clone (the Pi, `CORE_VAULT_SYNC=on`): no
  arguments; commits the assistant's pending notes and pulls the vault now
  ("hafızanı güncelle"), never pushes. A Turkish text answers whether the vault
  changed and how many conflicts kept the user's version; a pull longer than
  45 s is answered "sürüyor" and finishes in the background. The WebSocket
  protocol does not change.

## Conversation records

Each session writes JSONL to
`<SHADOW_DATA_DIR>/conversations/YYYY-MM-DD/<sessionId>.jsonl`
(default data dir: `<SHADOW_VAULT_DIR>/.shadow-assistant`). Entry kinds:
`session_start`, `user`, `route`, `assistant`, `tool_call`, `tool_result`,
`permission`, `usage`, `error`, `conversation_new` (the user started a new
conversation; no `id`), `session_end`. `route` records the tier, model
and router rule of a turn (plus a tier-0 fallback reason or an escalation);
`usage` carries `tier`, cache read/write tokens and an `outcome` besides the
token counts. Readers must ignore unknown kinds and fields.

Every model call (and every tier-0 turn, with `model: "none"`) is also appended
to `<SHADOW_DATA_DIR>/usage/YYYY-MM-DD.jsonl` (format:
[`docs/04-router.md`](04-router.md#usage-records)); that folder gets its own
self-ignoring `.gitignore` as well. When the Core creates the data dir it writes a
`.gitignore` containing `*` into it, so the folder ignores itself inside a
git-tracked vault without editing the vault's own `.gitignore`.
