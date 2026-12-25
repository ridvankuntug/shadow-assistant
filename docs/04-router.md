# Router: execution tiers, escalation and usage records

The Core sends each user turn to the cheapest tier that can handle it. It moves
to a higher tier only when the lower one cannot do the job.

| Tier | Who answers | Used for |
|---|---|---|
| 0 | nobody (no model) | Common Turkish home commands matched by a pattern in [`router.yaml`](../router.yaml): lights and switches on/off, light brightness, temperature and humidity questions. |
| 1 | `CORE_MODEL_TIER1` (default `haiku`) | Every request no rule claims: short chat, simple questions, one tool call. |
| 2 | `CORE_MODEL_TIER2` → `CORE_MODEL` → `sonnet` | Escalations from tier 1, requests longer than `tier1.max_words`, tier-2 rules (compare, summarise …). |
| 3 | `CORE_MODEL_TIER3` (default `opus`) | Only explicit planning / deep-analysis requests matched by a tier-3 rule. |

`CORE_ROUTER=off` turns routing off: every turn runs on the tier-2 model, as
before T7. Code: [`router.ts`](../core/src/router.ts) (decision),
[`router-config.ts`](../core/src/router-config.ts) (file, validation, patterns),
[`turkish.ts`](../core/src/turkish.ts) (normalization),
[`direct.ts`](../core/src/direct.ts) + [`live-context.ts`](../core/src/live-context.ts)
(tier 0), [`mcp-direct.ts`](../core/src/mcp-direct.ts) (MCP client),
[`session.ts`](../core/src/session.ts) (execution),
[`usage-log.ts`](../core/src/usage-log.ts).

## router.yaml

The file is committed, so it holds no real room or device names. Patterns use
the `<ad>` placeholder; the Core resolves it against the entities Home Assistant
exposes when the request comes in. The file is validated with zod at startup.
An invalid file stops the Core with a list of problems, each with its path, for
example `rules.2.domains: required for switch rules`.
`SHADOW_ROUTER_FILE` points to another file.

```yaml
version: 1
fillers: [lütfen, …]          # whole words dropped before matching
groups:                       # named alternative lists, used as {@name} in patterns
  light-up: [yak, yakar mısın, yakmayı dener misin, …]
tier1: { max_words: 30, services: [..] }   # services: optional MCP allowlist per tier
tier2: { services: [..] }
tier3: { services: [..] }
escalation: { enabled: true }
direct:
  enabled: true
  on_tool_error: fallback     # fallback | reply
  max_name_words: 4
  stop_names: [şunu, ışığı, …] # captured "names" that never mean a device
  name_stop_words: [ve, sonra, mı, …]  # a captured name holding one of these does not match
  area_aliases:               # place names that mean the same; tried when a name is not found
    - [salon, oturma odası]
  max_items: 4                # sensors per answer
  messages: { not_found, ambiguous, unavailable, failed, declined, read_only }
rules:
  - id: light-on              # kebab-case, unique
    tier: 0                   # 0 | 1 | 2 | 3
    patterns: ["<ad> {@light-word} {@open|@light-up}"]
    # tier 0 only:
    service: home-assistant   # services.yaml MCP service
    tool: intent__HassTurnOn  # intent__HassTurnOn | intent__HassTurnOff | light__HassLightSet | homeassistant__GetLiveContext
    domains: [light, switch]  # switch rules: entity domains that may be touched
    keywords: [ışık, lamba]   # switch rules: device words allowed after the name
    sensor: temperature       # GetLiveContext rules: temperature | humidity
    default_name: ev          # sensor rules without <ad>: preferred sensor name/area
    permission: confirm       # optional; can only RAISE the services.yaml level
    reply: "Tamam, {ad} ışığı açıldı."     # {ad}; light-set also {seviye}, sensors also {deger}
    reply_many: "Sıcaklıklar: {liste}."    # sensors, several readings
```

Rules with tier 1 to 3 only take `id`, `tier` and `patterns`. They force a model
tier: tier 3 rules are the only way to reach Opus, and tier 2 rules skip a tier-1
attempt that would probably escalate anyway.

### Pattern syntax

A pattern describes the whole utterance. Rules are tried in file order and the
first match wins.

| Token | Meaning |
|---|---|
| `word` | literal word |
| `word*` | word prefix (`analiz*` matches `analizi`, `analizini`) |
| `{a\|b c}` | alternatives; one may have several words; `{a\|}` = optional |
| `{@name}` | the list `groups.name`; mixes with literals and other groups (`{@open\|@light-up\|}`) |
| `<ad>` | the device or place name, 1 to `max_name_words` words (one per pattern) |
| `<hedef>` | a PC target, captured like `<ad>`; only in `pc_open` rules, and the pattern matches only when the name is the label or an alias of exactly one app / site row of the PC permission list (on or off; see "PC rules" below) |
| `<sayi>` | a number of 1 to 3 digits; only in `light__HassLightSet` rules and the `pc_volume` `op: set` rule (T77), where values over 100 do not match |
| `*` | any number of words, including none |

Before matching, both the text and the patterns are normalized:

- lower-cased with Turkish rules (`İ`→`i`, `I`→`ı`);
- an apostrophe suffix is dropped (`Salon'u`, `Mutfak’taki`, `50'ye` → `salon`, `mutfak`, `50`),
  except in `yüz'de`, a speech-to-text spelling of `yüzde` (the apostrophe is ignored:
  `yüz'de elli` → `yüzde elli` → `yüzde 50`);
- a percent sign becomes the spoken word (`%50`, `50%` → `yüzde 50`);
- other punctuation becomes a space, and repeated whitespace collapses to one space;
- filler words are removed;
- Turkish letters are folded to ASCII for comparison (`isigini ac` = `ışığını aç`).

When the text matches no rule as said, it is tried once more with Turkish
number words 0..100 as digits ([`numbers.ts`](../core/src/numbers.ts), T7.w.1):
"yüzde elli", "yüzde elliye", "yüz de elli" (a speech-to-text slip) → `yüzde 50`;
"yüzde yüz", "yüzlü yap" → `yüzde 100`. Words that are also ordinary words
("yüz" = face, "altı", "yedi", "yüzlü" = -faced) are converted only after
"yüzde" or before a level verb of the light-level rule (yap · ayarla · getir ·
olarak and their polite forms), so "yüzünü yıka" or "güler yüzlü" never become
a number; the article "bir" and the pronouns "ona / onu / onda / ondan" only
after "yüzde" ("onu yap", "ışığını bir yap" go to the model). Text that matched before
is routed exactly as before; the converted form is used for matching only and
a captured `<ad>` keeps the words as said ("oda iki", not "oda 2").

Folding maps exactly one character to one character, so the captured `<ad>` is
cut from the unfolded text and keeps its Turkish letters. The Core can then say
the name back as the user said it ("yatak odası").

### Shipped tier-0 patterns

| Rule | Example utterances | Tool |
|---|---|---|
| `light-on` / `light-off` | "<ad> ışığını / ışığı / lambasını / ışıklarını aç · yak · açar mısın · yakabilir misin · yakmayı dener misin", "… kapat · söndür · kapatır mısın · söndürür müsün"; also verb first ("yak salonun ışığını") and name last ("ışığı kapat oturma odasının") | `intent__HassTurnOn` / `Off` |
| `light-level` | "<ad> ışığını %50 yap", "<ad> ışığın seviyesini yüzde 30'a ayarla", "ışığın seviyesini %50 yap <ad>" (yap · ayarla · getir, polite forms too) | `light__HassLightSet` (`brightness`, lights only) |
| `device-on` / `device-off` | "<ad>'ı aç", "<ad>u kapat", "<ad>i çalıştır", "<ad> durdur" | `intent__HassTurnOn` / `Off` |
| `clock-time` | "(şu an) saat kaç (oldu)", "saat şu an kaç", "(bana) saati söyle · söyler misin" | none: the Core's clock (`shadow-clock` `clock`, `ask: time`) |
| `clock-weekday` | "(bugün) günlerden ne", "bugün hangi gün", "hangi gündeyiz" | none (`ask: weekday`) |
| `clock-date` | "(bugün) ayın kaçı", "bugün tarih ne · kaç", "tarih ne", "bugünün tarihi (ne)", "hangi tarihteyiz" | none (`ask: date`) |
| `weather-now` | "hava nasıl", "hava durumu", "dışarısı nasıl", "dışarısı / dışarıda / hava kaç derece" | `shadow-weather` `weather` (`when: now`) |
| `weather-today` / `weather-tomorrow` | "bugün / yarın hava nasıl (olacak)", "bugünkü / yarınki hava durumu" | `shadow-weather` `weather` (`when: today` / `tomorrow`) |
| `weather-rain-today` / `weather-rain-tomorrow` | "bugün / yarın yağmur var mı · yağacak mı · yağar mı", "bugün / yarın yağış var mı · olacak mı", "yağmur yağacak mı" / "yağmur var mı" / "yağış var mı · olacak mı" (= bugün) | `shadow-weather` `weather` (`rain: true`) |
| `temperature-home` | "evde sıcaklık kaç", "ev sıcaklığı nedir", "sıcaklık ne kadar" | `homeassistant__GetLiveContext` |
| `temperature-place` | "<ad> sıcaklığı kaç", "<ad>da sıcaklık kaç", "<ad> kaç derece" | `homeassistant__GetLiveContext` |
| `humidity-home` / `humidity-place` | "nem ne kadar", "evde nem kaç", "<ad> nemi kaç" | `homeassistant__GetLiveContext` |
| `pc-lock` | "bilgisayarı / ekranı / PC'yi kilitle", "ekranı kilitler misin" | `shadow-pc` `pc_lock` |
| `pc-media-pause` / `pc-media-play` / `pc-media-next` / `pc-media-previous` | "duraklat", "müziği / şarkıyı / videoyu durdur · duraklat", "müziği / müzik kapat · durdur", "müziğe / şarkıya devam et", "müziği devam ettir · oynat", "(bana) müziği / müzik / şarkıyı (tekrar) aç · başlat · çalıştır", "(bir) sonraki şarkı / parça", "şarkıyı geç", "önceki şarkı / parça (dön)" | `shadow-pc` `pc_media` (`op` fixed per rule) |
| `pc-volume-set` | "sesi / ses düzeyini (yüzde) <sayi> yap · ayarla" | `shadow-pc` `pc_volume` `set` (`percent` from `<sayi>`) |
| `pc-volume-down` / `pc-volume-up` | "sesi (biraz) kıs · azalt · düşür", "sesi (biraz) aç · artır · yükselt" | `shadow-pc` `pc_volume` `down` / `up` (asks every time, ±10) |
| `pc-mute` / `pc-unmute` | "sesi kapat", "(bilgisayarı) sessize al" / "sesi geri · tekrar aç", "sessizden çıkar" | `shadow-pc` `pc_volume` `mute` / `unmute` |
| `pc-game-mode-on` / `pc-game-mode-off` | "oyun modunu aç · başlat", "oyun moduna geç" / "oyun modunu kapat", "oyun modundan çık" and close forms (T91) | `shadow-pc` `pc_game_mode_on` / `pc_game_mode_off` |
| `pc-sleep` / `pc-shutdown` / `pc-restart` | "bilgisayarı uyut · uyku moduna al", "bilgisayarı kapat · kapatır mısın", "bilgisayarı yeniden başlat · resetle" | `shadow-pc` `pc_sleep` / `pc_shutdown` / `pc_restart` (ask every time) |
| `pc-wake` | "bilgisayarı / PC'yi aç · açar mısın" | `shadow-wake` `pc_wake` ("Bilgisayar zaten açık." while it is on) |
| `pc-focus` | "<hedef> öne getir · öne al · ön plana getir · ön plana al · öne çıkar", "<hedef> penceresini öne getir", with "bilgisayarda" too (T92; only an app with an "öne getir" row) | `shadow-pc` `pc_focus_app` |
| `pc-open` | "<hedef> aç · başlat · çalıştır", "bilgisayarda <hedef> aç" (only a target with a row) | `shadow-pc` `pc_open_app` / `pc_open_site` / `pc_play_game` |

These go to a model on purpose:

- Questions about the past ("ışığı ne zaman açtım") do not match, because the
  patterns are anchored and need the imperative.
- References with no name ("kapat şunu", "şunu kapat", "ışığı aç") do not match
  or hit `stop_names`.
- Negative commands ("salon ışığını açma") and several sentences in one turn
  ("Salonun ışığını yak. Sonra …") do not match: a pattern is the whole
  utterance. A capture that holds a `name_stop_words` word ("ışığı kapat ve
  mutfağı aç") is not a name.
- A level over 100 ("150'ye", usually a mis-heard "%50'ye") does not match.
- Relative level changes do not match: "yüzde 10 yükselt" means +10, not 10,
  and the dative that would mark a target ("%30'a indir") is dropped during
  normalization, so `set-to` holds absolute verbs only (yap · ayarla · getir).
  yükselt · artır · indir · düşür · azalt · çıkar · çek go to the model.
- A negative level ("-20", "%-20") does not match: the sign is kept as the
  word "eksi".
- Texts longer than 200 characters (after normalization) never match a tier-0
  rule; they are not a short home command.
- State questions ("<ad> açık mı") are not tier 0 in v1.
- Locks, covers, alarms and other domains outside a rule's `domains` are never
  handled at tier 0.

## Tier 0: direct calls without a model

1. The session gets a plan from the router: rule, service, tool and the captured
   name.
2. **Live context (read).** The session calls `homeassistant__GetLiveContext`
   through the direct MCP client, which uses the same
   `${HA_URL}/mcp_server/sse` endpoint and `Bearer HA_CORE_TOKEN` as the Agent
   SDK (`/api/mcp` is not used). The result is a JSON line with a YAML entity
   list, parsed by `parseLiveContext`.
3. **Switch rules: name resolution.** The spoken name is matched against the
   exposed entities of the rule's `domains`. Its last word may carry a case
   suffix without an apostrophe (accusative `salonu`, `lambayı`, `odasını`;
   genitive `salonun`; locative `salonda`, `odasında`, `salondaki`; softening
   `mutfağı` → `mutfak`), so several stem candidates are compared. Each entity
   gets a score:
   - 3: a name or alias equals the spoken name;
   - 2: a name starts with the spoken name and continues only with keywords or
     numbers ("yatak odası" → "Yatak Odası Işık", "… Işık 1");
   - 1: keyword rules only, the entity's area equals the spoken name.

   Exactly one entity must hold the best score. Otherwise the request counts as
   *not found* or *ambiguous*. When nothing at all matches, the name's
   synonyms from `direct.area_aliases` are tried in turn ("salon" →
   "oturma odası"); an ambiguous name is never replaced by a synonym. Home
   Assistant's live context lists area names but not area aliases, so the
   synonyms live in `router.yaml` (generic Turkish words only; a home's own
   names belong in HA). The intent is then called with the entity's real
   name and its domain, `{name, domain: [<domain>]}`; `light-level` adds
   `brightness` (0 to 100). Passing the domain keeps
   `confirm_inputs: domain: [lock, …]` effective even for name-based calls.
   **Turn-on and turn-off rules** (`intent__HassTurnOn` / `intent__HassTurnOff`:
   "aç", "yak", "çalıştır", "kapat", "söndür") then check the one resolved
   entity in code (`staticSwitchTargetFilter`; turn-on T7.w.10, turn-off
   T7.w.12): only a `light`, or a `switch` with `device_class: outlet` (a plug),
   is called, and only when no word of its name, alias or area is a deny name
   word (the same check as learned rules: `BASE_DENY_NAME_WORDS` plus
   `learning.deny_name_words`, also with learning off; a plug named "Kapı
   rölesi" or a light in the area "Garaj" is refused). A switch without a
   device class (it may drive a door relay, a pump or a fridge plug), any other
   switch class, a `fan` and a lock are resolved but refused: nothing is called
   and the turn goes to the model (`target_refused`, always a fallback,
   whatever `on_tool_error` says). The rule's `domains` cannot widen this;
   listing `switch` and `fan` only keeps a name shared with a light ambiguous.
   **Light-level rules** (`light__HassLightSet`, T7.w.13) check only the deny
   name words (`staticDenyNameFilter`, the same list, also with learning off):
   "garaj lambasını yüzde 50 yap" goes to the model like "garaj lambasını aç"
   (`target_refused`). The domain boundary is the rule's `domains` (lights).
4. **Sensor rules.** Numeric `device_class: temperature|humidity` sensors (and
   `climate` current values) are filtered:
   - by the spoken name (area, label or name words);
   - else by `default_name`, if any sensor matches it;
   - else all sensors are used.

   Readings with the same label are merged. The answer uses words, not unit
   symbols ("21,5 derece", "yüzde 48"). The parser does not need a model; if
   the context cannot be parsed, the request is treated as a failed call (see
   below).
5. **Permission gate.** Every call, the read included, goes through the same
   gate as the model's tool calls:
   - the services.yaml level applies (read / write / confirm);
   - `confirm_inputs` applies;
   - a rule's `permission` can only raise the level;
   - with `CORE_READ_ONLY=1`, everything except reads is denied;
   - `confirm` opens the normal confirmation (button, voice or timeout).

   The client sees the usual `tool` (started/done/denied/error) and
   `confirm_request` frames.

   **Write gate** ([14](14-intent-gate-and-confirmed-names.md)). For a
   service with `target_check: true` in services.yaml (Home Assistant), every
   `write` or `confirm` call, from tier 0 or from a model, also passes the
   write gate in `Session.authorize`. It can only raise a call to `confirm`,
   never lower or deny one, and runs after every other rule above. A turn whose
   raw text is a question (`isQuestionTurn`: "hangi", "açık mı", a trailing
   `?`, but not polite requests like "kapatır mısın") raises every such call,
   tier 0 included: a tier-0 rule that matches a question opens the same
   confirm card instead of falling back. Otherwise a model call's target
   (`name`, `area`, `floor`) must come from the user's last three utterances
   of the session (word match with suffix stripping, or an HA alias of the
   same entity, checked against one live-context read per turn); an unknown
   target asks. Tier-0 calls carry the hint that their target came from the
   spoken name, so clear commands get no text check, no extra HA read and no
   card. The card text says why it asks ("Soru sordun; yine de yapılsın mı?",
   "Bu cihazın adını söylemedin."); the `tool_call` log reason ends in
   `+gate:question_turn` or `+gate:unknown_target`, and such a call is never
   a learning observation.
6. **Answer.** The reply template is filled in and sent as one
   `assistant_delta` plus `assistant_done`. The turn is written to the
   conversation log (`route`, `tool_call`, `permission`, `tool_result`,
   `assistant`, `usage`).

The model never sees tier-0 exchanges, so the Core tells it afterwards. Each
exchange is a record `Kullanıcı: … / Shadow: …` between `<bilgi>` and
`</bilgi>` lines (`wrapDirectNotes` in `agent.ts`); `system.md` tells the model
not to answer these records and to answer the request after them. That way
"salon ışığını aç" followed by "şimdi kapat" still has its context.

- Persistent mode (default, see [07](07-speed.md#a1-persistent-per-device-agent-session)):
  when the device's model session is running, the record is appended to the
  conversation at once without a model call (`ProviderSession.appendNote`, SDK
  `shouldQuery: false`). It then survives reconnects.
- Otherwise (`CORE_AGENT_PERSISTENT=off`, no session running, or the note was
  refused) the session keeps the last five records and puts them in front of
  the next model prompt.

### Failures

| Situation | Behaviour |
|---|---|
| name not found / ambiguous, sensor not found, HA tool error, unparseable context | `on_tool_error: fallback` (default): the turn moves to tier 1, and nothing in the home has changed. `reply`: the short message from `messages`. |
| HA unreachable (connect/transport/timeout) | Always the `unavailable` message; a model could not reach HA either. |
| permission denied in read-only mode, confirmation declined or timed out | Always `read_only` / `declined`; never handed to a model, so the model cannot retry the action. |
| turn cancelled | `assistant_done` with empty text. |

**Light → switch retry (T70).** A relay that drives a lamp (e.g. a Sonoff) is
often in HA's `switch` domain, so "yatak odası ışığını kapat" reached HA as
`intent__HassTurnOff {name, domain: [light]}` and came back "not found". When
`intent__HassTurnOn` / `intent__HassTurnOff` is called with `domain` exactly
`light` (string or one-element list) and HA answers with a tool error that
`classifyToolError` puts in `not_found` *and* that is one of HA's
target-matching failures (`MatchFailedError`, `no_valid_targets`, "no entity
…", "Entity … not found", "unknown entity"; not "Service … not found", "No
such file", "No target specified"), the same call is made once more with
`domain: [switch]`. One rule in `core/src/switch-retry.ts`, used by tier 0
(`runDirectPlan`) and by the model path (`McpGateway.call`); deterministic, not
a model instruction.

- Never retried: `light__HassLightSet` (brightness means nothing on a switch),
  any other domain, other errors, unknown error texts, JSON-RPC (protocol)
  errors, denials, transport failures. One retry at most.
- The retry is a new call through the full permission gate with the switch
  arguments; the light call's decision does not carry over. A switch without
  plug evidence always asks (docs/14 Decision 14). One exception (T70.1, user
  decision 2026-12-11): when the user approved the light call **on a card**,
  the retry of exactly that call (same intent, so the same on/off direction;
  same arguments except `domain`) asks no second card, once. Cancel, `deny`,
  read-only and every other refusal of the gate still apply first; a light
  call the gate let through without a card carries nothing, so its retry may
  still ask. This holds on both tier 0 and the model path. Tier 0 sends the
  retry without a provenance hint: it resolved a light, not that switch, so
  the write gate checks the switch in full. On the model path both passes use
  the same tool use id and the turn bound at the start of the call (a turn
  that ended meanwhile gets no retry); the session's gate lets the second pass
  replace the first one's per-id state (allow, pending repeat-guard entry,
  "Evet, hep bu" offer), so a declined retry is not counted as a failure of
  the approved light call. The retry gets only what is left of the call's time limit.
- Result: the switch call's, unless it is "not found" too; then the light
  call's error. Logged as `… domain light not found; retrying once with domain
  switch` (tool and domain only, no arguments).

**Why `fallback` is the default.** Tier 0 only matches exact names, aliases,
keyword forms and area matches. Spoken names often differ from HA names: "the
lamp next to the sofa", a nickname, or two lamps in one room. In those cases the
model can look at the live context and pick the device or ask back. Falling back
costs one Haiku call, but the user still gets the job done instead of "Bu adla
bir cihaz bulamadım". Safety does not depend on the setting: a fallback happens
only before any write succeeded (or when HA rejected the write), and the model's
own tool calls pass the same gate. `reply` suits setups that want zero model
calls for home commands.

## PC rules (T36, docs/11 D7)

The PC rules come before `device-on` / `device-off`, so "bilgisayarı kapat" is
the PC (with a confirmation), never a Home Assistant plug named "Bilgisayar".
They name `service: shadow-pc` and one of `pc_lock`, `pc_sleep`, `pc_shutdown`,
`pc_restart`, `pc_open`, `pc_focus`, `pc_media`, `pc_volume`, `pc_game_mode_on`, `pc_game_mode_off`; they take no `reply`, `domains`, `keywords` or
`permission` (startup error): the PC tool gives its own answer and its level is
fixed in code. `pc_open` and `pc_focus` patterns need `<hedef>`; `<hedef>` is allowed nowhere
else, `<ad>` not in PC rules. `pc_media` / `pc_volume` rules (T77) need a fixed
`op` of their tool (`pause|play|next|previous`, `set|up|down|mute|unmute`; `op`
is refused on every other rule); `<sayi>` is allowed only in the `pc_volume`
`op: set` rule, which needs it (`percent`). Bare "devam et" is no rule (a chat
continuation): the play rule needs a media word. The media / volume rules sit
before `pc-wake`, `pc-open` and `device-on` / `device-off`, so "sesi aç" and
"müziği durdur" are never an app or a Home Assistant device; a named HA speaker
("televizyonun sesini kıs") matches none of them and goes to the model.
"müziği aç" / "müzik başlat" (T77.5) is the PC only as the bare word: "müzik
setini aç" stays `device-on`, "müzik odasının ışığını aç" `light-on`, "müzik çal"
the model. The same holds for "müziği kapat" (T82.4, pause): "salondaki hoparlörde
müziği kapat" stays `device-off`.

**`<hedef>`.** The router asks a claim (index.ts, over the in-memory permission
rows; `pc/direct.ts` `claimPcTarget`): the captured name, as said or without its
case suffix ("Steam'i", "steami", "Steam uygulamasını"), compared whole (also
without spaces: "battlenet" = "Battle.net") with the label and aliases of every
`open_app` / `open_site` / `play_game` row (`pc_focus`: every `focus_app` row), on or off. Exactly one row: the rule matches and
the plan carries that row's tool and argument (an app by its label, a catalogue
site by its catalogue name, another site by its host, a game by its label:
`pc_play_game`, T33). When a game row and other rows fit, the game row is the
one (games first, docs/11 D5). No row or several rows:
the pattern does not match and the router goes on (another pattern of the rule,
`device-on`, the model). So the first "Steam'i aç" goes to the model, which
resolves the app and adds the row; later ones are tier 0. Without `/agent` there is no claim
and `pc-open` never matches; the fixed PC rules then fall back to the model.

**Execution.** The session calls the gateway's `shadow-pc` tool with the turn's
own gate (tier 0 in the action log), so the call takes the PC flow of a model
call (docs/11 D4, `pc/tools.ts`): PC state, target resolution, the D8 lock /
fullscreen rules, the permission row, the gate (power asks every time), the
re-check after a confirmation, the action log. What the user hears:

| Case | Answer |
|---|---|
| PC state cannot run the tool (off, no session, dev) | "Bilgisayar kapalı. Bu komut şu an çalışmıyor." (and the other state texts); nothing called, no row |
| Row missing or off | "Bu komut izinli değil." (an app: "Steam için bu komut izinli değil."); the row added off or counted; no confirmation, no model |
| "İzin verdim" right after that refusal | the refused call once more through the same flow, without a model (rule `pc-permission-retry`, docs/11 T87) |
| A permission button on that refusal | the same, once with the row off or after switching it on (rule `pc-permission-grant`, docs/11 T93) |
| Ran | the tool's Turkish answer ("Bilgisayar kilitlendi.", "Steam bilgisayarda açıldı.") |
| PC answered an error code | its Turkish text ("Bilgisayar kilitli; komut çalıştırılmadı.") |
| Declined / timed out / read-only | `direct.messages` `declined` / `read_only` |
| Target not found or ambiguous at run time (nothing ran, no row) | the model takes over (`fallback`) |
| Allowed, but no answer came back (the PC left) | "Bilgisayardan yanıt alınamadı; komutun yapılıp yapılmadığı bilinmiyor." |

The PC tools give the Turkish text beside the model text
(`LocalToolResult.user`); the gateway keeps it off the result object
(`userTextOf`), so it never reaches a model. Volume and media rules
(`pc_volume`, `pc_media`) run since T77 (the relative `up` / `down` ask through
the same gate; declined → `direct.messages.declined`); free-text commands
(searches, YouTube, series) stay with the model. PC rules are never learned
(T37).

## Clock rules (T89)

The clock rules name `service: shadow-clock`, `tool: clock` and `ask` (`time` |
`weekday` | `date`, required; allowed on no other rule). They take no other
tier-0 key and no `<ad>`, `<sayi>` or `<hedef>` (startup error). Nothing is
called: the session answers from the Core's own clock
([`core/src/clock.ts`](../core/src/clock.ts)), always in Europe/Istanbul,
whatever the host's zone, and never rounded. So there is no permission level,
no tool frame, and the rules work without Home Assistant and in read-only mode.
`shadow-clock` is a reserved service name and is not offered to the model.

| `ask` | Shown | Spoken |
|---|---|---|
| `time` | "Saat 14:46." | "Saat on dört kırk altı." |
| `weekday` | "Bugün günlerden çarşamba." | the same |
| `date` | "Bugün 23 Aralık 2026 Çarşamba." | the same (the voice reads the numbers) |

Go to the model: "saat kaçta …", another city ("Londra'da saat kaç"), another day
("yarın günlerden ne"), and anything said around the question ("saat kaç oldu, maç
başladı mı"). Clock rules are never learned.

The spoken form (`speakClockTimes`) applies to every text the Core sends to
speech, a model's answer too: a two-digit `HH:MM` becomes words. `09:00` →
"dokuz", `13:05` → "on üç sıfır beş". A case suffix is made to fit the last spoken
word (`15:30'da` → "on beş otuzda", `14:00'da` → "on dörtte"). `00:05` becomes
"gece on iki sıfır beş" only after "saat" ("gece" is not repeated if the sentence
already has it) or "gece"; elsewhere it may be a duration ("Videonun 00:45
anında"). That, other suffixes, times with seconds, ranges (`09:00-17:30`) and
longer `:` values (a hardware address) are left to the voice. Known limit: a
two-digit score (`set 11:00`) is read as a time ("on bir").

## Weather rules (T43.2, docs/16 D6)

The weather rules name `service: shadow-weather`, `tool: weather` and the
tool's arguments `when` (`now` | `today` | `tomorrow` | `next_days` |
`next_hours`, default `now`) and `rain` (default false); `when` and `rain` are
allowed on no other rule. Like PC rules they take no `reply`, `domains`,
`keywords`, `sensor`, `default_name` or `permission` (startup error) and no
`<ad>`, `<sayi>` or `<hedef>`: the tool's Turkish text is the answer and its
level is code-fixed `read` (`core/src/weather-tool.ts`). They sit above the
sensor rules, so "dışarısı kaç derece" is the outdoor weather and not a place
for `temperature-place`; "sıcaklık kaç" stays `temperature-home`.

The session calls the gateway's `weather` tool with the turn's own gate (as the
wake rule, `runWeatherDirectPlan`). A tool error (HA unreachable, timeout,
entity unavailable, a rejected token) follows `direct.on_tool_error`:
`fallback` hands the turn to the model, `reply` says the tool's error text. A
refused gate answers with `direct.messages` (`read_only`, `failed`). Without
`HA_WEATHER_ENTITY` the service does not exist: one startup warning per rule
(`checkRouterServices`) and the rules fall back to the model. Other weather
questions (another day, "akşam", "hafta sonu", another city) are not tier 0;
the model calls the same tool. Weather rules are never learned.

## Vacuum rules (T94)

The robot vacuum rules name `service: shadow-vacuum`, `tool: vacuum` and a fixed
`op` (`start` | `stop` | `return`), nothing else (startup error). `<hedef>` is
optional and here means a vacuum's name: it matches only a name or alias, in any
case suffix, of exactly one vacuum Home Assistant exposes that no other device has.
The names come from memory (`VacuumNames` in
[`vacuum-tool.ts`](../core/src/vacuum-tool.ts): read at start, by every vacuum
call, and in the background when older than 5 minutes); the tool itself reads the
live context again. The generic words (`groups.vacuum`, "temizlik", "süpür") need no
alias; they match nothing while another device is called "Süpürge" or "Robot".

| Said | HA service |
|---|---|
| başlat, çalıştır, temizle, temizlik yap, süpür | `vacuum.start` |
| durdur, duraklat, dur, beklet | `vacuum.stop` (never `pause`) |
| bitir, istasyona / şarja / yerine dön | `vacuum.return_to_base` |

A sign of the vacuum is always needed: its name, a generic word, "temizlik", "süpür",
or "temizle" with the whole home ("evi temizle"). Bare "durdur", "bitir", "başlat",
"temizle", "istasyona dön" match no vacuum rule. A room, a time, a question or a
negation goes to the model.

**The tool** is the Core's own, so `homeassistant__call_action` stays `confirm`: the
domain, the three services and the body (`entity_id` only) are fixed in code, the
caller chooses an `op` and, among exposed vacuums, a `name`; any other argument is
refused (`LocalTool.strict`). The model uses the same tool. Level `write`, behind
the write gate ([14](14-intent-gate-and-confirmed-names.md), decision 15), on both paths; every
phrase of these rules must also be a wish the gate recognises (tested). The live
context has no entity id, so the id is read from `GET /api/states`, which does not say
what is exposed. So nothing is sent when Home Assistant has more `vacuum.*` states than
exposed vacuums, or when several cannot be told apart by name. Answers say what was sent, not that it is done, and add no "I cannot verify": HA may
answer 200 for a command the device refused, and the vacuum's state follows only with
HA's next poll (up to about a minute). A later question about it is answered from the
live context (`returning` = on its way to the dock). An HTTP error of HA is
told as a refusal, a missing answer as unknown. No retry. With several vacuums and
no name the model asks. The service is off without `HA_URL` / `HA_CORE_TOKEN`.
Vacuum rules are never learned.

## Learned tier-0 rules (T7.w.2)

Design and lifecycle: [08](08-learning-fast-path.md#t7w2-pattern-learning). A
learned rule is an ordinary tier-0 rule written by the Core: one token array
(literal words, `<ad>`, and `<sayi>` for brightness), one of the tools tier 0
already runs, the target domain and device words it was learned with. It is
compiled with the same `compilePattern()` and captured by the same matcher as
a static rule (`compileLearnedTokens()` / `matchLearnedRules()` in
[`router-config.ts`](../core/src/router-config.ts)), runs through
`runDirectPlan()` and the same permission gate, and has no `permission` key,
so approving a rule never lowers a level.

Order: router.yaml rules (as said, then with number words as digits) → active
learned rules (oldest activation first) → `long_input` / `default`. A request
any static rule claims today is never taken over by a learned rule. Learned
rules match the text with number words as digits (the same text they were
learned from), always fall back to the model when they fail (independent of
`direct.on_tool_error`) and are off with `CORE_ROUTER=off`,
`direct.enabled: false` or `learning.enabled: false`.

**PC phrasings (T37)** are learned only with `CORE_PC_LEARNING=on` (default off, and to
stay off until the gate T37.0 in [docs/11](11-pc-control.md#t37--t1711-learning-for-pc-phrasings--design)
is met). Such a rule has the slot `<hedef>` instead of `<ad>` and gives the plan of a static
`pc-open` rule, so the PC state, the permission row and every question stay. It is in the
one list of learned rules, by activation time; it matches only a name that is a row of its
own tool, and never in a question. `learning.pc_tools` (default all of `pc_open_app`,
`pc_play_game`, `pc_open_site`) can narrow the tools; anything else there stops the Core at
startup. `[]` turns it off too.

```yaml
learning:
  enabled: true               # off: nothing is observed, active rules are not used
  min_observations: 3         # same outcomes before a phrasing is suggested (2..20)
  max_failures: 3             # fallbacks in a row that suspend an active rule (1..20)
  tools: [intent__HassTurnOn, intent__HassTurnOff, light__HassLightSet]   # ⊆ code ceiling
  domains: [light, switch, media_player]                                    # ⊆ code ceiling
  deny_name_words: [kapı, kilit, …]   # added to the Core's own list, never replaces it
  keywords: { light: [ışık, lamba, …], switch: [priz, …] }   # per learnable domain
  replies: { intent__HassTurnOn: "Tamam, {ad} açıldı.", … }  # light__HassLightSet also {seviye}
```

The block can only narrow the code ceilings: a tool outside
`LEARNABLE_TOOLS`, a domain outside `LEARNABLE_DOMAINS` or any
`NEVER_LEARNABLE_DOMAINS` entry (`lock`, `alarm_control_panel`, `cover`,
`valve`, `garage_door`, `siren`, `climate`, …) in `tools`, `domains` or
`keywords` stops the Core at startup with the path, e.g.
`learning.domains.0: 'lock' is never learnable`. `deny_name_words` is added to
`BASE_DENY_NAME_WORDS` (kapı, kilit, garaj, alarm, kepenk, panjur, vana, siren,
door, lock, garage, gate, valve, shutter), so an empty list cannot re-allow
those; a deny word refuses a target when a word of its name, alias or area
is that word, with or without a suffix ("kilit", "kilitli", "kilidi",
"kapısı"; T7.w.10). A deny word inside another word does not count ("Wall
Clock" is not "lock"), so a compound such as "Bahçekapısı" is not caught by its
name; the domain ban and the switch `device_class: outlet` check do not depend
on wording. An entry of several words ("su pompası") refuses a target when one
name, alias or area has those words one after the other, each matched the same
way ("Bahçe Su Pompasının Prizi"; T7.w.12); words of two different names are
never joined. The same list also guards the static turn-on / off and light-level rules (above). A learned pattern never stores a
word that is a name or area word of the home (live context names, aliases and
areas, and every `direct.area_aliases` name), in any suffixed form: a stem match,
or the word starting with a name word of 3+ letters, with k/ğ, t/d, p/b folded
("odamızdaki", "mutfağımızdaki"). Only a `keywords` device word and its
inflected forms ("lambası", "ışığını") are exempt; a word that merely starts
with one ("lambaderin") is not. Such a phrasing is not learned. Each
`keywords` entry must be a single word of at most 64 characters (the rules.json
check); anything else stops the Core at startup. Brightness is learnable on lights only; a
`switch` only with `device_class: outlet`.

`TEXT_NORMALIZER_VERSION` (router-config.ts) is the version of the text the
matcher runs on (`prepareText` and the number words of `numbers.ts`); bump it
whenever their output changes. Learned rules record it. Version 2 (T7.w.10):
`yüz'de` is read as `yüzde`.

## Tiers 1 to 3 and escalation

### Decision (no model call)

The router classifies the text with rules only:

- a tier-0 rule produces a direct plan;
- a tier-1, tier-2 or tier-3 rule forces that tier;
- otherwise, text longer than `tier1.max_words` goes to tier 2 and everything
  else to tier 1.

There is no separate classifier call.

### Tier-1 escalation

[`core/prompts/tier1.md`](../core/prompts/tier1.md) is part of the one static
system prompt, written conditionally: its rule applies only to a user message
whose first line is `[mod:hizli]`. The Core adds that line to escalatable
tier-1 turns (`buildTurnEnvelope` in `agent.ts`). For such a request, if it
clearly needs several steps or devices, a plan, a comparison or a long
explanation, Haiku must answer with exactly `[[ESCALATE]]` and nothing else,
preferably before using any tool. Greetings, small talk and thanks are never
escalated.

- The tier-1 answer is **buffered**: the client gets it as one
  `assistant_delta` after the call ends, so the marker is never shown or spoken
  (also not by the sentence-by-sentence speech stream). Tool frames still
  stream live.
- When the answer contains the marker (and the call did not fail, hit the usage
  limit or get cancelled), the turn continues on tier 2.
- A tier-1 *error* does not escalate. An auth or API error would just fail
  again, at higher cost. The usage limit never escalates either.
- Tier 2 never escalates to tier 3; Opus is reached only by tier-3 rules.

**Persistent mode** (default; one live model session per device, see
[07](07-speed.md#tier-switching-and-escalation)): the escalation continues in
the **same session**. The model is switched to tier 2 (`setModel`) and a second
message asks it to complete the user's last request, using any tool results
and not repeating successful actions. The tier-2 model sees the original
request, the tier-1 marker and any tool results. No fork, no resume. The
tier-1 attempt (request plus marker) stays in the history; that costs a few
tokens.

**Legacy mode** (`CORE_AGENT_PERSISTENT=off`, and single turns that fall back
to it when a device session cannot start): a fresh SDK query per call.

- When an earlier SDK session is resumed, tier-1 calls run with
  `forkSession: true`, so the pre-turn session is left untouched. Tier 2
  resumes that pre-turn session; the abandoned tier-1 attempt is not in the
  history.
- If tier 1 already **ran tools** before escalating, tier 2 resumes the tier-1
  fork instead. It sees the tool results and gets the instruction not to repeat
  successful actions, so nothing runs twice.

### Cost

| Path | Model calls |
|---|---|
| tier 0 | 0 |
| tier 0 → fallback | 1 (Haiku), 2 if Haiku escalates |
| tier 1 answers | 1 (Haiku) |
| tier 1 escalates | 2: one short Haiku call (output is a few tokens; the input is mostly a cache read) plus the Sonnet call |
| tier 2 / 3 rule or long input | 1 |

The escalation costs extra only when it happens, never on every turn as a
classifier call would. The `max_words` and tier-2 rules route the obvious cases
straight to Sonnet, which avoids a wasted Haiku call.

## Daily usage threshold

T73.1, [`usage-budget.ts`](../core/src/usage-budget.ts). `CORE_DAILY_BUDGET_USD`
sets a threshold per local day; near it, tier 3 is off until midnight.

- **Measured in `costUsd`** of the usage records (every tier, memory extraction,
  compaction and web search included). Tokens of different models and cache reads
  cannot be added up; the cost weighs them. It is the SDK's estimate, not a bill:
  on a subscription it only compares days. A record without `costUsd` (first call
  after a resume, legacy turns that resume a session) counts as 0, so the sum is a
  lower bound.
- **Default: off.** The records seen so far hold no tier-3 call, so there is
  nothing to derive a sensible amount from. Unset, blank, `off` or `0` = off;
  anything that is not a positive number stops the Core.
- Tier 3 closes at **80 %** of the amount. A request that a tier-3 rule matches
  then runs on tier 2; its `route` log entry has `budget: true`. Tiers 0 to 2 are
  never limited, and nothing is refused.
- **Asking for the strong model does not override it.** The tier-3 rules *are* the
  way to ask for it ("derin analiz yap", "adım adım plan"), so an override would
  make the threshold useless. To get it back the same day, raise or remove the
  amount and restart the Core.
- The user is told by one inbox item (source `usage`, key `tier3-off`, `normal`,
  not spoken) when tier 3 closes, once a day also across restarts
  (`usage/tier3-off-told` holds the day, written only after the inbox was written, so a
  crash in between tells the user again). It is removed at the first request or usage
  record of the next day, which is also when tier 3 is open again.
- A clock set back to the day before changes nothing: the running day and its sum go
  on. More than a day back, the clock was wrong before, and the sum of the current
  day's file counts.
- The sum is read from today's usage file at startup, so a restart does not reopen
  tier 3. Usage is known at the end of a call, so a running call can go past the
  threshold.
- No effect with `CORE_ROUTER=off` (there is no tier 3).

## Waiting for the usage limit

T73.2, [`limit-retry.ts`](../core/src/limit-retry.ts) and
[`limit-retry-run.ts`](../core/src/limit-retry-run.ts). `CORE_LIMIT_RETRY`,
default on; `off` = every such turn ends as `error usage_limit`.

A turn that ends as `usage_limit` with a reset time is tried **once more** after
that time. The turn itself ends at once with a normal answer that says so ("Kullanım
limiti doldu. Bu isteğini saat 14:30 gibi bir kez daha deneyeceğim …"), so it is
spoken like any answer and every client shows it. Nothing stays open meanwhile: no
turn, session, socket or device lock. The turn handover times (docs/02) apply to
the turn that was cut, not to the wait.

**What waits.** Only a turn in which the model called no tool, not even a read, and
tier 0 was allowed no write (a tier-0 read that fell back to the model may wait): a
turn that may have done something is never repeated by itself. The reset time must
be known, in the future and at most 6 hours away (the 5-hour window; not a weekly
limit). At most 5 requests wait, all devices together; the same text from the same
device waits once, for the latest reset time. Anything else gets `error usage_limit` with `retryAt`, as before.
The legacy runner does not report a limit as such, so its turns do not wait.

**The later run** starts 1 minute after the reset time, one request at a time, and
may take 120 s:

- **It can only read.** The gate runs with the read-only policy of `CORE_READ_ONLY`:
  `write` and `confirm` tools are denied, for the model and for tier 0. An hours-old
  "ışığı kapat" does nothing; the model is told to say so. No confirm card is opened.
  The PC and wake tools are not loaded at all, so an old request leaves no refused row
  on the İzinler page either.
- It is a model conversation of its own (legacy runner, no device registry): it does
  not make the device `busy` and does not mix with what the user talks about by then.
  So it does not see the earlier conversation; the model is told, and says so when the
  request depends on it.
- The inbox, which the whole home sees, gets one item (source `turn`, `normal`, not
  spoken): `Yanıt hazır, geçmişe bak`, without the question or the answer (T82.1). The
  run is in the conversation log and history like a turn; if the answer could not be
  written there, the run counts as failed. It is logged under `<device>#delayed`, so memory extraction and the compaction summary do not
  take the old request for the newest one.
- A second limit, an error or the time limit ends it with a "yanıtlanamadı" item (a fixed
  text, no part of the question or of a partial answer). It
  never waits a second time.

**The next normal turn** does not see the cut request: the device's conversation ends
at the limit (T82.3, [07](07-speed.md#usage-limit)).

**Cancel.** "Bekleyen isteği iptal et" (also "bekleyeni / beklemeyi iptal et"), by
voice or text on the same device, drops all its waiting requests, also a running one.
It needs no model. "Durdur" during the turn stops it before it can wait; after the
turn has ended it only stops the voice that reads the notice, because clients send the
same `cancel` when the user simply speaks on.

**Restart.** The queue is in memory only; no request text is stored for it. A planned
shutdown raises one inbox item per waiting request; a crash loses them. A run whose
timer fires more than 30 minutes late (the machine slept) is dropped with an item. If
the clock was set back and the timer fires before the reset time, it is armed again
for the rest.

Nothing probes the limit or works around it. **T58** (a second provider): a request
that the second provider can take must go there at once; only one that no provider takes
waits here. The place to decide is `waitsForLimit` in `session.ts`.

## Prompt caching and tool loading (T7.5)

What the Agent SDK allows, and what is done:

- **Static system prompt.** One fixed prompt for all tiers: `system.md` plus
  the conditional `tier1.md` (see [Tier-1 escalation](#tier-1-escalation)).
  It is byte-identical on every turn and for every model, and the tool list
  comes in a fixed order, so the SDK's automatic prompt caching hits. The usage
  records show this as `cacheReadTokens`. The prompt is passed as
  `{type: "custom", snapshot: false}`. In persistent mode it is fixed when the
  device's session starts. In legacy mode the tier-1 paragraph is still
  appended only for tier-1 turns, and `snapshot: false` keeps a resumed session
  from reusing the prompt of the tier it started on.
- **No tools when none are needed.** Tier 0 starts no Agent SDK process. It
  loads none of the MCP tool definitions (Home Assistant's 13 tools are roughly
  1,700 tokens) and sends no system prompt.
- **Per-tier services.** `tierN.services` in `router.yaml` limits the services
  a tier may use (default: all enabled services, because tier 1 needs Home
  Assistant for one-tool requests).
  - Persistent mode: the device's session loads every enabled service once, so
    the tool list stays stable. The permission gate denies tools of a service
    that is not in the current tier's list ("This tool is not available in
    this mode.", conversation log `tool_call` with reason `tier_service`). This
    is an execution limit only: the tokens of those tool definitions are not
    saved. The Core logs a warning at start-up when the key is set.
  - Legacy mode: only the listed MCP servers are loaded for the call, which
    also saves their tokens.

What is not done, and why:

- **Deferred tool loading (tool search).** The SDK can defer MCP tools behind
  tool search (`alwaysLoad: false`). It is not used: tool search needs a model
  that supports it (not guaranteed for Haiku), and it adds an extra round trip
  per tool lookup. With 13 + 2 tools, the cached definitions are cheaper than
  a search step. The remote servers keep `alwaysLoad: true`.
- **Per-request tool subsets inside a server.** The SDK loads a server's tools
  as a whole; the Core cannot know before the call which HA tool the model will
  need.
- **Cross-tier cache.** The prompt cache is per model, so a tier-1 → tier-2
  escalation does not reuse tier 1's cache: the first turn on a model after a
  switch writes that model's cache, and returning to a model within the cache
  lifetime reads it again. This is inherent to the API.

## Usage records

Each model call writes one JSON line to `<SHADOW_DATA_DIR>/usage/YYYY-MM-DD.jsonl`
(local date). So does each tier-0 turn, with `model: "none"`. An escalated turn
therefore writes two lines, and a tier-0 fallback writes two (tier 0, then
tier 1). The folder gets its own `.gitignore` containing `*`. Writes are
serialized, and a failed write only produces a warning.

```json
{"ts":1767340800000,"sessionId":"…","turnId":"t1","tier":1,"model":"haiku",
 "inputTokens":1830,"outputTokens":12,"cacheReadTokens":1790,"cacheWriteTokens":0,
 "costUsd":0.0004,"durationMs":900,"services":["home-assistant"],
 "tools":["homeassistant__GetLiveContext"],"outcome":"escalated"}
```

| Field | Meaning |
|---|---|
| `ts` | epoch ms |
| `tier` | 0 to 3 |
| `model` | model alias/id, `none` for tier 0 |
| `inputTokens` | total input, cache reads and writes included (same meaning as the conversation log) |
| `cacheReadTokens` / `cacheWriteTokens` | prompt-cache part of `inputTokens` |
| `costUsd` | SDK estimate, if reported |
| `services` / `tools` | services and service-relative tool names used in this call |
| `outcome` | `done`, `escalated`, `fallback`, `error` or `cancelled` |

Only these whitelisted fields are written. Tokens, headers and tool arguments
never appear in this file.

In persistent mode a call's usage is known only when the model session reports
the end of the call, shortly after the answer is shown; the line is written
then. `costUsd` is the difference of the session's running total and is left
out for the first call after a resume. A usage-limit stop is recorded as
`error`, also when the request then waits; its later run writes its own line. Each model turn also writes a `timing` entry to the conversation log
(not to this file): route, first text, visible end, model duration and first
speech chunk, in ms from the request ([07 §Usage records](07-speed.md#usage-records-and-the-conversation-log)).
