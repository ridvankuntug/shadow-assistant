# 16 - Current information: weather and web search

Status: design (T43.1 in the vault plan). T43.2 (weather) is built (code and tests,
2026-12-11); its live check with the user (W5) is open.
T43.3 (web search) is built (code and tests, 2026-12-12; on by default, user decision);
its live check with the Pi login (S1) and with the user (S4) is open.
Builds on the router and tier 0 ([`04-router.md`](04-router.md)), the Core MCP
gateway and built-in services (`core/src/mcp-gateway.ts`, the `shadow-device` and
`shadow-wake` precedents) and the write gate ([`14-intent-gate-and-confirmed-names.md`](14-intent-gate-and-confirmed-names.md)).
Nothing here or in the implementation may hold hosts, addresses, tokens or
entity ids of the user's home.

## Context

Shadow answers about the home but not about the world outside it. Two kinds of
request come up daily:

1. **Weather**: "hava nasıl", "dışarısı kaç derece", "yarın yağmur var mı",
   "hafta sonu hava nasıl olacak".
2. **Anything current** that no home service knows: news, opening hours, a
   score, a price. Today the system prompt says "internet erişimin yok"
   (`core/prompts/system.md`, Araçlar, last line).

User preference: a path that needs **no external API key** is preferred.

## Current state (what the design relies on)

- The model session has **no built-in tools**: `tools: []`, `disallowedTools:
  DENIED_BUILTIN_TOOLS` (which lists `WebFetch` and `WebSearch`) and a
  `canUseTool` guard that denies every tool that is not a Core gateway tool
  (`core/src/agent.ts` header and `DENIED_BUILTIN_TOOLS`; `gatewayToolGuard` in
  `core/src/gateway-sdk.ts`). One-shot background calls are locked down the same
  way (`core/src/one-shot.ts`).
- Core-internal tool services exist and are the pattern to follow:
  `shadow-device` (`deviceStateService` in `core/src/device-state.ts`: a
  `{kind: "local"}` gateway source plus a `ServiceDef` with every tool `read`)
  and `shadow-wake` (`core/src/pc/wake-tool.ts`, reserved name in
  `RESERVED_SERVICE_NAMES`, `core/src/services.ts`).
- A built-in service can have a **tier-0 rule**: `pc-wake` in `router.yaml`
  (`service: shadow-wake`, `tool: pc_wake`), run through the gateway's `call`
  from `core/src/session.ts` (`WakeRuleTool` in `core/src/router-config.ts`).
- Home Assistant is reached two ways: the HA MCP server (`services.yaml`,
  `home-assistant`; `homeassistant__call_action` is `confirm`) and a read-only
  **WebSocket** client (`core/src/ha-client.ts`, `READ_ONLY_COMMANDS` =
  notification subscription and repairs list only). There is no HA REST client
  in the Core today. `HA_URL` and `HA_CORE_TOKEN` come from `.env`.
- HA has the default Met.no weather integration: one entity of domain `weather`
  (in this home `weather.forecast_<home name>`). Its **state** is the current
  condition (`sunny`, `rainy`, …) with attributes `temperature`, `humidity`,
  `wind_speed`, `pressure`, units. The **forecast** is not an attribute any more;
  it comes from the service `weather.get_forecasts` (`type: daily | hourly`)
  with a response.
- Tier-0 sensor rules already answer "sıcaklık kaç" / "nem kaç" from
  `GetLiveContext` (`router.yaml`, `temperature-*`, `humidity-*`): these are the
  **home** readings and stay so.
- The SDK in use is `@anthropic-ai/claude-agent-sdk` 0.3.311 (CLI 2.1.311).

## Decisions

### D1. Weather source: the HA weather entity (Met.no), no key

The forecast already exists in HA, for the home's location, without a key. No
second weather provider, no key. The location is always the home; "İstanbul'da
hava nasıl" for another city is out of scope for T43.2 (the model says it only
knows the home's forecast; with T43.3 it can search).

### D2. Access path: a Core-internal read-only service `shadow-weather`

One new built-in service `shadow-weather` with **one tool `weather`**, level
`read`, made like `shadow-device` / `shadow-wake`. Its handler talks to HA's
**REST API** with `HA_URL` + `HA_CORE_TOKEN` and can make exactly two requests,
with the domain and service fixed in code:

- `GET  {HA_URL}/api/states/{entity}`: current condition.
- `POST {HA_URL}/api/services/weather/get_forecasts?return_response`
  with body `{"entity_id": "<entity>", "type": "daily" | "hourly"}`:
  the forecast (response: `service_response[<entity>].forecast[]`).

Alternatives considered:

| Option | Why not |
|---|---|
| Model calls `homeassistant__call_action` (`weather.get_forecasts`) | Level `confirm`: every weather question would show a confirm card. Lowering it to `read` would let the model call *any* HA action without asking. A per-argument exception (`confirm_inputs` can only raise) does not exist. |
| `GetLiveContext` / HA's `HassGetWeather` intent over MCP | Current state only, no forecast; depends on the entity being exposed to Assist; `HassGetWeather` is unclassified (= `confirm`) today. |
| Extend `ha-client.ts` `READ_ONLY_COMMANDS` with `call_service` limited to `weather.get_forecasts` | Breaks the client's simple invariant ("only these command types"); the connection belongs to the notification producer and is off when that producer is off; a WebSocket round trip adds reconnect states for a one-off read. |
| An external weather API (OpenWeather, …) | Needs a key; the HA entity already has the data. |

Consequences: the Core gains a tiny REST caller that can reach only two fixed
paths; the HA token is unchanged (a non-admin token can call services). The
caller follows the HA rules of `ha-client.ts`: logs and error texts never hold
the URL, the token or HA's error text (fixed Turkish texts plus a status code in
the log). A 401/403 answers "Home Assistant erişim anahtarını reddetti" and,
if it is simple to wire, reports to the shared `HA_CORE_TOKEN` auth gate
(`core/src/auth-gate.ts`); no retry loop inside a turn.

### D3. The entity id comes from `.env` (`HA_WEATHER_ENTITY`)

The entity id carries the home's name, so it is environment-specific and does
not go into `services.yaml`, code or tests (tests use `weather.test_home`).

- `HA_WEATHER_ENTITY=weather.<id>`; checked against `^weather\.[a-z0-9_]+$`
  (an invalid value turns the service off with one warning; the value is not
  logged).
- `shadow-weather` exists only when `HA_URL`, `HA_CORE_TOKEN` and
  `HA_WEATHER_ENTITY` are all set; otherwise one info line
  (`shadow-weather off: HA_WEATHER_ENTITY not set`) and the tool is not offered.
- No auto-discovery of "the only `weather.*` entity" in v1 (reversible: can be
  added later if the variable turns out to be a chore).

### D4. Tool contract

- Service `shadow-weather` (reserved name: `services.yaml` cannot declare it,
  as `shadow-pc` / `shadow-wake`), permission `read`, no `target_check`.
- Tool `weather`, `annotations.readOnlyHint: true`. Input:

  | Field | Type | Default | Meaning |
  |---|---|---|---|
  | `when` | `"now" \| "today" \| "tomorrow" \| "next_days" \| "next_hours"` | `now` | which part of the forecast |
  | `rain` | boolean | false | the question is about rain/snow: start the answer with yes/no |

- Output: a short **Turkish text** built in the Core (deterministic, not raw
  JSON), so the model can read it out almost as is and tier 0 can speak it
  directly. Description (Turkish) tells the model: outside weather for the home's
  location, Met.no via Home Assistant; the indoor temperature comes from the
  home sensors, not from this tool.
- Requests: `now` = state only; `today` / `tomorrow` / `next_days` = state +
  `daily`; `next_hours` = `hourly`. Timeout 8 s per request; no cache in v1
  (a question every few minutes at most; Met.no data in HA updates hourly).
- Days are chosen by the **local date** of each forecast `datetime` in the
  Core's time zone (the host's, as quiet hours and `dayStamp`; T54); entries in
  the past are skipped.

### D5. Answer format (spoken, short)

Rules: at most two sentences (three for `next_days`), whole degrees, words
instead of symbols (system prompt rule: "8 derece", "yüzde 70"), negative as
"eksi 3 derece". Precipitation from the forecast `precipitation` (mm): < 0.5 mm
counts as none, 0.5–2 mm "hafif yağış", otherwise "yaklaşık N milimetre".
Met.no gives no precipitation probability, so no percentages are invented.
Wind is mentioned only for condition `windy*` or wind ≥ 30 km/h.

Condition words (`condition` → Turkish): `sunny` güneşli, `clear-night` açık,
`partlycloudy` parçalı bulutlu, `cloudy` bulutlu, `fog` sisli, `rainy`
yağmurlu, `pouring` sağanak yağışlı, `lightning` gök gürültülü,
`lightning-rainy` gök gürültülü sağanak, `snowy` karlı, `snowy-rainy` karla
karışık yağmurlu, `hail` dolu, `windy` rüzgârlı, `windy-variant` rüzgârlı ve
bulutlu, `exceptional` olağan dışı; unknown → "hava durumu belirsiz".
"Rain" conditions for `rain: true`: `rainy`, `pouring`, `lightning-rainy`,
`snowy-rainy`, `snowy`, `hail`, or precipitation ≥ 0.5 mm.

Examples (exact wording is the implementer's, this is the shape):

- `now`: "Dışarıda 8 derece, parçalı bulutlu."
- `today`: "Bugün parçalı bulutlu, en yüksek 12, en düşük 5 derece. Yağış beklenmiyor."
- `tomorrow`: "Yarın yağmurlu, en yüksek 11, en düşük 6 derece; yaklaşık 4 milimetre yağış bekleniyor."
- `tomorrow`, `rain: true`: "Evet, yarın yağmur bekleniyor, yaklaşık 4 milimetre." /
  "Hayır, yarın yağış beklenmiyor; parçalı bulutlu, en yüksek 12 derece."
- `next_days` (next three days): "Cumartesi güneşli, 14 derece; pazar yağmurlu, 10 derece; pazartesi bulutlu, 9 derece."
- `next_hours` (next 12 hours): "Önümüzdeki saatlerde yağış beklenmiyor, 7 ile 10 derece arası." /
  "Saat 15 civarı yağmur başlıyor, 18'e kadar sürüyor."
- Entity `unavailable` / `unknown`, HA unreachable, timeout:
  "Hava durumu şu an alınamıyor." (`isError: true`).
- No forecast entry for the asked day: "Yarın için tahmin yok." (`isError: false`).

### D6. Routing: model path first, then tier 0 for a fixed set

- **Model path (always):** the tool is offered to every model tier; the system
  prompt gets one line (D7). Any wording works ("hafta sonu piknik yapılır mı",
  "şemsiye alayım mı").
- **Tier 0 (no model), for the most common fixed phrasings only**, as a
  separate step after the tool works, following the `pc-wake` precedent
  (`service: shadow-weather`, `tool: weather`, the rule carries the `when` /
  `rain` arguments, the tool's text is the reply). Patterns (to be tuned with
  the router's syntax and fillers):

  | Rule | Patterns (examples) | Args |
  |---|---|---|
  | `weather-now` | "hava nasıl", "hava durumu", "dışarısı nasıl", "dışarısı kaç derece", "dışarıda kaç derece", "hava kaç derece" | `when: now` |
  | `weather-today` | "bugün hava nasıl", "bugün hava nasıl olacak" | `when: today` |
  | `weather-tomorrow` | "yarın hava nasıl", "yarın hava nasıl olacak" | `when: tomorrow` |
  | `weather-rain` | "{bugün\|yarın} yağmur {var mı\|yağacak mı}", "yağmur yağacak mı" | `when: today\|tomorrow`, `rain: true` |

  Everything else (other days, "akşam", "hafta sonu", another city, "şemsiye")
  goes to the model. The weather rules sit **above** the `temperature-*` rules
  in `router.yaml`, so "dışarısı kaç derece" is not caught by
  `temperature-place` (`<ad> kaç derece`). "Sıcaklık kaç" stays the home sensor.
  On a tool error tier 0 follows `direct.on_tool_error` (fallback to the model).
  As built (T43.2): `weather-rain` is two rules, `weather-rain-today` (also
  "yağmur yağacak mı") and `weather-rain-tomorrow`; "bugünkü / yarınki hava
  durumu" and "bugün / yarın yağmur yağar mı" match too (`router.yaml`,
  docs/04). Without `HA_WEATHER_ENTITY` the rules fall back to the model.
- Tier 0 never runs a web search (T43.3).

### D7. System prompt (T43.2)

In `core/prompts/system.md`, Araçlar: add "dışarının hava durumu (evin konumu
için şu anki durum ve birkaç günlük tahmin)" to the tool list, and one rule:
"Dışarıdaki hava için hava durumu aracını kullan; evin içindeki sıcaklık ve nem
için ev sensörlerini kullan. Başka bir şehrin havasını bilmiyorsan bunu söyle."
The "internet erişimin yok" line stays until T43.3.

### D8. Web search (T43.3; built 2026-12-12, live check open)

**Finding: the SDK's `WebSearch` needs no separate key.** It is the Anthropic
API's server-side web search tool: it runs on Anthropic's side with the same
credentials as the model call (the machine's Claude login, or
`ANTHROPIC_API_KEY` if the operator sets one). Evidence in the installed SDK:

- `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`: `BUILTIN_TOOL_NAMES`
  includes `'WebSearch'` and `'WebFetch'`; no option or env variable for a
  search-provider key exists in the types.
- `sdk-tools.d.ts`: `WebSearchInput {query, allowed_domains?, blocked_domains?}`;
  `WebSearchOutput.results[]` carries `tool_use_id` and `searchCount` (results
  come back as server tool result blocks).
- `bridge.mjs`: the usage object has `server_tool_use: {web_search_requests,
  web_fetch_requests}` and the content block types include
  `web_search_tool_result` / `web_fetch_tool_result`, i.e. the Messages API
  server tool, billed through the same account.

Not verified (S1, morning, live): that a search works with the Pi's
subscription login (not only with an API key), and how it counts against the
plan's usage. With an API key the API lists web search at a per-search price
plus the tokens of the results. The code was built and tested against a faked
SDK only; no real search has run.

**Design (approved by the user 2026-12-12, built as `core/src/web-search.ts`):** a quarantined search.

- New built-in service `shadow-web`, one tool `web_search {query}`. Its handler
  runs a **separate one-shot query** (built like `buildOneShotOptions`, but
  with `tools: ["WebSearch"]`, a `canUseTool` that allows only `WebSearch`,
  no MCP servers, `maxTurns` 3, the fast model) whose only job is: search, then
  answer in at most three Turkish sentences with the source site names.
  The live session never sees raw pages; it gets the short summary.
- Why not just allow `WebSearch` in the live session: search results are
  untrusted text. In the live session they would sit next to the HA write tools
  (prompt injection: "ışıkları kapat"). The quarantine keeps them away from any
  tool; the summary is still treated as data (system prompt line) and the write
  gate (docs/14: a target the user did not name asks first) stays the backstop.
- `WebFetch` is **not** enabled: arbitrary URL fetch is a larger injection
  surface and a data-leak channel (anything can be put into a URL).
- Limits: a daily cap (default 30 searches, `CORE_WEB_SEARCH_DAILY`), at most
  2 calls per turn; the sub-query's usage is written to the usage log including
  `server_tool_use.web_search_requests` (today `usage-log.ts` does not record
  it).
- Permission level `read` (no confirm card); the query leaves the house, so the
  tool description says not to put personal data (names, addresses, device
  names) into queries.
- System prompt: replace "internet erişimin yok" with "güncel bilgi için web
  arama aracını kullan ve kaynağı söyle". That the answer is data and not an
  instruction is said once for all external text ([18](18-external-text.md)).
  As built: `system.md` carries the "on" line; with the tool off the Core swaps
  it back for the old "no internet" line at startup (`webSearchSystemPrompt`),
  so the prompt never promises a tool the session does not have.
- **On by default** (user decision 2026-12-12): no `CORE_WEB_SEARCH` = on;
  `CORE_WEB_SEARCH=off` (or `0` / `false` / `no`) turns it off.

If the subscription login turns out not to allow search, the design is the
same, but the operator has to set `ANTHROPIC_API_KEY` (the sub-query uses the
agent's environment); the key is **provided by the user**, never created or
read by an agent, and the code requires no new key variable. Until then an
authorization / unsupported-tool error of the sub-query makes the tool answer
"Web araması bu hesapla çalışmadı; bunun için bir API anahtarı gerekiyor."
(never a key or other secret).

As built (T43.3), beyond the design text:

- The sub-query's answer reaches the session only if a search actually ran
  (a successful `WebSearch` result or `server_tool_use.web_search_requests` > 0);
  otherwise the tool says it found nothing, so the model's own knowledge is
  never passed off as current information. Links are removed (site names
  only), the summary is cut at 800 characters and wrapped as external text
  (`<dis_veri kaynak="web">`, [18](18-external-text.md)). If the sub-query runs out of turns after it
  searched, its last text is still the answer.
- Searches per call: at most 2, enforced by the sub-query's guard (a model can
  ask for several searches in one message; `maxTurns` limits turns only).
- Daily cap: counted in memory per local day (a Core restart starts the count
  again). A call reserves its searches before it starts (never more than the
  day has left, so parallel calls cannot pass the cap) and gives back the ones
  it did not use (a failed run costs nothing). Per-turn cap: the gateway now
  hands the turn id to local tools (`LocalCallContext.turnId`); a call without a
  turn id only meets the daily cap. With less than 5 s left in the gateway
  call nothing is started.
- API-key answer: an error of a `WebSearch` call with authorization /
  unsupported wording, or a query-level error that names web search (or is
  `permission_error`); a bare 403 or "model not available" stays a plain
  failure.
- Remaining risk (accepted with the design): the query leaves the house
  without a confirmation. Untrusted text in the session (an HA entity name, a
  notification, an earlier summary) could steer the model into searching for
  a name or address; the tool description forbids personal data, but no code
  checks the query. The caps only slow this down.
- The sub-query has its own time limit (45 s, shorter if the gateway call's
  limit is closer). The Core log gets the status only, never the query or an
  error text.
- Usage log: the sub-query is one record (`services: ["shadow-web"]`,
  `tools: ["web_search"]`, the turn's id, `webSearchRequests`).

### Failure modes (weather)

| Case | Behaviour |
|---|---|
| `HA_WEATHER_ENTITY` missing or invalid | Service off, one log line, tool not offered; the model says it has no weather source. |
| HA down / timeout (8 s) | "Hava durumu şu an alınamıyor." `isError: true`; tier 0 falls back per `on_tool_error`. |
| 401/403 | Fixed text about the key; auth gate notified (if wired). |
| HA version without `?return_response` on REST | Forecast requests fail with 400; `now` still works. Verified in W1 before the rest is built. |
| Forecast list empty / no entry for the day | "Yarın için tahmin yok." |
| Entity state `unavailable` | "Hava durumu şu an alınamıyor." |

## Test strategy (T43.2)

- `core/test/weather.test.ts` (new), with an injected `fetch` and clock:
  - only the two allowed requests are made (method, path, query, body,
    `Authorization: Bearer`), for each `when`; an entity id that does not match
    the regex makes no request;
  - parsing of a recorded-shape state and `get_forecasts` response (sample
    JSON in the test, generic entity id);
  - day selection under `TZ=Europe/Istanbul` with fixed instants (same approach
    as `timezone.test.ts`), including late-evening "yarın";
  - formatter: each condition word, negative degrees, rounding, precipitation
    thresholds, `rain: true` yes/no, `next_days` weekday names, `next_hours`
    rain start/end;
  - error texts never contain the URL, the token or HA's body.
- Service wiring: present only with all three variables; `services.yaml` cannot
  declare `shadow-weather` (services test); level `read`.
- Tier 0 (W4): `router-tier0.test.ts` / `router-matcher.test.ts` cases for each
  pattern, the "dışarısı kaç derece" vs `temperature-place` order, and that
  "sıcaklık kaç" still hits `temperature-home`; a session test (like
  `session-wake.test.ts`) for the direct call through the gateway and the
  fallback on error.
- Manual (W5, morning, with the user): "hava nasıl", "yarın yağmur var mı",
  "hafta sonu hava nasıl", "dışarısı kaç derece" by voice on the phone; answers
  checked against the HA weather card.

## Kullanıcı kararı gerekebilir (decisions for the user)

Each item has a reversible default so that implementation can go ahead.

1. **Entity id in `.env`** (`HA_WEATHER_ENTITY`), not committed and not
   auto-discovered. Default: `.env`. The user (or deploy) sets it on the Pi
   before the morning check.
2. **Tier 0 for the fixed weather phrasings** (D6). Default: on, as the last
   build step (W4); the model path works without it.
3. **Rain threshold** 0.5 mm for "yağmur var"; **wind** mentioned from 30 km/h.
   Default: as written.
4. **Other cities**: not answered in T43.2 (home location only). Default: say so.
5. **Web search at all (T43.3).** Decided by the user (2026-12-12): built and
   **on by default**; `CORE_WEB_SEARCH=off` turns it off. No API key is created
   or required by the code.
6. **Web search permission level**: `read` with a daily cap of 30. Alternative:
   `confirm` on every search. Decided (2026-12-12): `read` + cap.
7. **`WebFetch`**: not enabled. Decided (2026-12-12): off.

## Not verified (check before the step that uses it)

- HA REST `POST /api/services/weather/get_forecasts?return_response` on the
  installed HA version (W1, first thing, with `curl` on the Pi by the user or a
  test call from the Core; no token is put into the repo or logs).
- Which forecast fields Met.no fills in this HA version (`templow`,
  `precipitation`, `wind_speed` units); the formatter skips a missing field.
- `WebSearch` with the subscription login; how searches count (T43.3 S1, live, morning).
- That the CLI reports `server_tool_use.web_search_requests` in the sub-query's
  `result` usage (S1); the search count falls back to successful `WebSearch`
  results.
- The exact error text of a login that may not search (S1); the API-key answer
  matches authorization / unsupported-tool wording (`needsApiKey`).
- That the CLI asks `canUseTool` before every `WebSearch` (S1): the per-call cap
  of 2 lives in that guard (`permissionMode: "default"`, no `allowedTools`, no
  settings sources). If the CLI ran `WebSearch` without asking, a call could
  search more often; the extra searches are still charged to the day afterwards.

## Related findings (not in scope, need approval)

- If the weather entity is exposed to Assist, `GetLiveContext` lists it with a
  `temperature` attribute. Whether the tier-0 `temperature-*` rules can then pick
  the outdoor value as "ev sıcaklığı" was not checked (`core/src/direct.ts`
  sensor selection).
- HA's `HassGetWeather` / any weather MCP tool stays unclassified (`confirm`) in
  `services.yaml`; with `shadow-weather` it is not needed, so it is not
  classified.
- `usage-log.ts` did not record `server_tool_use`; done in T43.3 (`webSearchRequests`).

## Implementation tasks

Boxes: `[ ]` not started, `[~]` started, `[x]` done. **Files** lists what a task
may touch. W* belong to vault plan task T43.2, S* to T43.3.

| Task | Files | After | Data |
|---|---|---|---|
| W1 | `core/src/weather.ts` (new: REST caller, parsing, formatter), `core/test/weather.test.ts` (new) | – | – |
| W2 | `core/src/weather-tool.ts` (new: `weather` local tool, `shadow-weather` source + `ServiceDef`), `core/src/services.ts` (reserved name, kind), `core/src/index.ts` (wiring), `.env.example` (`HA_WEATHER_ENTITY`), `core/test/weather.test.ts`, `core/test/services.test.ts` | W1 | – |
| W3 | `core/prompts/system.md`, `docs/05-deploy.md` (env variable) | W2 | – |
| W4 | `router.yaml`, `core/src/router-config.ts` (`shadow-weather` rule tool + args), `core/src/session.ts` (direct call, as `shadow-wake`), `docs/04-router.md`, `core/test/router-tier0.test.ts`, `core/test/router-matcher.test.ts`, `core/test/session-weather.test.ts` (new) | W2 | – |
| W5 | this doc (results) | W3, W4 | – |
| S1–S4 | `core/src/web-search.ts` (new), `core/src/agent.ts` / `one-shot.ts` (options), `core/src/usage-log.ts`, `core/src/services.ts`, `core/src/index.ts`, `core/prompts/system.md`, `.env.example`, tests; as built also `core/src/router.ts` (`UsageRecord.webSearchRequests`), `core/src/mcp-gateway.ts` (`LocalCallContext.turnId`), `deploy/linux/core.env.example` | user approval (2026-12-12) | `usage/*` |

- **T43.2 — Weather (no key)** — Durum: Başlandı
  - [x] W1 — REST caller + parser + Turkish formatter. First verify `?return_response` on the live HA (Not verified list). Acceptance: `weather.test.ts` green; only the two fixed requests are possible; no URL/token in any text. — code and tests done (`core/src/weather.ts`); `?return_response` not checked on the live HA (no access at night): stays in *Not verified*, checked in W5.
  - [x] W2 — `shadow-weather` service and `weather` tool (level `read`), wired only with `HA_URL` + `HA_CORE_TOKEN` + `HA_WEATHER_ENTITY`. Acceptance: tool listed for the model, no confirm card; service absent with one info line when the variable is missing; `services.yaml` cannot declare the name. — `core/src/weather-tool.ts`, wired in `index.ts` with the shared HA auth gate.
  - [x] W3 — System prompt line (D7) and deploy doc. Acceptance: model uses `weather` for outside weather and the sensors for inside (manual, W5). — prompt line and `HA_WEATHER_ENTITY` in `docs/05-deploy.md` done; the model behaviour itself is checked in W5.
  - [x] W4 — Tier-0 rules (D6). Acceptance: the patterns in D6 answer without a model; "sıcaklık kaç" still hits `temperature-home`; tool error falls back to the model. — five `weather-*` rules in `router.yaml` (rain split into today / tomorrow), `runWeatherDirectPlan`; tests in `router-matcher`, `router-tier0`, `session-weather`.
  - [ ] W5 — Morning check with the user (Test strategy, Manual). Acceptance: four voice questions answered correctly against the HA weather card; result written here.
- **T43.3 — Web search** — Durum: Başlandı
  - [ ] S1 — Verify `WebSearch` with the Pi's login in an isolated one-shot test; record how it counts. — canlı deneme sabah (no real search ran at night; see *Not verified*).
  - [x] S2 — `shadow-web` service, `web_search` tool running the quarantined sub-query; daily cap, per-turn cap; behind `CORE_WEB_SEARCH`. — `core/src/web-search.ts`, `buildWebSearchOptions` in `one-shot.ts`; on by default (user decision); tested with a faked SDK (`core/test/web-search.test.ts`).
  - [x] S3 — Usage log records `server_tool_use`; system prompt line replaced. — `webSearchRequests` in the usage record; the old line comes back while the tool is off.
  - [ ] S4 — Manual check with the user (a news question, an opening-hours question, an injection probe page). — canlı deneme sabah.
