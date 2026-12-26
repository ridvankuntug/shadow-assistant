# 08 - Learning fast path, Development tab and notifications

Status: design (T7.w in the vault plan). T7.w.1 (number normalization) is being
implemented separately and is only used here as an input. Builds on
[`04-router.md`](04-router.md) (tiers, tier 0), [`02-core-protocol.md`](02-core-protocol.md)
(frames, permission gate, Core MCP gateway) and [`07-speed.md`](07-speed.md)
(persistent sessions, atomic files).

Examples use generic names ("salon lambası", "mutfak prizi"). Nothing here, and
nothing the implementation commits, may hold real room, device or person names,
addresses or tokens.

## Problem

Tier 0 ([`direct.ts`](../core/src/direct.ts), rules in [`router.yaml`](../router.yaml))
turns a light on or off in about 0.2 s without a model. Anything the hand-written
patterns do not cover goes to tier 1 (Haiku, 1.7 to 2.5 s, about $0.0003 per turn),
even when the model then makes one simple, predictable call. Observed on a phone
(8 turns): brightness requests went to Haiku three times; one was a mis-heard
"yüzlü", which Haiku still resolved.

Writing patterns by hand for every phrasing does not scale. The Core can learn
them from turns the model has already solved, but only under the user's control,
and only for low-risk devices.

Next to that, the Core has no place to tell the user "something needs a look"
(a suggested rule, a missing tool, a failing tool) and no general notification
store for later producers (backup errors, a service going down, HA events, the
case battery reminder of T11-B).

## Scope

| In | Out |
|---|---|
| Learning tier-0 rules from single-action model turns (T7.w.2) | Multi-call turns, relative changes ("biraz kıs"), area-wide calls, scenes, timers |
| Lights, brightness, plugs, media on/off (T7.w.2) | Locks, alarms, doors, covers, valves, garage, climate: never |
| Dev-notes for turns: rule suggestion, missing capability, wandering, tool error (T7.w.3) | Changing the existing `tools.json` note kinds |
| Development tab in the UI, counts in the tray (T7.w.4) | Push or sound for development items; a native tray window |
| Generic notification store, UI inbox, tray count, phone notification while connected (T7.w.5) | Delivery to a phone whose app is not connected ([decision 1](#kullanıcı-kararı-gerekli-decisions-for-the-user)); the T11-B reminder itself |
| Closing the remaining test gaps for built-in tools (T7.w.6) | – |
| Decision on contextual commands (T7.w.7): deferred | Implementing "last device" context |

## Current state (what the design relies on)

- **Routing.** `TieredRouter.route()` ([`router.ts`](../core/src/router.ts)) runs
  `prepareText()` and `matchRules()` ([`router-config.ts`](../core/src/router-config.ts)):
  rules in file order, first match wins; tier-0 hits return a `DirectPlan`. No hit →
  tier 1 with `rule: "default"` (or tier 2 `long_input`). `CORE_ROUTER=off` uses
  `PassthroughRouter` (no tier 0).
- **Tier-0 executor.** `runDirectPlan()` reads `homeassistant__GetLiveContext`,
  resolves `<ad>` with `resolveWithAliases()` / `resolveDevice()`
  ([`live-context.ts`](../core/src/live-context.ts)) restricted to the rule's
  `domains`, then calls `intent__HassTurnOn/Off` or `light__HassLightSet` with
  `name`, `area?`, `domain: [entity.domain]`, `brightness?`. Unresolved names and
  `isError` results fall back to the model (`on_tool_error: fallback`); an
  unreachable service, a denial or a declined confirmation replies and never
  falls back.
- **One gate.** Every tier-0 call goes through `Session.runDirect()` →
  `GatedCall` → `Session.authorize()`, the same gate the model's calls use
  (`services.yaml` levels, `confirm_inputs` on `domain` / `device_class`,
  `CORE_READ_ONLY`, confirmation flow). A rule's `permission` can only raise the
  level. A successful tier-0 turn is told to the model with `addDirectNote()`.
- **Model turn records.** `Session.authorize()` sees every tool call with its
  input; `toolFinished()` sees each result's `isError`; `recordModelUsage()` gets
  the tool names at `settled`. Nothing keeps the input of a model call past the
  gate today, and `UsageRecord` has no arguments.
- **Dev-notes.** [`dev-notes.ts`](../core/src/dev-notes.ts): one file
  `<SHADOW_DATA_DIR>/dev-notes/tools.json` (version 1), written by the MCP
  gateway on each fresh tool list; kinds `new_tool`, `tool_added`, `tool_removed`,
  `rule_unmatched`; names and levels only; a repeat bumps `count` at most once per
  hour (`DEFAULT_TOUCH_MS`). Not read by any UI.
- **Atomic files.** [`atomic-file.ts`](../core/src/atomic-file.ts):
  `writeFileAtomic()`, `readJsonOrQuarantine()`; read-modify-write serialized on
  one promise chain per store (`DevNotes`, `DeviceStateStore`).
- **Clients.** The UI talks to the Core over the WebSocket only (token in `hello`);
  memory uses request/answer frames (`memory_list` → `memory`) behind a
  `welcome.features` flag; service health is broadcast to every authenticated
  socket (`services`). The only HTTP routes are `GET /health` (no auth) and
  `POST /device/state` (bearer device token). `authenticate()` maps a token to a
  device name; there is no notion of an admin device, and `hello.client` is only
  what the client says about itself.
- **Tray** ([`deploy/windows/tray/src/ShadowTray`](../deploy/windows/tray/src/ShadowTray)):
  a context menu, no window. It polls `GET /health` over loopback every 5 s
  (`CoreHealth.cs`, `HealthPoller.cs`), serves the built UI on
  `http://localhost:<port>/` (`UiServer.cs`), opens it in the browser and shows
  balloons (`TrayApp.cs`), and reads only non-secret keys from `.env`
  (`DotEnv.cs`). It has no device token.
- **Android.** The WebView UI holds the WebSocket while the app runs;
  `MainActivity.onPause()` pauses the WebView, so the socket is not reliable in
  the background and gone after `onDestroy()`.
  [`Notifier.kt`](../android/app/src/main/java/app/shadowassistant/android/Notifier.kt)
  has one high-importance channel and one fixed notification id, used by the UI
  (`adapter.notify`) for confirmation requests while the app is in the
  background. There is no FCM (since T60 there is: docs/02 *Push notifications*) and no background connection; the only background
  piece is the T11 broadcast receiver + WorkManager job.
- **Built-in tools.** `tools: []`, `disallowedTools: DENIED_BUILTIN_TOOLS`,
  `settingSources: []`, `strictMcpConfig`, `canUseTool: gatewayToolGuard(...)`
  in `buildOptions()` / `buildPersistentOptions()` ([`agent.ts`](../core/src/agent.ts))
  and `buildOneShotOptions()` ([`one-shot.ts`](../core/src/one-shot.ts), moved out of
  `index.ts` by T7.w.6a); the session
  gate denies any non-`mcp__` name (`identifyTool().builtin` → `deny`).

## T7.w.1 Number normalization (input only)

Implemented in parallel; not designed here. This document needs one property:

> The text the learner turns into a pattern is **exactly** the text the router
> matched on (after number normalization, `prepareText()` and filler removal).

If the learner normalized differently, a learned pattern would never match the
utterance it came from. The implementation must use the router's own prepared
text (passed along with the route decision, or produced by the same single
function). Numbers in that text are plain digits ("yüzlü", "yüzde yüz", "%100"
→ `100`; "yüzde elli" → `50`), so the learner only looks for digit tokens.

The normalizer should expose a version number (a constant bumped when its output
changes). Learned rules record it (see [Data file](#data-file)).

T7.w.10: a stray apostrophe in "yüz'de" (speech to text) is ignored, so "yüz'de
elli" → "yüzde elli" → `50`; other apostrophe suffixes are still dropped
("elli'ye" → "elli"). This changed the output, so `TEXT_NORMALIZER_VERSION` is 2.

## T7.w.2 Pattern learning

### Decision

A learned rule is **an ordinary tier-0 rule that was written by the Core instead
of by hand**: one pattern in the existing pattern language (literal words, `<ad>`,
`<sayi>`), one tool the tier-0 executor already runs, a domain list. It is
compiled with `compilePattern()`, matched like a static rule, and executed by
`runDirectPlan()` through `Session.runDirect()`. The permission gate, the
confirmation flow, the live-context name resolution, the alias retry, the
fallback rules and the `addDirectNote()` record are therefore the existing code
paths, not new ones.

Learned rules:

1. are tried **only when no router.yaml rule matched** (after the whole static
   rule list, before the `long_input` / `default` fallthrough);
2. are learned **only from turns the router sent to the model by default**
   (no rule matched);
3. become `candidate` after `min_observations` (default 3) observations of the
   same pattern with the same outcome, and `active` **only** after the user
   presses "Kuralı ekle" in the Development tab;
4. are limited to a code-level allow list of tools, entity domains and target
   checks that router.yaml can narrow but never widen.

(The plan writes the slots as `{N}` and `{ad}`; in the pattern language they are
`<sayi>` and `<ad>`, because `{…}` already means "alternatives". The UI shows
them as "‹sayı›" and "‹cihaz›".)

### Alternatives considered

- **Generalize to word groups** (learn "yap" and offer `{@set-to}`). More hits,
  but a wrong generalization is silent and hard to review. Rejected: each literal
  phrasing is learned on its own; three repetitions are cheap.
- **Generic "replay the model's call" executor** (store the tool and an argument
  template, call any tool). Covers media pause/volume at once, but skips the name
  resolution and domain filter of `runDirectPlan()` and needs its own argument
  validation per tool. Rejected for v1; media beyond on/off is a later task with
  typed, per-tool executor steps ([Deferred](#out-of-scope-and-deferred)).
- **Write learned rules into router.yaml.** router.yaml is committed and must not
  contain anything from the user's home. Rejected: learned rules live in the data
  dir.
- **Ask the model to propose rules.** Costs tokens and is not reproducible.
  Rejected: extraction is deterministic code.
- **Activate automatically after N observations.** Rejected by the plan: user
  approval is required. Three observations are evidence that the phrasing is
  stable, not that it is safe; safety comes from the allow list and the gate.

### Router order

```
prepared text
  → router.yaml rules (tier 0, 1, 2, 3; unchanged, first match wins)
  → learned rules with status `active` (stable order: oldest activation first)
  → long_input / default (unchanged)
```

Because learned rules come after every static rule, an utterance that tier 0
handles today (light on/off in 0.2 s) can never be taken over by a learned rule,
a learned rule never hides a tier-2/3 rule, and a static tier-0 rule that falls
back goes to the model as today (no second, learned attempt). Static turn-on
rules (`intent__HassTurnOn`) only call a `light` or a `switch` with
`device_class: outlet` (T7.w.10, `staticTurnOnTarget`); any other resolved target
is a `target_refused` fallback to the model, whatever `direct.on_tool_error`
says. The router gets the
active rules as an in-memory snapshot (swapped when the store changes), so
activation needs no restart and routing stays pure and synchronous.

`RouteDecision` gets an explicit `source: "static" | "learned" | "default" |
"long_input"` so the session does not infer behaviour from rule id strings. A
learned hit returns the same shape as a static tier-0 hit, with `source:
"learned"`, `rule: "learned:<id>"`, `fallbackOnError: true` (always, independent
of `direct.on_tool_error`) and the same `TIER0_MAX_CHARS` limit. Learned rules
are off when `CORE_ROUTER=off`, `direct.enabled: false` or `learning.enabled:
false`.

### Which turns are observed

The session collects, per user turn, the calls the gate saw (`authorize()` has the
tool name and input; `toolFinished()` the `isError`) across all attempts of the
turn (an escalated turn has two). The arguments stay in memory for the turn only.
After the turn has **settled** (all `AttemptHandle.settled` promises, not
`assistant_done`; docs/07 §Turn boundaries), the learner gets one observation when
**all** of these hold:

| Condition | Why |
|---|---|
| `source: "default"` | no static rule matched; a static tier-0 fallback is a name problem, not a missing pattern |
| outcome `done`; not cancelled, no timeout, no usage limit | only successful turns teach |
| exactly one action call in the whole turn; besides it at most `homeassistant__GetLiveContext` reads | "one simple call"; the reads are what the executor itself does |
| every call allowed by the gate; the action at level `write` (not `confirm`, not denied) | a call that needed a confirmation is never learned |
| action result present and not `isError` | the model's call worked |
| action tool and target pass the [safety checks](#safety-allow-list-default-deny) | default deny |
| not started by "Hey Shadow" (T95.8) | a false wake must not teach a rule |
| `CORE_READ_ONLY` off; prepared text not empty and ≤ `TIER0_MAX_CHARS` | same limits as matching |

The observation is processed off the turn path (`Session.track()`), so it never
adds latency.

### Extraction algorithm

Input: the prepared text (folded words + display form), the action call
(`tool`, `args`), a fresh live context. The learner reads
`homeassistant__GetLiveContext` itself through the direct MCP client after
checking that the policy level of that tool is `read` (no prompt is possible; it
is the same read tier 0 does).

1. **Explain every argument or give up.** Allowed argument keys: `name`,
   `domain`, and the tool's numeric key (`brightness` for `light__HassLightSet`).
   `area` is allowed only next to `name` (the executor adds it when the name was
   matched through an area). Any other key (`floor`, `color`, `device_class`, …),
   or a call with `area` but no `name` (an area-wide call) → no observation
   (`unexplained_arg` / `area_target`).
2. **Name slot first.** For every contiguous span of 1..`direct.max_name_words`
   words (skipping spans in `stop_names` or holding a `name_stop_words` word),
   **dry-run** the plan the candidate pattern would produce:
   `resolveWithAliases()` with the learnable domains and keywords, then the same
   argument building as `runDirectPlan()`, without calling anything. A span is
   good when the produced `(name, area, domain)` equals the model's arguments
   (folded strings, `domain` as a set) and resolves to exactly one entity.
   **Cross-check (T7.w.9):** that entity must be the one entity the model's call
   targeted — the live-context entity of the call's domain with a name or alias
   equal to its `name` (and an area equal to its `area`, if given). A call that
   names no entity or several (two lights called "Masa Lamba", no area) is no
   observation (`model_target_unresolved`). Of the spans that also pass steps
   3-5, the widest becomes `<ad>` when it contains all the others (nested spans
   of one target differ only in whether a device word is inside the slot:
   "tavan" + "lambasını" vs "tavan lambasını"); none (the target is not in the
   utterance, e.g. "yüzde elli yap") or spans side by side → no observation
   (`name_not_in_text` / `name_ambiguous`). If the call has no `name`, the
   pattern has no `<ad>`. Names are found before numbers so the digit in a name
   like "Lamba 2" is never taken for a brightness.
3. **Number slot.** Among the words outside the name span: if the tool has a
   numeric key, its value must appear as exactly one digit token, in range
   (0..100 for brightness); that token becomes `<sayi>`. A numeric argument not
   in the text ("biraz kıs" → 30) → `number_not_in_text`. A digit token no
   argument explains ("iki dakika sonra") → `stray_number`.
4. **Literal words.** Every other word stays a literal word. Each must match
   `^[a-z0-9çğıöşü]+$` after folding (always true after `prepareText()`; the check
   guarantees no pattern metacharacter `{ } | * < > @` is ever stored). Patterns
   are stored as a token array and only joined for `compilePattern()`. A literal
   word that is a name or area word of the home (live context names, aliases,
   areas and every `direct.area_aliases` name) in any suffixed form — a stem
   match, or the word starting with a name word of 3+ letters with k/ğ, t/d, p/b
   folded ("odamızdaki", "mutfağımızdaki") — refuses the pattern
   (`name_word_in_pattern`). **Name words first (T7.w.9):** a literal that
   looks like a device word plus a suffix has no exemption of its own, since
   "prizma" or "lambada" can be a home name; the only exemption is on the name
   side — a name word that *is* a `learning.keywords` word ("lamba" in "Salon
   Lamba", "lambası" in "Tavan Lambası") names nothing and is not a name word.
   So "lambasını" stays a learnable literal for "Salon Lamba", "tavan lambasını
   açıver" for "Tavan Lambası" learns `[<ad>, açıver]`, and "lambaderin" /
   "prizma" / "lambada" next to such home names are refused. Refusing too much is
   the safe side.
5. **Round trip.** Compile the pattern and match it against the same prepared
   text with the learned-rule matcher; it must match and capture the same span
   and number. Otherwise drop (`round_trip`).

The dry-run in step 2 is the core idea: a pattern is only counted when the
existing executor, replayed on this utterance, **would have made exactly the call
the model made**. That is also the definition of a correct rule.

Example: "salon lambasını yüzde 40 yap" (number normalized), model call
`light__HassLightSet {name: "Salon Lambası", domain: ["light"], brightness: 40}`
→ tokens `[<ad>, yüzde, <sayi>, yap]`, tool `light__HassLightSet`, domains
`[light]`. The room and lamp names are not stored; "mutfak lambasını yüzde 70 yap"
is a second observation of the same pattern.

### "Same outcome"

An observation is the pair **(pattern, outcome signature)**:

```
signature = service + tool + target domain
            + argument binding (name ← <ad> or absent; numeric key ← <sayi> or absent)
```

The concrete entity and number are not part of the signature (that is what the
slots generalize); the answer text is not either. Per pattern the store keeps one
signature and a counter:

- same pattern, same signature → `observations + 1`;
- same pattern, different signature (once `light`, once `switch`; once TurnOn,
  once TurnOff) → the counter restarts at 1 with the new signature and
  `conflicts + 1`; at `conflicts ≥ 2` the pattern is `blocked` and never
  suggested (the phrasing is not predictable);
- `observations ≥ min_observations` (default 3) → status `candidate` (shows in the
  Development tab).

### Lifecycle

```
observing ──(N same outcomes)──▶ candidate ──"Kuralı ekle"──▶ active ──"Kaldır"──▶ rejected
    │                               │                          │  ▲
    └─(2 conflicts)─▶ blocked       └─"Yok say"─▶ rejected     │  │ "Yeniden aç" (re-validated,
                                                               │  │  failure count reset)
                                                               ▼  │ K fallbacks in a row,
                                                           suspended   or no longer allowed
                                                               └─"Yok say"─▶ rejected
```

- `rejected` and `blocked` entries keep pattern + signature (and a removed rule
  its `removedBy`), so the same phrasing is not suggested again.
- "Kaldır" and "Yeniden aç" are decision 4 (T7.w.8): both limited to
  `CORE_DEV_DEVICES`, both written to disk before the active-rule snapshot
  changes.
- **Suspension.** An `active` rule whose run ends in `fallback` (name not found,
  ambiguous, `isError`, live context error) `max_failures` times in a row (default
  3) becomes `suspended` with the last reason. A success resets the counter.
  Denials (declined confirmation, read-only, timeout of a confirmation), cancels
  and an unreachable service are neutral. Suspension writes a `rule_suspended`
  dev-note (badge, no push).
- **At run time `<ad>` must resolve to exactly one entity** (the executor's
  resolution, with the rule's stored domains and keywords): none
  (`name_not_found`) or several (`name_ambiguous`) is a fallback that counts
  toward suspension like any other own failure; a success in between resets it.
- **The fallback itself is silent**: the turn goes to tier 1 exactly like a static
  tier-0 fallback; the user hears the model's answer. Such a recovery turn is
  never an observation (`source` is not `default`).
- **No retry after an uncertain write.** The executor already answers an
  unreachable service (thrown call, timeout) with a reply and does not fall back,
  because the write may have happened; learned rules keep that.
- **Activation** is applied (snapshot swapped, `dev` answer sent) only after the
  new `rules.json` is on disk.

### Outcome tracking (T75)

Suspension only sees runs that could not be carried out. Whether a rule that ran
also did what the user meant is counted per rule, without a model call
([`learn/outcome.ts`](../core/src/learn/outcome.ts), pure).

**A use** is a run of an `active` rule with a definite end: the call succeeded, or
the rule's own fallback. Declined, cancelled, read-only and unreachable-service
runs are not uses (they stay neutral, as for suspension). Nor is a turn started by
"Hey Shadow": it may be a false wake. Its fallback still counts toward suspension.

**The result of a use**, first match wins. "Window" = 60 s after the answer, compared
with the arrival of the next utterance (for voice: of the audio, not the end of its
transcription); "next turn" = the next utterance in the same session. An utterance
belongs to the use that was the last one when it was spoken: a command typed during
its transcription is not the next turn of that use (unless the utterance is lost), and
a use made by that command gets no result from it. A result that arrives after the
rule was re-opened, for a use from before that, is not counted.

| Result | When |
|---|---|
| `failed` (olmadı) | the rule's own fallback (name not found or ambiguous, target refused, tool error); or the correction phrase ("yanlış anladın", T28.3) marked this turn. The phrase counts as long as the turn is the last completed one, also after the window |
| `mixed` (karışık) | the call succeeded, but inside the window the next turn has the same words, acts on the same device (tier 0 or model), or starts with an objection ("hayır", "yanlış", "öyle değil", "onu / o / bunu değil"). Indirect: the user may simply have changed their mind |
| `worked` (işe yaradı) | the call succeeded and the window passed with the client connected and none of the above; or the next turn inside the window was another command carried out without a model on another device |
| `unknown` (bilinmiyor) | everything else: the session closed or lost its connection inside the window; the next utterance inside it was not recognized, was cancelled or failed (also a tier-0 command that ended in an error text); a model turn that did not touch the device (it may be a remark: "neden açılmadı?"); a home call without a device name; the next turn inside the window was started by "Hey Shadow" (maybe a false wake, so its words are no reaction; the correction phrase still counts); an own fallback because the live context could not be read |

`worked` means "no objection seen", not proof. A use is judged when the next turn
ends or the session closes, so the last use may be missing from the list for a
while, and a Core crash loses it. A socket that ends without a close frame counts as
lost at its last frame or pong, since a dead one is noticed up to 2 minutes later
(docs/02 §Connection liveness). Limits: a repeat on another client or after the
session closed is not seen; a Core restart before a dead socket was noticed can count
that use as `worked`; two intended uses of one device in a row (40 %, then
60 %) count as `mixed`.

**Storage.** Optional `results: { worked, mixed, failed, unknown }` on the rule's
entry in `rules.json` (version stays 1). Four counters: no command text, device
name or time is stored; the words and the device of the last use are in the
session's memory only until it is judged. An older file loads unchanged and
counting starts at zero; malformed counts are dropped, never a reason to
quarantine the rules; an older Core ignores the field and drops it at its next
write. "Kaldır" and "Yok say" delete the counts with the rule; "Yeniden aç" starts
them again.

**Hit rate and suggestion.** Rate = `worked` / (`worked` + `mixed` + `failed`), in
percent; `unknown` is shown but not counted. Under 5 known results the tab says
there is too little data and shows no rate. An active rule under 60 % gets a
suggestion to review it. The suggestion changes nothing: the rule keeps running
until the user presses the existing "Kaldır" (`CORE_DEV_DEVICES`), and it does not
raise the badge, since it cannot be dismissed.

**T37.** The record, the rate and the UI lines hold nothing specific to Home
Assistant, so PC rules can use them with their own target comparison.

**Kullanıcı kararı (reversible defaults, 2026-12-23):** (a) silence for the whole
window counts as `worked`; (b) `mixed` lowers the rate like `failed`; (c) window
60 s, at least 5 results, limit 60 % (constants in `outcome.ts`); (d) the
suggestion does not count in the badge.

### Safety: allow list, default deny

Four independent layers; every one must allow. They are checked at learn time,
at activation, at every Core start (load) and at every run.

1. **Tool ceiling (code constant).** `LEARNABLE_TOOLS = intent__HassTurnOn,
   intent__HassTurnOff, light__HassLightSet` on service `home-assistant` (exact
   names; the tools `runDirectPlan()` can execute). Any other tool is not
   learnable, whatever router.yaml says.
2. **Domain ceiling (code constant).** `LEARNABLE_DOMAINS = light, switch,
   media_player` (light, brightness, plug, media on/off); `light__HassLightSet`
   only with `light`. A separate `NEVER_LEARNABLE_DOMAINS` constant is checked
   first, so a future edit of the ceiling cannot let these in: `lock,
   alarm_control_panel, cover, valve, garage_door, siren, climate, water_heater,
   camera, vacuum, lawn_mower, button, scene, script, automation`. `fan` is in the
   static tier-0 rules but not in the plan's low-risk list, so it is not learnable.
3. **Target check (domain alone is not enough: a `switch` can drive a door
   relay).**
   - `switch` targets are learnable only with positive evidence that they are a
     plug: `device_class: outlet` in the live context attributes. A switch
     without a device class is refused ([decision 7](#kullanıcı-kararı-gerekli-decisions-for-the-user)).
   - Any target whose `device_class` is in services.yaml `confirm_inputs.device_class`
     is refused.
   - Any target whose name, aliases or areas hold a word of
     `learning.deny_name_words` (generic Turkish vocabulary in router.yaml, e.g.
     `kapı, kilit, garaj, alarm, kepenk, panjur, vana`) is refused. A word
     counts when it starts with the deny word or its softened stem ("kilit",
     "kilitli", "kilidi", "kapısı"), never as a substring (T7.w.10: "Wall Clock"
     is not "lock"; a compound such as "Bahçekapısı" is not caught by its name).
     A multi-word entry matches as consecutive words of one name (T7.w.12). The
     same check runs on the fixed rules: turn-on / turn-off (T7.w.12) and the
     brightness rule `light-level` (T7.w.13); a match there falls back to the
     model.
     The wording-independent guard is the domain: `lock`,
     `alarm_control_panel`, `cover` and `valve` are in `NEVER_LEARNABLE_DOMAINS`
     and are never learned or run (pinned by tests).
   - At run time the resolved entity is checked again (the executor gets the
     check as a resolution filter); a refused target falls back to the model.
4. **The gate itself.** At learn time the action must have been at level `write`.
   At run time the learned plan goes through `Session.authorize()` unchanged:
   services.yaml levels, `confirm_inputs` (the plan always passes
   `domain: [entity.domain]`), `CORE_READ_ONLY`, confirmation. If services.yaml
   later raises the tool to `confirm`, the learned rule asks like any tier-0 rule;
   approval of a rule never lowers a level (learned rules have no `permission`
   key).

router.yaml gets an optional `learning` block that can only narrow layers 1-3:

```yaml
learning:
  enabled: true            # off: nothing is observed and active rules are not used
  min_observations: 3
  max_failures: 3
  tools: [intent__HassTurnOn, intent__HassTurnOff, light__HassLightSet]   # ⊆ code ceiling
  domains: [light, switch, media_player]                                    # ⊆ code ceiling
  deny_name_words: [kapı, kilit, garaj, alarm, kepenk, panjur, vana]
  keywords:                # device words for <ad> resolution, per domain; single words, ≤ 64 chars
    light: [ışık, ışığı, ışıklar, ışıkları, lamba, lambası, lambalar, lambaları, aydınlatma]
  replies:
    intent__HassTurnOn: "Tamam, {ad} açıldı."
    intent__HassTurnOff: "Tamam, {ad} kapatıldı."
    light__HassLightSet: "Tamam, {ad} yüzde {seviye} yapıldı."
```

A value outside the ceiling is a startup error (zod), like other router.yaml
mistakes. The resolution options a rule was learned with (`domains`, `keywords`)
are stored in the rule, so a later router.yaml change cannot silently widen what
an active rule touches; a rule whose stored tool or domain is no longer allowed is
set to `suspended` (reason `not_allowed`) at load.

### Data file

`<SHADOW_DATA_DIR>/fast-path/rules.json`, written with `writeFileAtomic()`, read
with `readJsonOrQuarantine()` (a corrupt file or a `version` other than 1 is moved
aside; the Core starts with no learned rules and logs one warning; static tier 0
is unaffected). Read-modify-write serialized on one promise chain.

```json
{
  "version": 1,
  "rules": [
    {
      "id": "lr-3f9a1c2e",
      "status": "candidate",
      "tokens": ["<ad>", "yüzde", "<sayi>", "yap"],
      "normalizer": 1,
      "service": "home-assistant",
      "tool": "light__HassLightSet",
      "domains": ["light"],
      "keywords": ["ışık", "lamba"],
      "binding": { "name": "ad", "brightness": "sayi" },
      "observations": 3,
      "conflicts": 0,
      "firstSeen": "2026-11-07T18:00:00.000Z",
      "lastSeen": "2026-11-08T07:30:00.000Z",
      "activatedAt": null,
      "activatedBy": null,
      "uses": 0,
      "consecutiveFailures": 0,
      "lastFailure": null
    }
  ]
}
```

- `id` = hash of tokens + signature (stable, so a repeated observation finds its
  entry).
- `normalizer` = the T7.w.1 normalizer version at learn time. On a mismatch,
  `observing` counts restart (they were counted under another normalization);
  `active` rules stay, since their round trip is re-checked by the next
  observation of the same phrasing.
- `results` (T75, optional): see [Outcome tracking](#outcome-tracking-t75).
- `activatedBy` is the device name from the token (never the token); a
  re-opened rule gets the re-opening device. `removedBy` (T7.w.8) is the device
  that removed an active rule; the field is absent on every other entry, so files
  written before T7.w.8 load unchanged.
- Caps: at most 200 `observing` entries (least recently seen dropped first) and
  200 `rejected` / `blocked`; `candidate`, `active` and `suspended` are never
  dropped.
- The file holds the literal words of the user's phrasings, never room or device
  names (they are slots), arguments, results or tokens. It stays in the data dir
  (backed up with it), is not logged, and is not in `/health`.

### PC phrasings (T37, off by default)

`CORE_PC_LEARNING` (default **off**; it stays off until the gate T37.0 in
[docs/11](11-pc-control.md#t37--t1711-learning-for-pc-phrasings--design) is met) extends this
to phrasings that open an app, a game or a site on the PC. The lifecycle, the limits, the
result counters (T75) and the Development tab are the ones above; only this differs:

| | Home Assistant | PC |
|---|---|---|
| File, ids | `rules.json`, `lr-…` | `pc-rules.json`, `lp-…`; without `domains` / `keywords` |
| Slot | `<ad>`: an entity of the live context | `<hedef>`: a name that exactly one existing PC permission row has |
| Tools | `LEARNABLE_TOOLS` | `PC_LEARNABLE_TOOLS` = `pc_open_app`, `pc_play_game`, `pc_open_site`; `learning.pc_tools` can only narrow it |
| Evidence | one action call; reads of the live context allowed | exactly one tool call in the whole turn, ended `done`; no question, not started by the wake word, no music / YouTube turn |
| Dry run | the same call as the model made | the same row and tool as the model's call opened |
| Run | `runDirectPlan()` and the gate | the PC flow of a static `pc-open` rule: PC state, lock / fullscreen, permission row, gate |
| Own failure | fallback to the model | the row leads to another target or none; the user hears the PC flow's answer |

"Kuralı ekle" on a PC rule enables a phrasing, never a permission row: with the row off the
rule answers "… izinli değil". The files are apart because an older Core would quarantine a
`rules.json` with PC entries and lose the home rules too. Neither holds a name of a target.

### Components

| Unit | Kind | Responsibility |
|---|---|---|
| `core/src/learn/pc-extract.ts`, `pc-rules.ts` (T37) | pure | the turn check, the pattern and the file entry of PC phrasings |
| `core/src/learn/extract.ts` (new) | pure | eligibility, steps 1-5, safety layers 1-3, signature; returns tokens or a reject reason |
| `core/src/learn/outcome.ts` (T75) | pure | result of one use, hit rate, parsing of the stored counts |
| `core/src/learn/store.ts` (new) | I/O | `rules.json`, lifecycle, counters, caps, load-time re-validation, active snapshot |
| `router-config.ts` | pure | `learning` schema and ceilings; compile learned rules with `compilePattern()`; matcher shared with static rules |
| `router.ts` | pure | `TieredRouter` tries the active snapshot after static rules; `RouteDecision.source` |
| `direct.ts` | pure | optional target filter (safety layer 3) in `resolveWithAliases()`; used by learned plans, static turn-on / turn-off rules (T7.w.12) and the static brightness rule (deny names only, T7.w.13) |
| `session.ts` | wiring | per-turn gated-call capture; observation at settle; learned-rule outcome reporting |

### Tests

- `extract.ts` table tests (no I/O): number slot, stray number, number not in text,
  a device name with a digit ("Lamba 2") and a brightness, name span found / not
  found / ambiguous, area-only call, an unexplained argument, a stop name, each
  never-learnable domain, a deny word, a `switch` with no device class, with
  `outlet`, with `door`, round trip, metacharacters never stored.
- Store tests (temp dir, injected clock): N observations → candidate, conflict
  reset and block, reject keeps blocking, failure counting and suspension, neutral
  outcomes, success reset, caps, normalizer change, corrupt file quarantined,
  unknown version, activation visible only after the write.
- Router tests: a static rule (any tier) always wins over a learned rule; learned
  rules never match when `learning.enabled: false`, `direct.enabled: false`,
  `CORE_ROUTER=off` or the rule is not `active`; `TIER0_MAX_CHARS`.
- Session tests (fake direct client, fake model turn): one eligible turn makes one
  observation; a confirm-level call, two action calls, an `isError` result, a
  static tier-0 fallback turn, an escalated turn with two action calls and a
  cancelled turn make none; a learned rule goes through `authorize()` (a
  `confirm_inputs` hit asks; read-only denies, no fallback); a learned-rule
  fallback reaches tier 1 silently and counts one failure; three in a row suspend.
- Existing `router-matcher.test.ts`, `router-tier0.test.ts`, `tiers.test.ts` pass
  unchanged (the static fast path is untouched).

## T7.w.3 Turn dev-notes

### Decision

Keep `tools.json` exactly as it is (its writer is the MCP gateway) and add a second
file next to it, `<SHADOW_DATA_DIR>/dev-notes/turns.json` (version 1), written by
the session and the gateway's call path. The counting logic of `DevNotes.apply()`
(find by key, bump `count` / `lastSeen`, cap, atomic write) moves into one small
shared helper used by both files. Rule suggestions are **not** copied into
dev-notes: the learned-rule store is their source of truth, and the Development
tab lists both (T7.w.4).

Alternative: one file for everything (`tools.json` version 2). Rejected: two
writers on one file, a schema migration, and nothing gained.

### Kinds (`turns.json`)

| Kind | Recorded when | Key (one note per key) |
|---|---|---|
| `missing_capability` | the model asked for something the Core cannot give: a built-in tool (gate `builtin`), a tool outside the tier's services (`tier_service`), a tool name the gateway does not list (`unknown_tool`, recorded in `McpGateway.call()`, before the gate) | kind + reason + service + tool |
| `wandering` | a model turn with ≥ `wander_calls` tool calls (default 5; `DEFAULT_WANDER_CALLS` in session.ts, not a router.yaml key in v1) or stopped by the tool-call cap (`tool_cap`, persistent sessions) | kind + tier + route source/rule + sorted unique tool names (max 5) |
| `tool_error` | a tool result with `isError`, or the service unreachable (model or tier 0); user denials, results of a cancelled turn and PC answers that only say "nothing to do / not there" (T98.5, below) are not errors | kind + service + tool + class (`timeout` / `not_found` / `forbidden` / `unreachable` / `invalid_value` / `error`; T7.w.10j) |
| `rule_suspended` | a learned rule was suspended | kind + rule id + reason |
| `unknown_name` | a tier-0 rule (static or learned) found no entity for the spoken name (`name_not_found`) and the turn fell back to the model (T7.w.10i). Written when the turn is over (T85): none when the model then called a PC tool (`shadow-pc` / `shadow-wake`, also a refused call); message "bilinmeyen ad: … HA'da bu ada takma ad eklenebilir" when it called the home service, otherwise "… komut bir ev cihazı için olmayabilir". A cancelled or failed turn is noted only when the home service was called. The development Core's link carries only the name, so its notes keep the first message | kind + spoken name (normalized) |

Each note: key fields, a short Turkish `message`, `count`, `firstSeen`,
`lastSeen`, `lastTurnId`, `commands?` (T69, below), and the Development-tab
state `status?` (`ignored` / `fixed`; absent = open) with `statusAt`.

- **Triggering commands (T69).** A note keeps a copy of the user command of the
  last 3 turns that produced it: `commands: [{ text, at }]`, newest first, at most
  3 (`MAX_NOTE_COMMANDS`). `text` is the turn's raw text (`clipCommand`: NFC,
  control characters and whitespace runs become one space, trimmed, at most 120
  code points with "…" when cut, `MAX_COMMAND_CHARS`); `at` is the turn start
  (ISO). A copy, not a link: `lastTurnId` points into the conversation log, which
  may be deleted. The same command again (several occurrences in one turn) is
  kept once. The session hands the command to every note it records; the gateway
  gets it from the gate the call came through (`PermissionCallback.turnCommand`,
  set by `Session.gate`; `BoundGate.turnCommand` from the persistent dispatcher),
  like the turn id. Optional field, version stays 1: older notes have none and
  show none; on read a malformed list is dropped (the note kept) and entries are
  clipped again. Shown as `"…" (YYYY-MM-DD HH:MM)` in the "Son komut" column of
  `Gelistirme-Notlari.md` (newest only) and as "son komut: “…” (zaman)" plus
  "önceki: …" lines in the Development tab (`DevItem.commands`, docs/02).

- **`tools.json` after T27 (user, 2026-12-11: "Evet, kendiliğinden kapansın.
  İlerisi için de geçerli").** File and kinds unchanged (version 1; old files read
  as before).
  - *A classified tool closes its note.* `DevNotes.apply()` (each fresh tool list,
    `McpGateway.recordCatalog`) marks an open `new_tool` note `fixed` (with
    `statusAt` and the tool's new `level`) when the list's policy classification
    says a `services.yaml` rule now names the tool. Chosen moment: the catalog
    comparison is the only place where the tool list and the rules meet, and it
    runs on the first list after every start (`services.yaml` is read at start)
    and on each periodic refresh, so it is deterministic and needs no extra
    trigger; the role-dev path applies the same rule (the forwarded `catalog` op
    is applied by the same code on the Pi). An `ignored` note is left as the user
    set it; closing is not an observation (`count` unchanged); if the rule goes
    away, the next list reopens the note (`observeNote`'s reopen-after-fixed).
  - *Added / removed tools shown per service and day.* `groupToolChanges()`
    groups `tool_added` / `tool_removed` notes by service and the Core-local day
    of `lastSeen` (the latest change). Display only: `Gelistirme-Notlari.md`
    shows one table row per group ("home-assistant: 51 araç eklendi, 1 araç
    kayboldu (2026-12-10)", subject = service) and the tool names in a list
    under the table; the Development tab shows one `tool_changes` item per group
    with the names in `DevItem.changes` (collapsed lists in the UI, docs/02). An
    action on the item sets the status of every member note; the badge counts a
    group once.

- **Where each kind is recorded (T7.w.3b):** `builtin` and `tier_service` in the
  session gate. In production the SDK guard (`gatewayToolGuard`, gateway-sdk.ts)
  denies every non-gateway name before the Core gate sees it, so a `builtin` note
  only appears for a built-in name that reaches the gate; recording the guard's
  denials needs gateway-sdk.ts / agent.ts and a turn id there (not in T7.w.3b).
  `unknown_tool` in `McpGateway.call()`, with the turn id of the gate the call came
  through (T7.w.10j): a persistent session's dispatcher binds the call to the
  current attempt, whose request carries the Core turn id (`AttemptRequest.turnId`
  → `BoundGate.turnId`); the legacy runner's per-turn gate carries it as
  `GatewayGate.turnId`. A gate without one (tests, other adapters) still gives a
  note without `lastTurnId`. `wandering` counts the model calls that reached
  the Core gate (calls refused before it, by the SDK guard or as `unknown_tool`,
  are not counted). `tool_error` in the session: at tier 0 (an `isError` result,
  or a thrown call), on the model path for an `isError` result of a call the gate
  allowed; a denied call (user, timeout, read-only, tier) and a result of a turn
  the user cancelled (Durdur, barge-in; also at tier 0, T7.w.10k)
  are not errors. `unknown_name` in the session at the end of a turn whose tier-0 run fell back with
  `name_not_found`, by what the model then called (T85, table above) (a `direct.on_tool_error: reply` answer is not a fallback and
  not noted; `name_ambiguous` is not noted). `rule_suspended` when a run suspends
  a learned rule (a load-time suspension by router.yaml is only logged).
- **Expected PC answers (T98.5).** A PC answer that only says "nothing to do / not
  there" makes no `tool_error` note. The PC flow decides by tool and result code
  (`PC_EXPECTED_CODES`, table in docs/11 "Failure modes"), never by text, and reports the call's
  tool use id to the turn that made it (`ToolCallOrigin.expectedResult`) before the
  result goes back. The model still gets `isError` and the same text. Every other
  code is still noted. PC calls at tier 0 write no `tool_error` notes at all, so
  nothing differs there.
- **Error classes (T7.w.10j).** `classifyToolError` (dev-notes.ts) reads the error
  text and keeps only the class; the text is never stored or logged. Model path:
  the text of the SDK `tool_result` block (`TurnCallbacks.onToolResult` gets it for
  error results only). Tier 0: the `isError` result's text, or the message of a
  thrown call (no match: `unreachable`, since a thrown call is a transport
  failure). First match wins, in this order:

  | Class | Matches (case-insensitive) |
  |---|---|
  | (not a tool error) | exactly the gateway's "Turn was cancelled." or "The turn this call belonged to is over…", or its late approval "The approval came too late…" (the tool was never called; T50) |
  | `error` | the gateway's rejected-call text "The service did not accept the call to '…'": it stands for any JSON-RPC error of the service (the code is only in the Core log), so its wording does not decide (T50) |
  | `timeout` | "timeout", "timed out", "time limit", `ETIMEDOUT`, "deadline", JSON-RPC `-32001`, "zaman aşımı" |
  | `unreachable` | "not reachable" (the gateway's unavailable text), "unreachable", `ECONNREFUSED` / `ECONNRESET` / `EHOSTUNREACH` / `ENETUNREACH` / `ENOTFOUND` / `EAI_AGAIN`, "connect(ion) failed/refused/closed/reset", "socket hang up", "fetch failed", "service unavailable", "bad gateway", HTTP 502/503/504, JSON-RPC `-32000`, "ulaşılamıyor" |
  | `forbidden` | "forbidden", "unauthorized", "permission denied", "access denied", "not permitted", "not authorized", HTTP 401/403, "yetki" |
  | `not_found` | "not found", "no such", "does not exist", "unknown entity/device/area/name/target", "no (matching) entity/device/area/target", HA `MatchFailedError`, `no_valid_targets`, HTTP 404, "bulunamadı" |
  | `invalid_value` | "invalid" (also the gateway's invalid-arguments text), "out of range", "not a valid", "must be", "validation", "expected", "(not) supported", "bad request", HTTP 400/422, JSON-RPC `-32602`, "geçersiz" |
  | `error` | anything else, or no text |

  Notes written before T7.w.10j may hold class `unavailable`; they are kept as
  stored (their own key) and new records use `unreachable`. The SDK's own
  time-out of a gateway call reaches the session as an error result too, so it is
  classified from its text like any other.
- **Privacy rule (same as `tools.json`, enforced by a test):** only enum values,
  tool and service names from the catalog, tier, route source / static rule id,
  learned rule id, counts, times and the opaque `lastTurnId`. Never arguments,
  results, entity or room names, error messages, URLs or tokens, and no user text
  except the two approved exceptions below.
  One approved exception (T7.w.10i): an `unknown_name` note keeps the spoken name
  (NFC, Turkish lower case, whitespace collapsed, at most 64 characters, letters,
  digits, spaces, `'`, `.`, `-` only; anything else is not recorded), since that
  name is what the developer adds as an HA alias. It stays in the local
  `turns.json`; the `dev` item carries only the fixed message and nothing logs it.
  `lastTurnId` points into the local conversation log, which already holds the
  text. Second approved exception (T69, user 2026-12-10): the clipped
  `commands` copy above, so the note stays readable after the log is deleted.
  It is shown in the Development tab and in `Gelistirme-Notlari.md`, so it can
  reach the vault's private git repository (the same path as the "not al"
  notes). Command texts are never logged (logger, stdout, action log) and never
  forwarded over the development Core's write link (`DevNoteOp` carries key
  fields only; a `dev_note` op with a `command` field is refused).
- Every occurrence counts (the one-hour `touchMs` stays for `tools.json`, where the
  same list is seen every minute). These events are rare; writes are coalesced
  (at most one per few seconds, flushed on shutdown). Cap 500 notes, least
  recently seen dropped; `unknown_name` notes have their own cap of 100 inside
  it (least recently seen dropped), so misheard names never push the rarer
  kinds out (T50).
- A `fixed` note observed again after `statusAt` is open again (badge). An
  `ignored` note keeps counting but never badges.
- "Missing capability" from the model's own words ("bunu yapamıyorum") is not
  detected in v1 (it needs a prompt marker; [decision 6](#kullanıcı-kararı-gerekli-decisions-for-the-user)).

`tools.json` notes get the same optional `status` / `statusAt` fields (additive;
`validateFile()` keeps the note objects as they are; the version stays 1), so the
tab can ignore or close them too.

## T7.w.4 Development tab (UI) and tray

### Protocol (additive, protocol stays 1)

Behind a new feature flag `dev` in `welcome.features`, mirroring the memory frames:

| Direction | Frame | Fields |
|---|---|---|
| client → Core | `dev_list` | `id` |
| client → Core | `dev_action` | `id`, `itemId`, `action`: `add_rule` \| `ignore` \| `fixed` \| `remove_rule` (T7.w.8) \| `accept` (T7.w.11.10, feature `ha_urgency_feedback`) |
| Core → client | `dev` | `id` (request id), `items[]`, `open` (badge count), `canManage` |
| Core → all authenticated sockets | `dev_count` | `open` (sent when it changes; clients do not announce features, so a client that does not know the frame ignores it) |

`items[]`: `{ itemId, type: "rule" | "note", kind, status, message, count,
firstSeen, lastSeen, rule?: { tokens, tool, domains, numberRange?, observations } }`.
Display only; it carries the fields of the files, nothing more. Errors:
`unknown_item`, `not_allowed` (action not valid for the item, or the device may
not do it), `bad_request` (malformed frame; the existing code, no new `bad_frame`). Actions are idempotent (`add_rule` on an active rule and
`remove_rule` on a rejected one are no-ops answered with the fresh list).

| Action | Rule candidate | Active rule | Suspended rule | Note |
|---|---|---|---|---|
| `add_rule` ("Kuralı ekle" / "Yeniden aç") | → `active` (re-validated first) | no-op | → `active` ("Yeniden aç", T7.w.8; re-validated first, failure count reset) | – |
| `remove_rule` ("Kaldır", T7.w.8) | – | → `rejected` (`removedBy`; leaves the snapshot after the write) | – | – |
| `ignore` ("Yok say") | → `rejected` | – | → `rejected` (`LearnedRuleStore.reject()` takes candidates and suspended rules, never active ones) | `status: ignored` |
| `fixed` ("Düzeltildi") | – | – | – | `status: fixed` (does not change rules or services.yaml) |

Badge count `open` = candidates + suspended rules + open notes. Active rules are
listed (so "Kaldır" can be offered) but never counted.

Suggestion kinds (notes the Core derives, not from a dev-notes file):

| Kind | Source | Actions |
|---|---|---|
| `ha_urgency` (T7.w.11.10, feature `ha_urgency_feedback`) | Learned urgency of HA alerts ([docs/09](09-notification-producers.md#learned-urgency-of-ha-alerts-t7w1110)): 3 same-direction "Bu acildi" / "Acil değildi" signals for one alert type that differ from its current level; "HA uyarı türü “<type>” acil sayılsın mı?" / "… acil saymayalım mı?" | `accept` ("Kabul": the level changes, counter cleared) and `ignore` ("Yok say": level kept, counter cleared); always `open` while listed, counted in `open`; any device |

### Authorization

All Development frames come over an authenticated socket, so the Core knows the
device name from the token (never from `hello.client`).

- Listing, `ignore` and `fixed`: every authenticated device (they cannot change
  how the home is controlled).
- `add_rule` (also "Yeniden aç") and `remove_rule` change how the home is
  controlled, so they are limited to the devices
  in `CORE_DEV_DEVICES` (comma-separated device names). **Unset = nobody**
  (fail closed; the tab shows a short hint), [decision 3](#kullanıcı-kararı-gerekli-decisions-for-the-user).
  `dev.canManage` tells the UI whether to show the buttons. The activating (or
  re-opening) device is stored in `activatedBy`, the removing one in `removedBy`;
  each is logged.
- No new HTTP route for the UI.

### UI

A "Geliştirme" panel next to `MemoryPanel` (`ui/src/ui/DevPanel.tsx`, `Drawer`
pattern), opened from Settings and from a badge, shown only when `dev` is in
`features`. Rule candidates first: the pattern with slots as "‹cihaz›" / "‹sayı›",
the action as a Turkish label ("parlaklık ayarla"), the domains, the number range
and the observation count, so the user sees how far the rule generalizes before
pressing "Kuralı ekle"; an active or suspended rule also shows its results and
hit rate (T75). With `canManage`, an active rule offers "Kaldır" and a
suspended rule "Yeniden aç" (T7.w.8); like "Kuralı ekle", both ask first. Then
notes by kind with their count. No sound, no
`adapter.notify`. `App.tsx` opens the panel for the URL hash `#dev` (used by the
tray).

### Tray

The tray stays a menu and gets no token for this (it reads only non-secret `.env`
keys today). Narrowest form:

- `GET /health` adds `inbox: { dev: <open>, notifications: <unread> }` **only for
  loopback requests** (`req.socket.remoteAddress` `127.0.0.1` / `::1`). Two
  numbers, no titles or contents. Remote callers see the same body as today.
- `CoreHealth.cs` parses `inbox`; `TrayApp.cs` shows menu items "Geliştirme (N)"
  and "Bildirimler (M)" that open the UI at `#dev` / `#notifications`, and a dot
  on the icon while `notifications > 0` (`TrayIcons.cs`). Development counts never
  show a balloon; a rise in the unread notification count shows one balloon
  "N yeni bildirim" (no titles; [decision 5](#kullanıcı-kararı-gerekli-decisions-for-the-user)).
- Actions happen in the UI, which has a device token.

Alternative: an authenticated `GET /development` for a tray with its own token,
or a native tray window. Both need a secret in the tray and more C# code for no
new capability; left to decision 5.

## T7.w.5 Notification store

### Decision

One Core store, `<SHADOW_DATA_DIR>/notifications/notifications.json` (version 1,
`writeFileAtomic()`, quarantine on corruption), with a small producer API inside
the Core and list/update frames for clients. No producer is required by T7.w; the
store is built and tested with a test producer. Later producers (backup, service
health, HA events, T11-B) only call the API. Development items are not
notifications (no push, no sound) and stay in their own stores. One exception
(T76.1, [docs/19 D13](19-scheduled-jobs.md#d13-the-suggestions-card)): while rule
candidates, suspended rules or urgency suggestions wait for the user, one card
(`decision` / `suggestions`) says how many, without their text.

### Item

```json
{
  "id": "n-8c2d…",
  "key": "service-down:tts-svc",
  "source": "service",
  "urgency": "normal",
  "title": "Ses servisi yanıt vermiyor",
  "body": "…",
  "createdAt": "…",
  "updatedAt": "…",
  "readAt": null,
  "raised": 1
}
```

- `source`: a short fixed string per producer (`service`, `backup`, `ha`,
  `device-state`, `test`), for filtering and so a producer finds its own items.
- `urgency`: `normal` (inbox, tray count, phone notification without sound) or
  `urgent` (also spoken once, phone notification on a high-importance channel).
- `key` (optional, unique per `source`): dedupe key. `raise({ source, key, … })` on
  an existing key **replaces** title/body/urgency and bumps `updatedAt`; it becomes
  unread again, and `raised` grows, only when the producer asks (`renotify:
  true`, e.g. a new reminder time). Without a key every raise is a new item.
- `spoken` (optional, T76, [docs/19 D15](19-scheduled-jobs.md#d15-spoken)): one line, at
  most 200 characters, said instead of title + body. It goes with the raise's text: a
  raise without it removes the old one. It does not change what is spoken or by whom.
- `resolve(source, key)`: the producer removes its item (the condition is over).
- The user: mark read / unread, delete. One shared inbox for the home: `readAt` is
  shared across devices.
- **Kept until deleted or resolved; no silent pruning.** A hard limit (5000 items)
  only refuses new keyless raises (logged); recurring conditions must use a key.
- **Unreadable file (T7.w.10f).** A file that cannot be read (other than missing),
  or an invalid one that could not be moved aside, is never overwritten: `raise`
  answers `unavailable`, every other store call rejects
  (`NotificationsUnavailableError`) and clients get `error`
  `notifications_unavailable` ([docs/02](02-core-protocol.md#notifications)); the
  UI shows "Bildirimler okunamadı" and a "!" bell badge instead of an empty inbox.
  `/health` `inbox.notificationsUnavailable` is true meanwhile (T7.w.12) and the
  Windows tray shows "Bildirimler (!)" and "bildirimler okunamadı" in its tooltip
  (T7.w.13). While the flag is set the Core re-reads the file once a minute
  (`NotificationCenter`, T7.w.13) and the UI asks for the inbox once a minute,
  so the flag, the tray and the "!" badge clear by themselves once the file can
  be read. An invalid file that could be moved aside keeps the T7.w.5a behaviour
  (`.corrupt-<ts>` copy, empty inbox, one warning).
- **Store internals (T7.w.10g).** Items are held in a Map by id (file order) with a
  source + key index, so an action finds and copies one item; only the list reply
  builds the whole list, once. Writes are coalesced (at most one per second,
  `DEFAULT_COALESCE_MS`), as `turns.json`; shutdown flushes the pending write.

**T11-B fit (not designed here):** the reminder is one keyed item
(`source: "device-state"`, `key: "case-battery-low"`, `urgency: "normal"`). At
22:00 / 23:00 / 00:00 the producer raises it with `renotify: true` while the last
reading is below the threshold and the user has not acknowledged it since that
reading; "şarja taktım" is the user marking it read (`readAt` later than the last
low reading = acknowledged until the next low reading); a reading ≥ threshold
resolves it. No field beyond the above is needed.

### Delivery

- **Core → clients.** Feature flag `notifications`. Client frames
  `notifications_list {id}` and `notification_action {id, notificationId, action:
  read | unread | delete}`; Core frames `notifications {id, items, unread}` and,
  broadcast to every authenticated socket, `notification {item}` (new or updated)
  and `notification_removed {notificationId}`.
- **UI inbox.** A "Bildirimler" panel with a badge; `#notifications` hash for the
  tray. Being spoken never marks an item read.
- **Urgent = spoken, once, on one device.** At raise time the Core sends a
  `speak: true` flag on the `notification` frame to one session only: the
  connected session with speech enabled whose device had the most recent turn.
  That client speaks `spoken` (without it title + body) through the existing speech path. User rule:
  an urgent item is also spoken once when a client connects if it was not
  spoken at raise time (no speech-enabled socket then); an item already spoken
  is not spoken again. Implemented as pending speech in docs/09 (T7.w.11.4):
  the Core sends `speak: true` to the first socket that turns speech on; the
  client's connect catch-up itself still never speaks. Quiet hours 00:00-09:00 (decided, docs/09): no urgent speech in
  that window.
- **Phone, narrowest form without a new dependency.** While the Android app is
  connected, the UI gets the `notification` frame and calls `adapter.notify()`
  when not visible; on connect, unread items not yet shown on this phone (ids kept
  in the WebView's local storage) are shown once. `Notifier.kt` gets a
  "Bildirimler" channel (default importance, no sound) and an urgent channel next
  to the confirmation channel, and a per-item notification id derived from the
  item id (today every call replaces id 1). Dismissing the system notification
  does not delete the item; the other way round, an item that is deleted or resolved takes its
  notification with it (T97.2, [docs/02](02-core-protocol.md#push-notifications) *Clearing*). This is **not** push: a phone whose app is closed sees
  the items when it next connects. On connect, more than three normal items not
  yet shown here become one summary notification ("N yeni bildirim", replaced by
  the next summary); urgent items are always shown on their own, never
  summarized, and are spoken once on connect per the rule above (pending speech,
  docs/09). Summarized items count as shown (T7.w.10).
- **Real push** (done with T60: FCM, [docs/02](02-core-protocol.md#push-notifications)) needs one of: FCM (new external dependency, Firebase
  project, Google services on the phone), a periodic WorkManager poll of an
  authenticated `GET /notifications` on the pattern of the T11 worker (no external
  dependency, a second background exception, delay of 15 min or more, never
  "urgent"), or a foreground service with its own connection (breaks the "no
  background listening" rule). [Decision 1](#kullanıcı-kararı-gerekli-decisions-for-the-user);
  T11-B depends on it.

## T7.w.6 Built-in tools closed

Most of this exists and passes today:

- `core/test/agent.test.ts` "buildOptions locks the model down to MCP tools only";
- `core/test/gateway-sdk.test.ts` "built-in Claude Code tools are closed in every
  model query (legacy and persistent)": `tools: []`, no `allowedTools`,
  `settingSources: []`, `strictMcpConfig`, `permissionMode: "default"`, the
  `disallowedTools` list, only gateway servers, `canUseTool` denies every name in
  `DENIED_BUILTIN_TOOLS`;
- the same file, "guard: gateway tools pass to the Core gate; built-in and foreign
  tools are denied".

Gaps, closed by T7.w.6a (unit level, no SDK process):

1. **One-shot options.** `buildOneShotOptions()` (`one-shot.ts`, moved out of index.ts; memory extraction and
   lifecycle summaries) has no test: assert `tools: []`, `mcpServers: {}`,
   `disallowedTools`, `settingSources: []`, `strictMcpConfig`, `maxTurns: 1`,
   `persistSession: false`, and that its `canUseTool` denies any name.
2. **Names the list does not know.** Assert that `gatewayToolGuard()` and
   `Session.authorize()` (via `PermissionPolicy.levelFor`) deny an unknown non-`mcp__`
   name (e.g. `FutureTool`), so a built-in added by a later SDK version is closed
   even before `DENIED_BUILTIN_TOOLS` lists it.

A prompt-based check ("read this file") is not proof of a security boundary and
is not part of the task; a manual check after an SDK upgrade is optional.

## T7.w.7 Contextual commands: deferred

**Decision: not implemented now (ERTELENSİN).**

- **The model already covers it.** In persistent sessions the model sees the
  conversation, and tier-0 exchanges reach it through `addDirectNote()`, so "yüzde
  elli yap" after "salon lambasını aç" goes to tier 1 and is resolved from context
  (about 2 s). docs/04 leaves nameless commands to the model on purpose. A fast
  path would save about 2 s on a rare phrasing.
- **The risk has nothing to check it against.** Which device "it" means depends
  on timing, on what the last turn touched (it may have been a cover or a device
  the model, not tier 0, handled), on another person using the same device (one
  conversation per device token, several sockets share it), and on a voice
  transcript that dropped the device name. The learned rules are safe because the
  device name is in the utterance and checked against HA; a contextual command has
  no such anchor. The learner never produces one (extraction step 2 rejects calls
  whose target is not in the text).
- **Cost.** A second state machine (per-session referent, expiry, invalidation)
  before the learned rules have been used in practice.

If it is picked up later, the minimum limits: only `light__HassLightSet` and on/off
in the `light` domain; the referent only from a successful tier-0 or learned call
in the same device session within 2 min, in memory only; one entity, never an
area; cleared by any model turn, any failure or denial, a disconnect, or another
target; never across domains; every use resolves the entity again and goes through
the same gate; the answer names the device ("Salon lambası yüzde 50"); no rule is
ever learned from such a turn.

## T28.3 Misunderstood turns: speech recognition vs understanding

Status: design (T28.3 in the vault plan; plan decision 7.1.6). Written by the
software-architect after a Codex review of the same code. No code yet; the tasks
below are for the implementer.

### Current state

- **There is no "misunderstood" record today.** No command, phrase, button, frame
  or note kind for it exists in the Core, the UI (the Android app is a WebView of
  the same UI), the Android native code or the tray (searched for "anlad",
  "misunder", "misheard", "feedback"; the only feedback path is the HA urgency
  "Bu acildi" / "Acil değildi"). So "add two fields to the record" means: create
  the narrowest record path, with the two fields built in.
- **What exists to build on.** The conversation log's `user` entry already keeps
  the turn text and `source: "text" | "voice"` (`conversation-log.ts`); a voice
  turn's text is the whisper-svc transcript (`Session` → `stt.transcribe` →
  `transcript` frame → `startTurn(…, "voice")`). Turn dev-notes
  ([T7.w.3](#t7w3-turn-dev-notes)) already keep a clipped copy of the turn's
  command (`commands`, T69, an approved privacy exception), are listed in the
  Development tab with `ignore` / `fixed`, and appear in `Gelistirme-Notlari.md`.

### Decision

A **new turn-note kind `misunderstood`**, created when the user says or types a
short fixed correction phrase right after a turn. The note carries the flagged
turn's recognized text (the existing `commands` copy), how it was entered
(`input`) and the error source (`cause`). The Development tab lists these notes
as their own group, split by cause. No model call, no automatic learning or
correction.

Alternatives considered:

- **A "yanlış anladı" button per message in the conversation view.** Needs a new
  request frame, message ids mapped to turns in the UI history, and UI work in a
  view that is mostly used hands-free. The phrase covers voice and text in one
  place. Rejected for v1; it can be added later on top of the same note.
- **A `router.yaml` tier-0 rule.** Tier-0 rules map text to a tool call and know
  nothing of the session's previous turn; the flag needs exactly that. Rejected.
- **Aggregating flags (one note per phrasing or per rule).** Each misunderstanding
  is a different utterance; the developer needs each text. Rejected: one note per
  flagged turn.

### Creation: the correction phrase

- **Where.** In the `Session`, at the point where typed text and a finished
  transcript meet (`startTurn`), **before the router** and after the existing
  voice-confirmation intercept (`parseVoiceConfirm` keeps its priority; a yes/no
  answer is never a flag). A small parser `parseMisunderstood(text)` in its own
  module, like `parseVoiceConfirm`.
- **Phrases (exact whole-utterance match, after `normalizeTurkish`, also
  compared ASCII-folded so a typed "yanlis anladin" matches):** "yanlış anladın",
  "beni yanlış anladın", "yanlış anlaşıldı", "yanlış duydun", "beni yanlış
  duydun", "öyle demedim", "ben öyle demedim". Exact match, not a word search:
  "yanlış anladın, salonu kapat" is a normal turn. The list is a constant in the
  parser (not a config key in v1).
- **Which turn is flagged.** Each `Session` (one socket) keeps a snapshot of its
  **last completed turn** in memory: Core-side turn reference, the client's turn
  id, text, `source`, start time, the final tier that answered (updated on a
  tier-0 fallback and on an escalation) and the route source / rule id (same
  values the `wandering` note uses).
  - Set when a turn ends normally (`assistant_done`, not cancelled, not an
    error). A tier-0 fallback that the model completed counts as completed.
  - Cleared when any new turn starts, and when a turn is cancelled (Durdur,
    barge-in) or ends in an error. There is no falling back to an older turn: if
    the user flags right after a cancelled turn, nothing is flagged. Only the
    speech of a completed answer being cut off does not clear it.
  - Pinned at frame arrival: the `audio` / `user_text` frame takes the snapshot
    it would flag when it arrives; if a turn starts or ends while the transcript
    is being made, the flag is not applied to another turn.
  - Not kept across sockets or reconnects (a v1 limit).
  - Also cleared when an utterance fails before it becomes a turn (STT error, nothing
    recognized, cancelled while transcribed): the user's last utterance did not
    complete, so a following phrase must not flag the turn before it (added during
    implementation; a spoken yes/no to a confirmation does not clear it).
- **Answer.** No model call. A fixed short reply sent like a tier-0 direct reply
  under the flag frame's own id (`assistant_delta` / `assistant_done`, and the
  streamed speech when `speech_prefs` is on; the UI does not send `speak` for
  streamed turns):

  | Case | Reply |
  |---|---|
  | flagged | "Tamam, yanlış anladığımı not ettim." |
  | the same turn flagged again | "Bunu zaten not ettim." (idempotent: no count change, no reopen) |
  | no completed turn to flag | "İşaretlenecek bir önceki komut yok." |
  | a turn is running | the existing `error busy` (unchanged) |
  | development Core (role dev) | "Geliştirme çekirdeğinde bu kayıt tutulmuyor." (no note; see *Development Core* below) |

- **Logging.** The flag utterance is logged as a `user` entry (with its own
  `source`) and the reply as an `assistant` entry; it enters the write gate's
  utterance window (`pushUtterance`) like any utterance. It is not a turn: no
  `route`, `usage` or `timing` entry, it is never learned from, never handed to
  the model (`addDirectNote` not called), and it does not replace the snapshot.

### The note (`turns.json`, version stays 1)

| Field | Value |
|---|---|
| `kind` | `misunderstood` |
| key | kind + `ref`: an opaque Core-made reference, the first 16 hex characters of SHA-256 over `sessionId + ":" + turnId` (client turn ids like `t1` repeat across sessions; the key must not) |
| `input` | `voice` (the turn came as `audio` and was transcribed by the Core, or as `user_text` with `onDevice`: the phone recognized it, T98.1) or `text` (any other `user_text`) |
| `cause` | `stt` \| `understanding` \| `unknown` (who sets it: below) |
| `causeAt` | ISO time the user last set `cause`; absent while automatic |
| `tier`, `routeSource`, `routeRule` | the snapshot's final tier and route source / rule id, in the same fields as `wandering` (enum values and ids only); the `DevItem` carries them as `tier` and `route` |
| `commands` | exactly one entry: the flagged turn's text (the STT output for a voice turn) and its **original** start time, clipped by the T69 rules (120 code points); never the correction phrase |
| `message` | "yanlış anlaşılan komut (sesli)" / "yanlış anlaşılan komut (yazılı)" |
| `count`, `firstSeen`, `lastSeen`, `lastTurnId`, `status`, `statusAt` | as for every turn note; `count` stays 1 |

- **Who sets `cause`.** A `text` turn had no speech recognition, so its cause is
  `understanding`, set automatically and not changeable. A `voice` turn starts as
  `unknown`; the user sets `stt` or `understanding` in the Development tab (the
  user saw what was transcribed; the Core cannot tell). The phrase wording
  ("yanlış duydun" vs "yanlış anladın") does **not** set the cause: people use them
  interchangeably ([Kullanıcı kararı A](#t283-kullanıcı-kararı-user-decisions)). Setting the cause
  changes neither `status`, `count` nor `lastSeen`, and can be changed again
  between `stt` and `understanding`.
- **Recording.** Recording a flag that is already stored (same key) is a no-op,
  not an observation: `observeNote`'s count bump and reopen-after-`fixed` do not
  apply to this kind.
- **Cap.** Own cap of 100 inside the 500-note total, least recently seen dropped
  (same pattern as `unknown_name`). No time-based expiry, like every note.
- **Reading.** A `misunderstood` note with an `input` other than `voice` / `text`
  or without a `ref` is dropped; an unknown `cause` reads as `unknown` (as
  `understanding` for `text`). A Core older than T28.3 drops the unknown kind on
  read, so a downgrade loses these notes (accepted; nothing else breaks).
- **Later Android recognition (T40.1).** When the phone recognizes speech itself
  and sends `user_text`, the Core can no longer tell voice from text by the frame.
  T40.1 must then add a source marker to `user_text`; until then such turns would
  be noted as `text` / `understanding`. Not part of T28.3.

### Privacy and storage

- The recognized text is conversation content. It is stored exactly like the T69
  command copy: only in the local `dev-notes/turns.json` (under the self-ignoring
  data dir), clipped, never logged (logger, stdout, action log), never forwarded
  over the development Core's write link. It is shown in the Development tab and
  in `Gelistirme-Notlari.md` like other turn notes, so it can reach the vault's
  private git repository ([Kullanıcı kararı B](#t283-kullanıcı-kararı-user-decisions)).
- The conversation log and the memory are unchanged: the flag adds nothing to the
  memory and no new log kind.
- The privacy test of `turns.json` gets the new fields (`input`, `cause`, `tier`,
  `route` are enums / ids; `commands` is the one approved text field).

### Development Core

The development Core (role dev) does not write `turns.json` locally; it forwards
key fields over the write link, and T69 forbids forwarding command texts. A
`misunderstood` note without its text is useless, so the development Core
answers the phrase with the fixed sentence above and records nothing; `cause_*`
actions on it answer `not_allowed`. No new `DevNoteOp`.

### Development tab (UI)

- A separate group **"Yanlış anlaşılan komutlar"** in `DevPanel`, below the rule
  candidates and above the other notes, with three sub-lists in this order:
  **"Belirlenmedi"** (`unknown`), **"Ses tanıma hatası"** (`stt`), **"Anlama
  hatası"** (`understanding`). Each row: the recognized text ("tanınan metin:
  “…”", marked as possibly shortened when it ends in "…"), "Sesli" / "Yazılı",
  the time, the tier / rule as small secondary text, and the existing "Yok say" /
  "Düzeltildi". A voice row also has two buttons, "Ses tanıma" and "Anlama"
  (the one matching the current cause shown as selected); no confirmation dialog
  (cheap and reversible).
- Open `misunderstood` notes count in the badge `open` like other open notes.
- Any authenticated device may set the cause (it changes no home behaviour);
  `canManage` is not needed.
- `Gelistirme-Notlari.md` (`assistant-content.ts`): the subject of a
  `misunderstood` row is "yanlış anlaşılan komut: sesli, ses tanıma hatası" (input
  and cause in Turkish); the "Son komut" column already shows the text.

### Protocol (additive, protocol stays 1)

- Feature `dev_misunderstood` in `welcome.features` (a Core that records the kind
  and takes the cause actions; the development Core lists it too, since its
  actions answer `not_allowed` there anyway).
- `dev_action.action` gets `cause_stt` and `cause_understanding`, only with the
  feature. Valid only on a `misunderstood` note with `input: "voice"`; on any
  other item, on a `text` note and on the development Core → `not_allowed`. They
  are idempotent and answered with a fresh `dev` frame.
- `DevItem` gets optional `input` and `cause` (only on `misunderstood` items) and
  the kind value `misunderstood`. It also gets optional `tier` and `route` (the
  rule id; absent when no rule routed the turn) on these items, so the panel can show
  the tier / rule line (added during implementation: the item had no field for it). An older client shows the item as an unknown
  note kind with its `commands` and a working "Yok say" / "Düzeltildi"; clients
  drop unknown `input` / `cause` values.
- `actOnNote` today turns every accepted non-`ignore` action into `fixed`; the
  cause actions must be handled before that branch.
- docs/02 *Development* and *Features* are updated in the same task.

### What needs live speech

Only whether whisper-svc transcribes the correction phrases reliably (and
whether the user finds the reply natural). That is checked in the T28.1 / T28.2
sessions; if a phrase is often mis-transcribed, add its common transcript to the
list. Everything else is code with unit tests: a fake STT returns fixed text, so
voice flags, pinning, cancel and busy cases run in session tests.

### Tests

- Parser: every phrase matches (with Turkish and ASCII letters, punctuation,
  case); longer utterances containing a phrase do not; yes/no answers do not.
- Session: text turn → flag → note with `input: text`, `cause: understanding`,
  the turn's text and original start; voice turn (fake STT) → `voice` /
  `unknown`; flag twice → one note, count 1, second reply; flag after a cancelled
  turn, after an error turn and on a fresh socket → no note, "no previous"
  reply; a turn starting while the flag's transcript is made → not applied;
  pending confirmation + "evet" still resolves the confirmation; the flag writes
  `user` + `assistant` log entries and no `route` / `usage`; no model call (the
  router is never asked); role dev → fixed sentence, no note.
- Store: idempotent record, own cap 100, read validation, a `fixed` note is not
  reopened by a repeat flag, privacy test with the new fields, `cause_*` keeps
  `status` / `count` / `lastSeen`.
- Protocol and UI: frame validation of the new action values and item fields;
  the panel groups by cause, shows the cause buttons only on voice rows and only
  with the feature; strings for the kind, inputs and causes.

### T28.3 Kullanıcı kararı (user decisions)

Each has a reversible default; implementation goes ahead with it.

- **A. The phrase does not set the cause.** "Yanlış duydun" also starts as
  `unknown`. Alternative: "yanlış duydun" / "beni yanlış duydun" set `stt` as a
  hint (one line in the parser).
- **B. Flagged texts in `Gelistirme-Notlari.md`.** Default: shown like every turn
  note's command (T69 approval), so they may reach the vault's private git.
  Alternative: list `misunderstood` notes in the Development tab only.
  **Decided 2026-12-12: the default stays** (the vault's private git is fine;
  the texts never go to the code repository).
- **C. The phrase list and the replies** (above). Default as written; the list is
  a constant, easy to extend after the live check.
- **D. Development Core.** Default: no record there, fixed sentence. Alternative:
  a local `turns.json` for the development Core (new write path, more work).

### Implementation tasks (T28.3)

| Task | Files | After | Data |
|---|---|---|---|
| T28.3a protocol | `core/src/protocol.ts`, `core/test/protocol.test.ts`, `ui/src/protocol/types.ts`, `ui/src/protocol/protocol.test.ts`, `docs/02-core-protocol.md` | – | – |
| T28.3b store | `core/src/dev-notes.ts`, `core/test/dev-notes.test.ts` | – | `dev-notes/turns.json` (new kind, optional fields) |
| T28.3c parser | `core/src/misunderstood.ts` (new), `core/test/misunderstood.test.ts` (new) | – | – |
| T28.3d session | `core/src/session.ts`, `core/src/index.ts` (only if wiring is needed), `core/test/session-misunderstood.test.ts` (new) | a, b, c | `dev-notes/turns.json` |
| T28.3e summary | `core/src/assistant-content.ts`, `core/test/assistant-content.test.ts` | b | – |
| T28.3f UI | `ui/src/assistant/controller.ts`, `ui/src/assistant/state.ts`, `ui/src/ui/DevPanel.tsx`, `ui/src/ui/strings.ts`, `ui/src/ui/devPanel.test.ts`, `ui/src/ui/strings.test.ts` | a | – |

- [ ] T28.3a — feature `dev_misunderstood`, `cause_stt` / `cause_understanding`, `DevItem.input` / `cause`, kind `misunderstood`; docs/02
- [ ] T28.3b — `misunderstood` kind: Core-made `ref` key, idempotent record (no count bump, no reopen), cap 100, read validation, `setCause`, privacy test
- [ ] T28.3c — `parseMisunderstood`: exact phrases, Turkish and ASCII-folded
- [ ] T28.3d — last-completed-turn snapshot (set, clear, pin at frame arrival), intercept before the router, fixed replies with streamed speech, log entries, role-dev sentence, cause actions handled before `actOnNote`'s `fixed` branch
- [ ] T28.3e — `Gelistirme-Notlari.md` subject for the kind
- [ ] T28.3f — "Yanlış anlaşılan komutlar" group with three sub-lists, cause buttons on voice rows, feature-gated
- [ ] T28.3g — live check (needs the user): the phrases through whisper-svc in the T28.1 / T28.2 sessions

Not changed: `permissions.ts`, `conversation-log.ts`, `router.yaml`, the Android
native code, the tray. Out of scope: a per-message button, automatic correction
or learning from flags, a source marker for Android recognition (T40.1).

## Failure modes

| Failure | Behaviour |
|---|---|
| `rules.json` corrupt / unknown version | quarantined, no learned rules, one warning; static tier 0 unaffected |
| live context unreadable during learning | observation dropped silently |
| learned rule cannot resolve the name, or `isError` | silent fallback to tier 1, failure counted, suspension after K |
| learned rule: service unreachable / timeout | short reply, no fallback (the write may have happened); neutral for suspension, `tool_error` note |
| services.yaml raises the tool to `confirm` | the learned rule asks for confirmation (gate) |
| router.yaml narrows `learning` | affected rules `suspended` (`not_allowed`) at load |
| a store write fails | logged; in-memory state kept; next write retries; a rule activation is not applied |
| notifications file unreadable | `notifications_unavailable` to list / actions, `unavailable` to `raise`; the file is not overwritten; "Bildirimler okunamadı", bell "!" |
| a flush fails or hangs at shutdown | logged by name; the other flushes still run; exit after 5 s at the latest (T7.w.10h) |
| a close step hangs at shutdown | after the 3 s close budget the steps still closing are logged (the remaining closes skipped) and the flushes start anyway; exit after 5 s in total (T7.w.10h) |
| a client that does not know `dev` / `notifications` | it ignores the broadcast count frames (they go to every authenticated socket; clients do not announce features); request frames are only sent by clients that saw the feature; badges hidden without the feature |

## Kullanıcı kararı gerekli (decisions for the user)

Each item has a default so that implementation can go ahead where it does not
block.

1. **Phone push when the app is closed** (*decided: FCM, T60*; blocks T11-B, not T7.w): FCM (new
   external dependency), a WorkManager poll (no dependency, ≥ 15 min delay, a
   second background exception), or none. Default for T7.w: none; notifications
   reach the phone while the app is connected and on the next connect.
2. **New protocol frames** (`dev*`, `notification*`, `welcome.features` `dev` /
   `notifications`) and the loopback-only `inbox` field in `/health`: additive,
   protocol stays 1, docs/02 updated. Default: accept.
3. **Who may press "Kuralı ekle":** default fail closed, only devices listed in
   `CORE_DEV_DEVICES`. Alternative: every authenticated device when unset.
4. **Removing or re-activating a learned rule from the tab.** The plan names only
   "Kuralı ekle / Yok say / Düzeltildi". Without a "Kaldır" action an active rule
   can only be removed by editing `rules.json`, and a suspended rule cannot come
   back. Recommended: add `remove_rule` (active → rejected) and allow `add_rule` on
   suspended rules (same device limit). **Kararlaştırıldı (kullanıcı, 2026-11-07):**
   the recommended form, built in T7.w.8.
5. **Notification titles in the tray** (balloon text) or a native tray tab would
   need a token for the tray. Default: counts only. **Kararlaştırıldı (kullanıcı,
   2026-11-22):** the default as written.
6. **"Missing capability" from the model's answer** through a prompt marker (like
   `[[ESCALATE]]`): more useful notes, more prompt and output tokens. Default: not
   in v1. **Kararlaştırıldı (kullanıcı, 2026-11-22):** the default as written.
7. **Plugs without a device class.** Default: a `switch` is learnable only with
   `device_class: outlet` (some plugs may then never be learned). Alternative:
   accept switches without a device class, relying on the deny words and the gate.
   **Kararlaştırıldı (kullanıcı, 2026-11-22):** the default as written.
8. **Learning on by default** (`learning.enabled: true`): observing costs one live
   context read after each eligible model turn; nothing becomes active without
   approval. Default: on. **Kararlaştırıldı (kullanıcı, 2026-11-22):** the default
   as written.
9. **T28.3 misunderstood turns** (phrase does not set the cause, flagged texts
   in `Gelistirme-Notlari.md`, phrase list, no record on the development Core):
   defaults in [T28.3 Kullanıcı kararı](#t283-kullanıcı-kararı-user-decisions).

## Out of scope and deferred

- T7.w.7 contextual commands (above).
- Media beyond on/off (pause, volume, next): needs a typed executor step per
  tool; relative volume and next-track stay out. The services.yaml levels are
  set (T38). The T27 rule for the newer HA tools (user rule 2026-12-10:
  writes other than deleting / system setup ask) has one exception (user
  decision 2026-12-12): the simple media controls `*__HassMediaPause`,
  `Unpause`, `Next`, `Previous`, the absolute `*__HassSetVolume`,
  `*__HassMediaPlayerMute` and `Unmute` are `write` and run without asking;
  `*__HassMediaSearchAndPlay` and the relative `*__HassSetVolumeRelative` stay
  `confirm`. None of them is learnable: layer 1 does not list them, whatever
  their level. Their exact names
  and schemas are still unconfirmed: HA 2026.12.1 lists no media tool while no
  media player is exposed, so the rules match any integration prefix.
- Phone push with the app closed (decision 1) and the T11-B reminder.
- Producers for the notification store (backup errors, service down, HA events).
- Generalizing learned patterns to word groups; learning multi-call or area-wide
  turns.

## Related findings (not part of the plan; need approval)

- The static tier-0 rules `light-on/off` and `device-on/off` accepted `switch` (and
  `fan`) targets with no device-class or name check; a `switch` that drives a door
  relay was only caught if HA did not expose it. The learned rules add such a
  check (layer 3).
  **Turn-on part closed by T7.w.10, turn-off part and name check closed by
  T7.w.12**: static turn-on and turn-off rules act on lights and outlet switches
  only, and apply the deny-name check (name, alias, area) of the learned rules;
  other targets fall back to the model. The static brightness rule
  (`light-level`, lights only) applies the same deny-name check since T7.w.13.
- Tier-0 fallbacks with `name_not_found` point at missing HA aliases. A
  `tier0_fallback` dev-note kind would surface them; it is not in T7.w.3's list.
  **Closed by T7.w.10i** (`unknown_name` turn note).
- `Notifier.kt` uses one fixed notification id, so a second confirmation request
  replaces the first; T7.w.5d changes the id scheme for notifications only.

## Implementation tasks

Boxes: `[ ]` not started, `[~]` started, `[x]` done. **Files** lists everything a
task may touch. Two tasks that share a file are never run in parallel; the
**After** column enforces this. **Data** marks tasks that write persistent data.

| Task | Files | After | Data |
|---|---|---|---|
| T7.w.2a | `core/src/router-config.ts`, `router.yaml`, `core/test/router-matcher.test.ts`, `docs/04-router.md` | T7.w.1 | – |
| T7.w.2b | `core/src/learn/extract.ts` (new), `core/src/direct.ts`, `core/test/learn-extract.test.ts` (new) | 2a | – |
| T7.w.2c | `core/src/learn/store.ts` (new), `core/test/learn-store.test.ts` (new) | 2a | `fast-path/rules.json` |
| T7.w.2d | `core/src/router.ts`, `core/src/session.ts`, `core/src/index.ts`, `core/test/tiers.test.ts`, `core/test/session-learn.test.ts` (new) | 2b, 2c, T7.w.1 | `fast-path/rules.json` |
| T7.w.3a | `core/src/dev-notes.ts`, `core/test/dev-notes.test.ts` | – | `dev-notes/turns.json` |
| T7.w.3b | `core/src/session.ts`, `core/src/mcp-gateway.ts`, `core/test/session-devnotes.test.ts` (new) | 3a, 2d | `dev-notes/turns.json` |
| T7.w.4a | `core/src/protocol.ts`, `core/test/protocol.test.ts`, `ui/src/protocol/types.ts`, `ui/src/protocol/protocol.test.ts`, `docs/02-core-protocol.md` | – | – |
| T7.w.4b | `core/src/session.ts`, `core/src/server.ts`, `core/src/config.ts`, `core/src/index.ts`, `.env.example`, `core/test/session-dev.test.ts` (new), `core/test/health.test.ts` | 4a, 2d, 3b | rules + notes (status) |
| T7.w.4c | `ui/src/ui/DevPanel.tsx` (new), `ui/src/App.tsx`, `ui/src/ui/Panels.tsx`, `ui/src/ui/strings.ts`, `ui/src/assistant/controller.ts`, `ui/src/assistant/*.test.ts` | 4a | – |
| T7.w.5a | `core/src/notifications.ts` (new), `core/test/notifications.test.ts` (new) | – | `notifications/notifications.json` |
| T7.w.5b | `core/src/protocol.ts`, `core/src/session.ts`, `core/src/server.ts`, `core/src/index.ts`, `docs/02-core-protocol.md`, `core/test/protocol.test.ts`, `core/test/session-notifications.test.ts` (new) | 5a, 4a, 4b | – |
| T7.w.5c | `ui/src/ui/NotificationsPanel.tsx` (new), `ui/src/App.tsx`, `ui/src/assistant/controller.ts`, `ui/src/protocol/types.ts`, `ui/src/platform/*.ts`, `ui/src/ui/strings.ts`, `ui/src/assistant/*.test.ts` | 5b, 4c | – |
| T7.w.5d | `android/app/src/main/java/app/shadowassistant/android/Notifier.kt`, `.../MainActivity.kt` (bridge), `android/app/src/main/res/values/strings.xml` | 5c | – |
| T7.w.4d | `deploy/windows/tray/src/ShadowTray/CoreHealth.cs`, `TrayApp.cs`, `TrayIcons.cs`, tray tests | 4b, 5b | – |
| T7.w.6a | `core/test/agent.test.ts`, `core/test/gateway-sdk.test.ts`, `core/test/permissions.test.ts` | – | – |
| T7.w.9 | `core/src/learn/extract.ts`, `core/test/learn-extract.test.ts`, `core/test/session-learn.test.ts` | 2b, 2d | – |
| T7.w.10 | `core/src/router-config.ts`, `core/src/direct.ts`, `core/src/learn/extract.ts`, `core/src/turkish.ts`, `router.yaml`, `docs/04-router.md`, `core/test/router-tier0.test.ts`, `core/test/tiers.test.ts`, `core/test/learn-extract.test.ts`, `core/test/numbers.test.ts` | T7.w.9 | – |
| T7.w.10i-k | `core/src/dev-notes.ts`, `core/src/session.ts`, `core/src/mcp-gateway.ts`, `core/src/device-agent.ts`, `core/src/agent.ts`, `core/src/model-provider.ts`, `core/src/protocol.ts` (comment), `docs/02-core-protocol.md`, `core/test/dev-notes.test.ts`, `core/test/session-devnotes.test.ts`, `core/test/session-dev.test.ts`, `core/test/mcp-gateway.test.ts`, `core/test/gateway-sdk.test.ts`, `core/test/device-agent.test.ts`, `core/test/agent.test.ts` | T7.w.10f-h | `dev-notes/turns.json` |
| T7.w.8 | `core/src/learn/store.ts`, `core/src/session.ts`, `core/src/protocol.ts`, `docs/02-core-protocol.md`, `core/test/learn-store.test.ts`, `core/test/session-dev.test.ts`, `core/test/protocol.test.ts`, `ui/src/protocol/types.ts`, `ui/src/ui/DevPanel.tsx`, `ui/src/ui/strings.ts`, `ui/src/assistant/state.ts`, `ui/src/assistant/controller.ts`, `ui/src/**/*.test.ts` | 4b, 4c, T7.w.10 | `fast-path/rules.json` |

Parallel lanes: {3a, 4a, 5a, 6a} can start at once; 2a starts when T7.w.1 has
landed (both touch the router). 2b and 2c run in parallel after 2a. 4c runs in
parallel with the Core work after 4a. `session.ts` serializes 2d → 3b → 4b → 5b;
`App.tsx` serializes 4c → 5c; 4d waits for both `/health` changes (4b, 5b).
T7.w.7 has no task (deferred).

- [x] **T7.w.2a — `learning` config and ceilings.** zod schema for the `learning`
  block; `LEARNABLE_TOOLS` / `LEARNABLE_DOMAINS` / `NEVER_LEARNABLE_DOMAINS`;
  narrowing check; a compile function for learned token arrays on top of
  `compilePattern()`, sharing the matcher with static rules; the router.yaml block
  with generic words only; a docs/04 section. Acceptance: a value outside the
  ceiling fails startup with a clear message; a learned pattern compiles and
  matches like the equivalent static one; all existing router tests pass.
- [x] **T7.w.2b — Extractor.** Eligibility, steps 1-5, safety layers 1-3, signature,
  reject reasons; the target filter in `direct.ts`. Acceptance: the extractor
  tests in [Tests](#tests) pass; it never returns a pattern for a never-learnable
  domain, a deny word, a `device_class` from `confirm_inputs`, a switch without
  `outlet`, an area-only call, a call whose target is not in the text, or a
  confirm-level call.
- [x] **T7.w.2c — Rule store.** `rules.json` with lifecycle, counters, caps,
  quarantine, normalizer version, load-time re-validation, active snapshot.
  Acceptance: the store tests in [Tests](#tests); a write interrupted before the
  rename leaves the previous file intact.
- [x] **T7.w.2d — Router and session wiring.** `RouteDecision.source`; learned rules
  after static rules; per-turn gated-call capture across attempts; observation at
  settle, off the turn path; learned-rule outcome reporting and suspension.
  Acceptance: the router and session tests in [Tests](#tests); a static tier-0
  command still runs without a model and without added latency; three eligible
  turns of one phrasing produce one candidate and no active rule.
- [x] **T7.w.3a — Shared counted-notes helper and `turns.json`.** Move the
  observe/cap/write logic out of `DevNotes`; `tools.json` behaviour unchanged;
  optional `status` / `statusAt`; coalesced writes. Acceptance: existing
  `dev-notes.test.ts` passes unchanged; tests for each `turns.json` kind and for
  reopen-after-fixed; a privacy test feeds secret-looking arguments, text, entity
  names and error messages and asserts none of them reach either file.
- [x] **T7.w.3b — Recording turn notes.** `missing_capability` (gate and
  `McpGateway.call()`), `wandering`, `tool_error`, `rule_suspended`. Acceptance:
  session/gateway tests for each kind; `lastTurnId` set; a user denial is not a
  `tool_error`.
- [x] **T7.w.4a — Protocol: dev frames.** Types, parsing, `dev` feature, docs/02.
  Acceptance: parser tests (valid, invalid, unknown fields ignored); old frames
  unchanged.
- [x] **T7.w.4b — Core: Development listing and actions.** `dev_list`, `dev_action`,
  `dev_count` broadcast, `CORE_DEV_DEVICES` (+ `.env.example`), loopback-only
  `inbox.dev` in `/health`. Acceptance: `add_rule` from a listed device activates
  a candidate (re-validated) and the next matching utterance runs at tier 0;
  `add_rule` with `CORE_DEV_DEVICES` unset or from another device → `not_allowed`;
  `/health` from a non-loopback address has no `inbox`.
- [x] **T7.w.4c — UI Development panel.** As in [UI](#ui). Acceptance: controller
  tests for list, actions, badge and `canManage`; panel hidden without the `dev`
  feature; no `notify` or sound for development items.
- [x] **T7.w.4d — Tray counts.** As in [Tray](#tray). Acceptance: tray tests parse
  `inbox` (present, absent, malformed); menu items open `#dev` / `#notifications`;
  no balloon for development counts; no token read from `.env`.
- [x] **T7.w.5a — Notification store.** `raise` (with `key`, `renotify`),
  `resolve(source, key)`, `markRead` / `markUnread`, `delete`, `list`, the hard
  limit, quarantine. Acceptance: unit tests including the T11-B sequence (raise,
  renotify, read as acknowledgement, resolve) with a fake clock; items survive a
  restart; nothing is pruned silently.
- [x] **T7.w.5b — Notification frames.** `notifications` feature, list/action frames,
  `notification` / `notification_removed` broadcast, urgent `speak` to one
  session, loopback `inbox.notifications`. Acceptance: session tests for list,
  read, delete, a broadcast reaching two sockets, an urgent item spoken by one
  session only and not again after a reconnect; docs/02 updated.
- [x] **T7.w.5c — UI inbox.** Panel, badge, `#notifications`, urgent speech, phone
  `notify` for new items and for unread items not yet shown. Acceptance:
  controller tests (badge, read/delete, urgent spoken once, catch-up shows each
  item once).
- [x] **T7.w.5d — Android channels.** Notifications channel (no sound), urgent
  channel, per-item ids. Acceptance: manual on a phone: a test item appears while
  the app is in the background; two items show as two notifications; a
  confirmation still uses its own channel; dismissing does not delete the item.
- [x] **T7.w.6a — Built-in tools test gaps.** The two additions in
  [T7.w.6](#t7w6-built-in-tools-closed). Acceptance: the tests fail if `tools`,
  `mcpServers`, `settingSources` or the guard of `buildOneShotOptions()` is
  loosened, or if an unknown non-`mcp__` name is allowed.
- [x] **T7.w.9 — Learning cross-check (closes Y1).** The `<ad>` span must resolve to
  exactly one entity, and it must be the one entity the model's call targeted; name words
  are checked before device words. Acceptance: a device word plus a valid suffix that is a
  home name ("prizma", "lambada") never becomes a literal word; "tavan lambasını …" for a
  device "Tavan Lambası" stays learnable; a learned rule whose `<ad>` matches nothing or
  several entities falls back silently and counts one failure.
- **T7.w.10 — Fast-path hardening.** Durum: Bitti
  - [x] T7.w.10a — static tier-0 "aç" only on `light` and on `switch` with `device_class: outlet`
  - [x] T7.w.10b — never-learnable domains pinned by tests; deny name words match whole words, not substrings
  - [x] T7.w.10c — apostrophe in "yüz'de" ignored in number expressions
  - [x] T7.w.10d — relative timing in the "linear on long input" test
  - [x] T7.w.10e — UI: closing the memory panel abandons its request; a tray hash for the open panel is cleared; catch-up summary above three normal items
  - [x] T7.w.10f — unreadable notifications file reported (`notifications_unavailable`), "Bildirimler okunamadı" and a "!" bell badge; the file is never overwritten
  - [x] T7.w.10g — NotificationStore: items by id, no list copy per action, coalesced writes flushed on shutdown
  - [x] T7.w.10h — shutdown chain: every flush runs (`Promise.allSettled`), each failure logged, close budget 3 s (the flushes start even after a hanging close), forced exit after 5 s
  - [x] T7.w.10i — tier-0 `name_not_found` fallback (static or learned rule) → `unknown_name` turn note (one per spoken name, counted; HA alias hint)
  - [x] T7.w.10j — `tool_error` classes (`timeout`, `not_found`, `forbidden`, `unreachable`, `invalid_value`, else `error`); `unknown_tool` notes get `lastTurnId`
  - [x] T7.w.10k — a tool result of a cancelled turn is never a `tool_error`; `DevCountFrame` comment and docs/02 `welcome.features` example
- [x] **T7.w.8 — Remove and re-open learned rules (decision 4).** `remove_rule` (active →
  rejected) and `add_rule` on a suspended rule (re-validated → active), both limited to
  `CORE_DEV_DEVICES`; "Kaldır" / "Yeniden aç" in the panel. Acceptance: a removed rule leaves the
  snapshot only after the new file is on disk and is not suggested again; a re-opened rule runs
  again with its failure count reset; both answer `not_allowed` outside `CORE_DEV_DEVICES`;
  `open` is unchanged by active rules.

## Progress log

- 2026-11-07: design written (software-architect, after a Codex review of the
  same code). T7.w.1 in progress separately.
- 2026-11-07: T7.w.3a, T7.w.4a, T7.w.5a done (senior-code-reviewer 2 rounds, tester
  with mutation checks). T7.w.4a: malformed `dev_action` answers the existing
  `bad_request` (not a new `bad_frame`); `ui/src/assistant/state.ts` got no-op
  cases for `dev` / `dev_count` so the exhaustive reducer builds. T7.w.6a gap 2
  (unknown non-`mcp__` names) done; gap 1 blocked: `buildOneShotOptions()` lives
  in `index.ts`, which runs `main()` on import, so it cannot be tested without a
  source change (move it to its own module) — awaiting a decision.
- 2026-11-07: T7.w.2a done (senior-dev): `learning` block + ceilings in router-config.ts,
  shared capture for static and learned patterns, router.yaml block, docs/04 section.
  Narrowest readings: router.yaml `deny_name_words` is added to a code base list
  (`BASE_DENY_NAME_WORDS`), never replaces it; the normalizer version is
  `TEXT_NORMALIZER_VERSION` in router-config.ts (numbers.ts is outside the 2a-2d files).
- 2026-11-07: T7.w.2b done (senior-dev): `learn/extract.ts` (eligibility, steps 1-5,
  layers 1-3, signature) and the `targetFilter` in direct.ts (`resolvePlanTarget`,
  `directCallArgs`). Narrowest readings: the model's call must carry exactly one
  `domain` (the executor always passes one) and a `name`; a name span counts only
  if steps 3-5 also succeed for it (so "Lamba 2" + a brightness is learnable).
- 2026-11-07: T7.w.2c done (senior-dev): `learn/store.ts` (`observe`, `activate` = the
  candidate → active step for T7.w.4b, `reject`, `recordOutcome`, `list`, snapshot).
  Readings: a candidate whose normalizer differs at load goes back to observing (0);
  activation is a copy-write-swap, suspension applies in memory even if its write fails.
- 2026-11-07: T7.w.2d implemented (senior-dev): `RouteDecision.source` / `learnedId` / `text`,
  learned rules after static ones, per-turn gated-call capture (paired by tool use id),
  observation after every attempt settled, learned-rule outcomes and suspension; index.ts wiring.
  Review round 1 (senior-code-reviewer): fixed — a literal pattern word that is a name or
  area word of the home is refused (`name_word_in_pattern`; else a room name could land in
  rules.json); deny words match as a substring and the base list got English words; an
  unpairable tool result is logged once. Kept by choice: a normalizer change also resets
  `conflicts` of observing / candidate entries (they were counted on other text); built-in
  tool attempts the SDK guard denies before the Core gate are not seen by the learner (the
  learned action is still the one allowed call).
- 2026-11-07: Review round 2 (senior-code-reviewer) left findings open; stopped after two rounds
  for a decision. 2b back to [~]: a home name word can still reach rules.json as a literal
  (keyword-prefix exemption "lambader", compound/softened suffixes "odamızdaki"/"mutfağımızdaki",
  names only in `direct.area_aliases`). 2a back to [~]: `learning.keywords` accepts words with
  spaces / > 64 chars that the rules.json validator rejects (the whole file would be quarantined
  at the next start). 2d acceptance met (router + session tests); tester not run yet.
- 2026-11-07: Review round 3 (targeted, last; senior-dev fix, senior-code-reviewer, tester with
  mutation checks). Closed: device-word exemption only for a `keywords` word plus an inflection
  suffix (`DEVICE_WORD_SUFFIX`, "lambaderin" refused); name words compared by stem or 3+ letter
  prefix with k/ğ, t/d, p/b folded ("odamızdaki", "mutfağımızdaki"); `direct.area_aliases` names
  are name words; `learning.keywords` uses the rules.json rule (`LEARNED_KEYWORD`, single word
  ≤ 64 chars) and fails startup otherwise. 2a [x]. 2b stays [~]: one low residual awaits a
  decision — a real word that is a keyword plus a valid suffix ("prizma", "lambada") is still
  exempt even when it is a home name. npm test 1139/1139, lint, build clean.
- 2026-11-07: known residual after the third (last) review round, left open for
  a user decision: the device-word exemption runs before the name-word check, so
  a real word that is a device word plus a valid suffix ("prizma", "lambada")
  can still be stored as a literal even when it is also a home name. Option:
  check name words first (blocks more phrasings, e.g. "lambası" when a device is
  called "Tavan Lambası").
- 2026-11-07: T7.w.3b, T7.w.4b and the rest of T7.w.6a implemented (senior-dev); review
  and tester pending. Narrowest readings: `unknown_tool` notes come from the gateway and
  have no `lastTurnId` (it serves no turn; giving it one needs device-agent.ts /
  gateway-sdk.ts); model-path `tool_error` is always class `error`; `wander_calls` is a
  code default (5), not a router.yaml key; `bad_request` stays the malformed-frame code
  (docs/08 aligned); `dev_count` goes to every authenticated socket (docs/08 aligned with
  docs/02); `ignore` on a suspended rule answers `not_allowed` (the store rejects
  candidates only; store.ts is outside the 4b files); loopback for `/health` `inbox` also
  accepts `::ffff:127.0.0.1`. `buildOneShotOptions()` moved unchanged to `one-shot.ts`.
- 2026-11-07: T7.w.3b, T7.w.4b, T7.w.6a done (senior-code-reviewer 2 rounds, no critical or
  high finding; tester: core 1165/1165, lint, build, ui 336/336, 11 mutations killed).
  Round 1 fixed: an approving device name the rule file cannot store gets its own
  `not_allowed` message; the narrow readings for `builtin` (the SDK guard denies first),
  `wandering` (calls that reached the gate) and model-path `tool_error` are written in
  §T7.w.3. Open, for a decision: a suspended rule counts in `open` but no tab action can
  clear it (the UI offers "Yok say", the Core answers `not_allowed`) until decision 4 or a
  `reject()` for suspended rules in store.ts.
- 2026-11-07: T7.w.5b done (senior-dev; senior-code-reviewer 2 rounds, no critical or high
  finding; tester: core 1183/1183, ui 356/356, lint, build, 9 of 10 mutations killed, the
  10th an equivalent mutant). `NotificationCenter`
  in session.ts (beside `DevelopmentTab`): each session attaches itself for the broadcasts and
  reports its turns. Narrowest readings: `speak` on an urgent raise that is new or has
  `renotify` (a keyed update without it is not spoken again); the speaker is the socket with
  speech on (`speech_prefs` enabled) whose device had the latest turn, ties by that socket's
  own latest turn, then the newest socket; no such socket → nothing spoken. Frames carry the
  stored fields without the producer's `key`. `read` / `unread` idempotent without a
  broadcast; `delete` of a missing item → `unknown_item`. `NotificationCenter.flush()` runs in
  the shutdown chain. UI: frame types and parser only (`ui/src/protocol/types.ts`), no-op
  reducer cases in `ui/src/assistant/state.ts`. Also O1: `LearnedRuleStore.reject()` takes
  suspended rules too, so "Yok say" on a suspended rule rejects it and the badge drops; the
  open item above (suspended rule cannot be cleared) is closed. Active → rejected and
  re-activation stay out (decision 4).
  Review round 1 fixed: `NotificationCenter.flush()` on the center's chain in the shutdown
  chain; tie-breaker and closed-socket speaker tests; docs/02 states that an unreadable
  notifications file reads as an empty inbox / `unknown_item`. Left open (related findings): the
  store does not report `unavailable` to list/actions; `delete` of a missing item is
  `unknown_item` (5c should ignore it after a `notification_removed`); every action clones the
  list (needs a store API change); no server-level test of welcome-before-broadcast and the
  index.ts wiring.
- 2026-11-07: T7.w.5c done (senior-dev; code-reviewer 1 round, no critical or high finding; ui
  373/373, lint, build). "Bildirimler" panel (`NotificationsPanel.tsx`), a bell in the top bar
  with the unread count (only with `notifications`), `#notifications` opens it and is cleared;
  `NotificationsView` in state.ts (also outside the 5c file list: the reducer the 5b no-op cases
  were waiting for). Narrowest readings: the phone record is `shadow.notificationsShown`
  (`{id: raised}`), so each raise is shown once (a renotify shows again, marking unread does not);
  an item that arrives while the app is in front only counts as shown; read items count as
  shown; the catch-up is the first list after each `welcome` (oldest first, record cut to the
  listed items). Urgent `speak` uses the reply path (`speak` frame, native fallback) and waits
  until no turn, recording, confirmation or streamed answer is in the way; "Durdur", voice
  replies off and a reconnect drop what still waits. `unknown_item` for an item already removed
  by a broadcast is swallowed (L4). Delete asks first in the panel. Round 1 fixed: the speech
  queue no longer runs from inside `dispatch` (microtask), is dropped by Durdur / voice off, is
  not held by an empty streamed answer and wakes on a silent `final` (5 mutations killed).
  Platform: `notify(title, body, item?)`; the Android adapter calls the optional bridge method
  `notifyItem(id, title, body, urgent)` and falls back to `notify` on older shells.
- 2026-11-07: T7.w.5d code and unit tests done (senior-dev; code-reviewer 1 round, no finding;
  `gradlew testDebugUnitTest assembleDebug` green, 76 unit tests). **Manual phone check pending**
  (acceptance: a test item while the app is in the background, two items as two notifications, a
  confirmation on its own channel, dismissing does not delete). `Notifier.kt`: channels
  "Onay istekleri" (unchanged id), "Bildirimler" (default importance, no sound, no vibration) and
  "Acil bildirimler" (high); items are keyed by tag `item:<id>` with their own id 2, so no item
  replaces the confirmation (id 1, no tag) or another item. Bridge `notifyItem(id, title, body,
  urgent)` (trusted page only, id checked, lengths capped as `notify`). No new permission or
  dependency. docs/03 (bridge table) not updated: outside the 5c/5d files.
- 2026-11-07: T7.w.9 implemented (senior-dev; review and tester pending): cross-check — the
  model's call must name exactly one live-context entity (`model_target_unresolved`) and the
  `<ad>` span must resolve to it; name words before device words, the known residual (Y1) is
  closed. Narrowest readings: only a name word that equals a `learning.keywords` word is no name
  word (inflected forms of it are, unless listed); nested surviving spans → the widest is `<ad>`
  (was `name_ambiguous`), spans side by side stay ambiguous; "exactly one" is counted among the
  learnable domains the executor resolves in, not the whole live context. Run time unchanged
  (0 or several matches already fell back and counted); tests added. Protocol unchanged.
- 2026-11-07: T7.w.9 done (senior-code-reviewer 1 round, no critical or high finding; tester:
  core 1190/1190, lint, build, 9 of 11 mutations killed; the two survivors are the explicit
  `entity === target` checks, equivalent once the model's target is unique, kept as defense in
  depth). Left open (related findings): `name_ambiguous` also reports nested spans that all fail
  for another reason; the keywords exemption assumes `learning.keywords` holds generic words only.
- 2026-11-07: T7.w.10 implemented (senior-dev; review and tester pending). Narrowest readings:
  the turn-on filter is a code rule keyed on `intent__HassTurnOn` (`staticTurnOnTarget`, so
  "aç", "yak" and "çalıştır" share it; turn-off rules untouched); refused targets are resolved
  first (a name shared with a light stays ambiguous) and always fall back to the model, also
  with `on_tool_error: reply`; tiers.test.ts confirm-path tests moved to a turn-off rule on a
  lock. Deny words: word start plus softened stem, so compounds ("Bahçekapısı") are no longer
  caught by name. Apostrophe: only "yüz'de" is joined; `TEXT_NORMALIZER_VERSION` 1 → 2
  (observing / candidate entries restart at the next load, active rules stay). Timing test:
  best of 3 at n and 4n, ratio < 10.
- 2026-11-07: T7.w.10e done (senior-dev; code-reviewer 1 round, one medium finding fixed: a late
  error of a closed memory request no longer reaches the speech path; tester: ui 386/386, lint,
  build, 5 of 5 mutations killed). Closing the memory panel abandons its request (`memory_closed`,
  `staleIds`; a delete already sent stays done on the Core; the panel has no separate cancel
  button, closing is the cancel); a tray hash for the panel already open is cleared at once
  (`ui/trayHash.ts`); catch-up summary above three normal items, urgent ones separate and not
  spoken.
- 2026-11-07: T7.w.10a-d done (senior-code-reviewer 1 round, no critical or high finding; tester:
  core 1220/1220, lint, build, all 12 mutations killed). Tester strengthened the tiers.test.ts
  refusals to assert `target_refused` and made the timing test grow n until the small run takes
  ≥ 15 ms (no 1 ms floor); a test pins `TEXT_NORMALIZER_VERSION` 2. Left open (related findings):
  turn-off rules still unfiltered; static turn-on has no name check (an outlet named after a door
  is still switched on); a multi-word `deny_name_words` entry never matches.
- 2026-11-07: T7.w.8 implemented (senior-dev; review and tester pending). Decision 4 as
  recommended. Narrowest readings: one new action value `remove_rule`, no new frame or feature
  flag; `remove_rule` on a rejected rule (removed, or ignored earlier) answers the fresh list, on a
  candidate / suspended rule / note `not_allowed`, on an unlisted rule `unknown_item`; re-opening
  re-checks the ceilings and tokens like a load-time active rule, not the normalizer (active rules
  stay across a normalizer change); one optional `removedBy` field in rules.json (absent unless
  removed, so older files load unchanged; a re-open clears it); UI "Yeniden aç" is the existing
  `add_rule` button relabelled on suspended rules; the no-`canManage` hint also covers suspended
  and active rules.
- 2026-11-07: T7.w.8 done (senior-code-reviewer 1 round, no critical or high finding; tester:
  core 1239/1239, ui 388/388, lint, build, 6 of 6 mutations killed). Round 1 fixed: `remove()`
  refreshes `lastSeen`, so the discarded cap does not drop a just-removed rule first (an active
  rule is not observed, its `lastSeen` was stale). Left open (related findings): a re-open refused
  by router.yaml shows the generic `not_allowed` text, not the Core's reason; a new UI on an older
  Core answers "Kaldır" with `bad_request`; `.env.example` mentions only "Kuralı ekle".
- 2026-11-08: T7.w.10f-h implemented (senior-dev; review and tester pending). f: one new error
  code `notifications_unavailable` (protocol 1, no new frame or field) for `notifications_list` /
  `notification_action` while the file cannot be read or an invalid one cannot be moved aside;
  `raise` keeps `unavailable`, `resolve` rejects, `refresh()` keeps the last count; the UI flag is
  set only by that code, kept through later timeouts and cleared by the next `notifications`
  reply or a reconnect; a quarantined (moved-aside) file keeps the T7.w.5a empty start. g: Map by
  id + source/key index, `get()`, `resolve()` returns the removed item, `list(map)` copies once
  (the list reply itself stays, it is the protocol); coalesced writes 1 s (`coalesceMs` 0 = old
  behaviour), unref'd timer, flushed on shutdown; no pruning (the 5000 limit still only refuses
  keyless raises). h: `runShutdown` in shutdown.ts: the closes in the old order, each failure
  logged and the next still run, then usage log, learned rules, turn notes and notifications
  flushed together (`Promise.allSettled`), forced exit after 5 s; exit code 0 in both cases (a
  non-zero code makes run-core.ps1 and the tray restart the Core); the conversation log has no
  Core-level flush (each session flushes its lines in `server.close()`). Review fix: the closes
  get their own 3 s budget (`SHUTDOWN_CLOSE_BUDGET_MS`; still-closing steps logged, the rest
  skipped) so the flushes always start within the 5 s total, and the store's coalescing timer is
  injectable (`setTimer`) so its tests no longer sleep.
- 2026-11-08: T7.w.10f-h done (senior-code-reviewer 2 rounds, no critical or high finding;
  tester: core 1250/1250, ui 390/390, lint, build, 5 of 8 mutations killed, 2 equivalent, 1 needs
  a UI render test (T13)). Round 1 fixed: a hanging close step no longer keeps the flushes from
  running (3 s close budget); the coalescing tests use an injected timer. Left open (related
  findings): when the close budget runs out the device registry step is skipped, so continuity
  pointers are not written (no regression: nothing was flushed before); a timer-triggered write
  that fails is not rescheduled; `/health` `inbox.notifications` reads 0 while the file is
  unreadable; the UI "!" stays until the next `notifications` reply; a corrupt file that can be
  moved aside still starts as an empty inbox without telling the UI.
- 2026-11-08: T7.w.10i-k implemented (senior-dev; review and tester pending). Narrowest readings:
  i: new turn-note kind `unknown_name` (key: kind + normalized spoken name), recorded only when a
  tier-0 run (static or learned) falls back with `name_not_found`; the name stays in `turns.json`
  (the `dev` item has the fixed message, no protocol field); `name_ambiguous` and a
  `direct.on_tool_error: reply` answer are not noted. j: classes from the error text only
  (`classifyToolError`, table in §T7.w.3); `forbidden` is the permission class (not `denied`, which
  is the Core gate's user denial); the old `unavailable` becomes `unreachable` for new notes (old
  notes kept as stored); the model-path text comes from the SDK `tool_result` block via a 4th
  `onToolResult` argument (agent.ts, device-agent.ts); `unknown_tool` gets `lastTurnId` through
  `AttemptRequest.turnId` → `BoundGate.turnId` (persistent) and `GatewayGate.turnId` (legacy
  per-turn gate); gateway-sdk.ts needed no code change (it hands the gate object through). k: a
  tier-0 `isError` result after a cancel is not noted (the model path already checked the turn's
  abort); the gateway's cancelled / turn-over texts are never a tool error; `DevCountFrame` comment
  and the docs/02 `welcome.features` example match the Core.
- 2026-11-12: T7.w.10i-k done (senior-code-reviewer 1 round, no critical or high finding; tester:
  core 1269/1269, lint, build, 10 of 11 mutations killed, 1 equivalent). Round 1 fixed: `forbidden`
  is tried before `unreachable` (a `connect failed: … 401` is a permission error); bare HTTP codes
  count only with context (`status 502`, `HTTP 503`, `error 403`); typographic apostrophes in a
  spoken name become `'`. Left open (related findings): a late approval (`tooLate`) is labelled
  `timeout` though HA was never called; every JSON-RPC error from the gateway reads as
  `invalid_value`; `unknown_name` notes share the 500-note cap with rarer kinds; the `itemId` hash
  of an `unknown_name` note is unsalted; the UI has no Turkish label for `unknown_name`.
- 2026-12-12: T28.3 design written (software-architect, after a Codex review of the
  same code): `misunderstood` turn note from a fixed correction phrase, `input` and
  `cause` fields, own group in the Development tab. Not implemented.
- 2026-12-23: T75 built: results of learned-rule uses (`outcome.ts`, `results` in `rules.json`),
  hit rate and review suggestion in the Development tab. Not checked live.
- 2026-12-25: T37 built, off by default: PC phrasings as a second rule file of the same store
  (see "PC phrasings"). Not checked live.
