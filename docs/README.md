# Docs

Project documentation and plans.

- [`02-core-protocol.md`](02-core-protocol.md): Core WebSocket protocol, including protocol versioning.
- [`03-platform-adapter.md`](03-platform-adapter.md): platform adapter between the UI and the browser / Android shell.
- [`04-router.md`](04-router.md): router: execution tiers, escalation and usage records.
- [`05-deploy.md`](05-deploy.md): running Shadow Assistant at home.
- [`06-memory.md`](06-memory.md): assistant memory.
- [`07-speed.md`](07-speed.md): turn latency: persistent agent session, streamed speech, continuity.
- [`08-learning-fast-path.md`](08-learning-fast-path.md): learning fast path, Development tab, notification store (T7.w design).
- [`09-notification-producers.md`](09-notification-producers.md): notification producers for backup, services and HA alerts (T7.w.11 design).
- [`10-android-updates.md`](10-android-updates.md): signed GitHub Releases and in-app update for the Android app (T14).
- [`11-pc-control.md`](11-pc-control.md): PC control (`pc-svc`) and the switched permission list (T17 design; T17.2 permission list implemented).
- [`12-wake-and-headless-core.md`](12-wake-and-headless-core.md): waking the PC from the phone, and a Core that runs before sign-in (T21 design).
- [`13-pi-core-and-agents.md`](13-pi-core-and-agents.md): Core on the Pi, the PC system agent (`/agent` channel), the tray pipe, HTTPS on the LAN for the UI, voice proxy, release/update (Pi and PC), file layout and service hardening (v0.2 T10 design, awaiting review).
- [`14-intent-gate-and-confirmed-names.md`](14-intent-gate-and-confirmed-names.md): write gate (question lock, target provenance), confirmed device names and the repeated-error stop (T4 design and implementation).
- [`15-ui-design.md`](15-ui-design.md): UI design inventory: theme literals, component inconsistencies, Android shell colours, 360 px overflow candidates and the T64.4 order (T64.2).
- [`16-current-info.md`](16-current-info.md): current information: weather from the Home Assistant weather entity (no key) and web search (T43.1 design; T43.2 built, live check open; T43.3 built, on by default, live check open).
- [`17-voice-measurements.md`](17-voice-measurements.md): voice measurement sets and steps: speech services before sign-in (20 Turkish samples, M1 headings) and the Android recognizer (30 commands with placeholders, M2 headings) (T7.1 and T8.1; T7.5 decided 2026-12-26: the speech services run in the PC service, docs/13 5.4; T8 measurements not started).
- [`18-external-text.md`](18-external-text.md): the wrapper for text from outside that goes to the model, and the inventory of those paths (T71).
- [`19-scheduled-jobs.md`](19-scheduled-jobs.md): scheduled read-only jobs (morning summary, evening check), one card per topic and the spoken sentence of a card (T72, T76; built, live check open).
- [`20-wake-word.md`](20-wake-word.md): "Hey Shadow": who listens when, the command behind it, recordings and personal training (T42; built, live check open).
- [`21-health-data.md`](21-health-data.md): health data from the phone (Health Connect): types, sync, storage, settings section, vault line and model tool (T101 design).
- [`22-core-proof.md`](22-core-proof.md): the Core proves that it knows the device token before the phone uses a plain address (T104; built, live check open).

Archive (completed plans, kept for history):

- [`archive/01-v1-plan.md`](archive/01-v1-plan.md): v1 plan and task list.
