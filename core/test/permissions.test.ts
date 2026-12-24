import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DENIED_BUILTIN_TOOLS } from "../src/agent.js";
import { matchGlob } from "../src/glob.js";
import {
  ConfirmBroker,
  identifyTool,
  normalizeTurkish,
  parseVoiceAnswer,
  parseVoiceConfirm,
  PermissionPolicy,
  summarizeToolCall,
  type ConfirmResolution,
} from "../src/permissions.js";
import { loadServicesFile, parseServices } from "../src/services.js";

const HA = "mcp__home-assistant__";

test("glob matcher", () => {
  assert.ok(matchGlob("intent__Hass*", "intent__HassTurnOff"));
  assert.ok(!matchGlob("intent__Hass*", "xintent__HassTurnOff"));
  assert.ok(matchGlob("a?c", "abc"));
  assert.ok(!matchGlob("a*", "a/b"));
  assert.ok(matchGlob("knowledge/**", "knowledge/x/y.md"));
  assert.ok(matchGlob("knowledge/**", "knowledge"));
  assert.ok(matchGlob("**/x.md", "x.md"));
  assert.ok(matchGlob("**/x.md", "a/b/x.md"));
  assert.ok(matchGlob("a.b", "a.b"));
  assert.ok(!matchGlob("a.b", "axb"));
  assert.ok(matchGlob("*Lock*", "lock__HassLock", true));
});

test("identifyTool maps SDK names to service + HA tool", () => {
  assert.deepEqual(identifyTool(`${HA}homeassistant__GetLiveContext`, ["home-assistant", "home"]), {
    full: `${HA}homeassistant__GetLiveContext`,
    service: "home-assistant",
    tool: "homeassistant__GetLiveContext",
    builtin: false,
  });
  assert.equal(identifyTool("Bash", ["home-assistant"]).builtin, true);
  const unknown = identifyTool("mcp__other__thing__X", ["home-assistant"]);
  assert.equal(unknown.service, undefined);
  assert.equal(unknown.builtin, false);
});

const policy = () =>
  new PermissionPolicy(
    parseServices(
      [
        "services:",
        "  - name: home-assistant",
        "    kind: mcp",
        "    url: http://localhost:1/sse",
        "    permission: confirm",
        "    tools:",
        '      "homeassistant__GetLiveContext": read',
        '      "intent__Hass*": write',
        '      "intent__HassTurnOff": confirm',
        '      "*Lock*": confirm',
        "    confirm_inputs:",
        "      domain: [lock]",
        "      device_class: [garage]",
        "  - name: off",
        "    kind: mcp",
        "    url: http://localhost:1/sse",
        "    permission: read",
        "    enabled: false",
      ].join("\n"),
      {},
    ).services,
  );

test("levels: exact beats glob, glob beats default, default, unknown, builtin", () => {
  const p = policy();
  assert.equal(p.levelFor(`${HA}homeassistant__GetLiveContext`).level, "read");
  assert.equal(p.levelFor(`${HA}intent__HassTurnOn`).level, "write");
  assert.equal(p.levelFor(`${HA}intent__HassTurnOff`).level, "confirm"); // exact wins over earlier glob
  assert.equal(p.levelFor(`${HA}lock__HassLock`).level, "confirm"); // case-insensitive glob
  assert.equal(p.levelFor(`${HA}todo__get_items`).level, "confirm"); // service default
  assert.equal(p.levelFor("mcp__mystery__do_it").level, "confirm"); // unknown service
  assert.equal(p.levelFor("mcp__off__x").level, "confirm"); // disabled service = unknown
  assert.equal(p.levelFor("Bash").level, "deny");
  assert.equal(p.levelFor("WebFetch").level, "deny");
});

/**
 * T7.w.6a: names DENIED_BUILTIN_TOOLS does not list (a built-in a later SDK
 * adds, a misspelt or case-shifted MCP prefix) are denied by the policy
 * itself, so Session.authorize() denies them before any list knows them.
 */
const UNLISTED_NON_MCP_NAMES = [
  "FutureTool",
  "future_tool",
  "Bash2",
  "",
  "MCP__home-assistant__intent__HassTurnOn",
  "Mcp__home-assistant__intent__HassTurnOn",
  "mcp_home-assistant__intent__HassTurnOn",
  " mcp__home-assistant__intent__HassTurnOn",
  "home-assistant__intent__HassTurnOn",
];

test("levels: an unknown non-mcp__ name is denied as a built-in, even when no list names it", () => {
  const services = parseServices(
    ["services:", "  - name: home-assistant", "    kind: mcp", "    url: http://localhost:1/sse", "    permission: write"].join("\n"),
    {},
  ).services;
  for (const readOnly of [false, true]) {
    const p = new PermissionPolicy(services, { readOnly });
    for (const name of UNLISTED_NON_MCP_NAMES) {
      assert.ok(!DENIED_BUILTIN_TOOLS.includes(name), `${name} must not be in the static list for this test`);
      const d = p.levelFor(name, { command: "rm -rf /" });
      assert.equal(d.level, "deny", JSON.stringify(name));
      assert.equal(d.reason, "builtin_tool", JSON.stringify(name));
      assert.equal(d.identity.builtin, true);
      assert.equal(d.identity.service, undefined);
    }
  }
  // The real mcp__ name is not affected.
  assert.equal(policy().levelFor(`${HA}intent__HassTurnOn`).level, "write");
});

test("confirm_inputs escalates risky arguments, never lowers", () => {
  const p = policy();
  assert.equal(p.levelFor(`${HA}intent__HassTurnOn`, { name: "x", domain: ["light"] }).level, "write");
  const d = p.levelFor(`${HA}intent__HassTurnOn`, { domain: ["light", "LOCK"] });
  assert.equal(d.level, "confirm");
  assert.match(d.reason, /^input:domain=/);
  assert.equal(p.levelFor(`${HA}intent__HassTurnOn`, { device_class: "garage" }).level, "confirm");
  assert.equal(p.levelFor(`${HA}homeassistant__GetLiveContext`, { domain: "lock" }).level, "confirm");
});

test("repo services.yaml: example risky rules", () => {
  const repo = join(fileURLToPath(new URL("../../", import.meta.url)), "services.yaml");
  const cfg = loadServicesFile(repo, { HA_URL: "http://homeassistant.local:8123", HA_CORE_TOKEN: "t" });
  const p = new PermissionPolicy(cfg.services);
  assert.equal(p.levelFor(`${HA}homeassistant__GetLiveContext`).level, "read");
  assert.equal(p.levelFor(`${HA}intent__HassTurnOff`, { name: "lamba" }).level, "write");
  assert.equal(p.levelFor(`${HA}intent__HassTurnOff`, { domain: ["lock"] }).level, "confirm");
  assert.equal(p.levelFor(`${HA}intent__HassTurnOn`, { device_class: ["garage"] }).level, "confirm");
  assert.equal(p.levelFor(`${HA}lock__HassUnlock`).level, "confirm");
  assert.equal(p.levelFor(`${HA}alarm_control_panel__HassAlarmArm`).level, "confirm");
  assert.equal(p.levelFor(`${HA}script__1234`).level, "confirm");
  assert.equal(p.levelFor(`${HA}something__New`).level, "confirm");
  assert.equal(p.levelFor("mcp__shadow-vault__read_note").level, "read");
});

test("voice answers: whole short utterance, diacritic/case-insensitive", () => {
  for (const yes of ["evet", "Evet.", "EVET!", "onayla", "tamam", "olur", "evet lütfen", "Tamam, onayla"]) {
    assert.equal(parseVoiceAnswer(yes), true, yes);
  }
  for (const no of ["hayır", "HAYIR", "hayir", "iptal", "iptal et", "vazgeç", "Vazgec!"]) {
    assert.equal(parseVoiceAnswer(no), false, no);
  }
  for (const other of ["", "evet ama hayır", "ışığı aç", "evet evet evet evet", "tamam salonu da kapat", "lütfen"]) {
    assert.equal(parseVoiceAnswer(other), null, other);
  }
  assert.equal(normalizeTurkish("  IŞIK  Açık? "), "isik acik");
});

test("voice answers (T4.4b): 'evet hep bu' / 'evet hatırla' approve and remember; a plain yes approves once", () => {
  for (const yes of ["evet hep bu", "Evet, hep bu.", "EVET HEP", "evet hatırla", "Evet hatirla lütfen", "tamam hep bu", "hep bu evet"]) {
    assert.deepEqual(parseVoiceConfirm(yes), { approved: true, remember: true }, yes);
    assert.equal(parseVoiceAnswer(yes), true, yes);
  }
  for (const once of ["evet", "evet lütfen", "tamam onayla"]) assert.deepEqual(parseVoiceConfirm(once), { approved: true, remember: false }, once);
  assert.deepEqual(parseVoiceConfirm("hayır"), { approved: false, remember: false });
  // A remember word needs a yes; "bu" only next to "hep"; still at most three words.
  for (const other of ["hep bu", "hatırla", "hayır hep bu", "hayır hatırla", "evet bu", "bu", "evet hep bu lütfen", "evet her zaman"]) {
    assert.equal(parseVoiceConfirm(other), null, other);
    assert.equal(parseVoiceAnswer(other), null, other);
  }
});

test("ConfirmBroker: first resolution wins, emitted once", async () => {
  const seen: ConfirmResolution[] = [];
  const b = new ConfirmBroker(10_000, (_r, res) => seen.push(res));
  const { request, result } = b.open("t1", "tool", "s");
  assert.equal(b.oldest()?.requestId, request.requestId);
  assert.equal(b.resolve(request.requestId, true, "voice"), true);
  assert.equal(b.resolve(request.requestId, false, "button"), false);
  assert.deepEqual(await result, { approved: true, by: "voice" });
  assert.deepEqual(seen, [{ approved: true, by: "voice" }]);
  assert.equal(b.size, 0);
});

test("ConfirmBroker: timeout denies", async () => {
  const b = new ConfirmBroker(20);
  const { request, result } = b.open("t1", "tool", "s");
  assert.ok(request.expiresAt > Date.now());
  assert.deepEqual(await result, { approved: false, by: "timeout" });
  assert.equal(b.resolve(request.requestId, true, "button"), false);
});

test("ConfirmBroker: cancel can never approve; cancelAll by turn", async () => {
  const b = new ConfirmBroker(10_000);
  const a = b.open("t1", "x", "s");
  const c = b.open("t2", "x", "s");
  b.cancelAll("t1");
  assert.deepEqual(await a.result, { approved: false, by: "cancel" });
  assert.equal(b.size, 1);
  assert.equal(b.resolve(c.request.requestId, true, "cancel"), true);
  assert.deepEqual(await c.result, { approved: false, by: "cancel" });
});

test("summary is Turkish, bounded and names the tool", () => {
  const s = summarizeToolCall(identifyTool(`${HA}intent__HassTurnOff`, ["home-assistant"]), {
    name: "x".repeat(500),
    domain: ["light"],
  });
  assert.match(s, /intent__HassTurnOff çalıştırılsın mı\?/);
  assert.ok(s.length <= 300);
});

test("summary: the write gate's reason is appended in Turkish and never clipped away (docs/14 Decision 5)", () => {
  const id = identifyTool(`${HA}intent__HassTurnOff`, ["home-assistant"]);
  const plain = summarizeToolCall(id, { name: "Bahçe Pompası" });
  assert.equal(summarizeToolCall(id, { name: "Bahçe Pompası" }, "unknown_target"), `${plain} Bu cihazın adını söylemedin.`);
  assert.equal(summarizeToolCall(id, { name: "Bahçe Pompası" }, "question_turn"), `${plain} Soru sordun; yine de yapılsın mı?`);
  const long = summarizeToolCall(id, { name: "x".repeat(500), area: "y".repeat(500) }, "question_turn");
  assert.ok(long.length <= 300, String(long.length));
  assert.ok(long.endsWith("Soru sordun; yine de yapılsın mı?"));
});

test("targetChecked: only services with target_check: true", () => {
  const p = new PermissionPolicy(
    parseServices(
      [
        "services:",
        "  - name: home-assistant",
        "    kind: mcp",
        "    url: http://localhost:1/sse",
        "    target_check: true",
        "  - name: shadow-memory",
        "    kind: memory",
      ].join("\n"),
      {},
    ).services,
  );
  assert.equal(p.targetChecked(p.levelFor(`${HA}intent__HassTurnOff`).identity), true);
  assert.equal(p.targetChecked(p.levelFor("mcp__shadow-memory__memory_forget").identity), false);
  assert.equal(p.targetChecked(p.levelFor("mcp__unknown__x").identity), false);
  assert.equal(p.targetChecked(p.levelFor("Bash").identity), false);
});

test("ConfirmBroker: an answer after expiresAt counts as timeout", async () => {
  let now = 1_000;
  const seen: ConfirmResolution[] = [];
  const b = new ConfirmBroker(60_000, (_r, res) => seen.push(res), () => now);
  const { request, result } = b.open("t1", "tool", "s");
  now = request.expiresAt; // timer has not fired yet (busy event loop)
  assert.equal(b.resolve(request.requestId, true, "button"), true);
  assert.deepEqual(await result, { approved: false, by: "timeout" });
  assert.deepEqual(seen, [{ approved: false, by: "timeout" }]);
  const second = b.open("t1", "tool", "s");
  now = second.request.expiresAt - 1;
  b.resolve(second.request.requestId, true, "voice");
  assert.deepEqual(await second.result, { approved: true, by: "voice" });
});

test("mirrored MCP service: a tool no rule names is unclassified and held at confirm (T7.y)", () => {
  const services = parseServices(
    [
      "services:",
      "  - name: lab",
      "    kind: mcp",
      "    url: http://localhost:1/sse",
      "    permission: read",
      "    tools:",
      '      "known__Read": read',
      '      "light__*": write',
      "  - name: shadow-vault",
      "    kind: vault",
      "    permission: read",
    ].join("\n"),
    {},
  ).services;
  const p = new PermissionPolicy(services);
  // Even with a `read` service default, a new tool of a mirrored service asks first.
  assert.deepEqual(
    [p.levelFor("mcp__lab__brand_new").level, p.levelFor("mcp__lab__brand_new").reason],
    ["confirm", "unclassified_tool"],
  );
  assert.equal(p.levelFor("mcp__lab__known__Read").level, "read");
  assert.equal(p.levelFor("mcp__lab__light__x").level, "write");
  // Core-side (non-mirrored) services keep their default.
  assert.equal(p.levelFor("mcp__shadow-vault__read_note").level, "read");
  assert.deepEqual(p.classifyTool("lab", "brand_new"), { classified: false, level: "confirm" });
  assert.deepEqual(p.classifyTool("lab", "light__on"), { classified: true, level: "write" });
  assert.deepEqual(p.exactToolRules("lab"), ["known__Read"]);
});

test("repo services.yaml: HA tools without a rule stay at confirm", () => {
  const { services } = loadServicesFile(join(fileURLToPath(new URL("../..", import.meta.url)), "services.yaml"), { HA_URL: "http://localhost:1", HA_CORE_TOKEN: "t" });
  const p = new PermissionPolicy(services);
  assert.equal(p.levelFor(`${HA}made_up__HassNewTool`).level, "confirm");
  assert.equal(p.classifyTool("home-assistant", "made_up__HassNewTool").classified, false);
  for (const tool of ["Start", "ReturnToBase", "CleanArea"]) {
    assert.deepEqual(p.classifyTool("home-assistant", `vacuum__HassVacuum${tool}`), { classified: true, level: "confirm" });
  }
  assert.equal(p.classifyTool("home-assistant", "intent__HassTurnOn").classified, true);
});

test("repo services.yaml: HA 2026.12 tool list classified (T27)", () => {
  const { services } = loadServicesFile(join(fileURLToPath(new URL("../..", import.meta.url)), "services.yaml"), { HA_URL: "http://localhost:1", HA_CORE_TOKEN: "t" });
  const p = new PermissionPolicy(services);
  // The 63 tools HA 2026.12.1 lists, with the level a call without risky arguments gets.
  const expected: Record<string, string> = {
    // already classified before T27 (unchanged)
    homeassistant__GetLiveContext: "read",
    llm__GetDateTime: "read",
    todo__get_items: "read",
    intent__HassTurnOn: "write",
    intent__HassTurnOff: "write",
    intent__HassCancelAllTimers: "write",
    light__HassLightSet: "write",
    fan__HassFanSetSpeed: "write",
    todo__HassListAddItem: "write",
    todo__HassListCompleteItem: "write",
    todo__HassListRemoveItem: "write",
    script__1767287661750: "confirm",
    assist_satellite__broadcast: "confirm",
    // reading: free
    automation__get_config: "read",
    automation__list_automations: "read",
    blueprint__get_blueprint: "read",
    blueprint__list_blueprints: "read",
    config__get_area_settings: "read",
    config__get_config_entries: "read",
    config__get_core_config: "read",
    config__get_device_settings: "read",
    config__get_entity_settings: "read",
    config__get_floor_settings: "read",
    config__get_flows_in_progress: "read",
    config__get_label_settings: "read",
    config__search_integrations: "read",
    energy__get_preferences: "read",
    hassio__get_apps: "read",
    history__get_history: "read",
    history__search_statistics: "read",
    homeassistant__render_template: "read",
    homeassistant__search_actions: "read",
    repairs__get_issues: "read",
    scene__get_config: "read",
    scene__list_scenes: "read",
    script__get_config: "read",
    script__list_scripts: "read",
    search__search: "read",
    system_health__get_system_info: "read",
    trace__get_trace: "read",
    trace__list_traces: "read",
    // log reading asks
    hassio__get_logs: "confirm",
    system_log__get_entries: "confirm",
    // other writes ask
    homeassistant__call_action: "confirm",
    config__create_area: "confirm",
    config__create_floor: "confirm",
    config__create_label: "confirm",
    config__update_area_settings: "confirm",
    config__update_device_settings: "confirm",
    config__update_entity_settings: "confirm",
    config__update_floor_settings: "confirm",
    config__update_label_settings: "confirm",
    // turned off
    config__delete_area: "deny",
    config__delete_floor: "deny",
    config__delete_label: "deny",
    config__remove_entity: "deny",
    config__update_core_config: "deny",
    config__reload_config_entry: "deny",
    config__start_flow: "deny",
    config__configure_flow: "deny",
    energy__update_preferences: "deny",
    repairs__start_fix_flow: "deny",
    repairs__configure_fix_flow: "deny",
  };
  assert.equal(Object.keys(expected).length, 63);
  for (const [tool, level] of Object.entries(expected)) {
    assert.deepEqual(p.classifyTool("home-assistant", tool), { classified: true, level }, tool);
  }
  // A denied tool stays denied whatever the arguments (confirm_inputs never lowers it to confirm).
  assert.deepEqual(
    [p.levelFor(`${HA}config__delete_area`, { domain: "lock" }).level, p.levelFor(`${HA}config__delete_area`).reason],
    ["deny", "rule:config__delete_area"],
  );
  // A future delete tool is off by the glob, even one a risky-class glob would also match.
  assert.equal(p.levelFor(`${HA}config__delete_zone`).level, "deny");
  assert.equal(p.levelFor(`${HA}config__delete_lock_code`).level, "deny");
  // No pattern frees a future read-looking tool: unknown tools still ask and stay unclassified.
  for (const future of ["config__get_secrets", "hassio__get_backup", "history__get_raw", "zone__list_zones", "search__deep"]) {
    assert.deepEqual(p.classifyTool("home-assistant", future), { classified: false, level: "confirm" }, future);
  }
  // The broadcast tool's old name is gone from HA; any assist_satellite tool still asks.
  assert.equal(p.levelFor(`${HA}assist_satellite__HassBroadcast`).level, "confirm");
});

test("services.yaml: `deny` is a tool rule level only, not a service default (T27)", () => {
  const yaml = (permission: string, rule: string) =>
    ["services:", "  - name: lab", "    kind: mcp", "    url: http://localhost:1/sse", `    permission: ${permission}`, "    tools:", `      "a__b": ${rule}`].join("\n");
  assert.deepEqual(parseServices(yaml("confirm", "deny"), {}).services[0]?.tools, [{ pattern: "a__b", level: "deny" }]);
  assert.throws(() => parseServices(yaml("deny", "read"), {}), /permission must be read \| write \| confirm/);
  assert.throws(() => parseServices(yaml("confirm", "off"), {}), /must be read \| write \| confirm \| deny/);
});

test("repo services.yaml: HA media player levels (T38)", () => {
  const { services } = loadServicesFile(join(fileURLToPath(new URL("../..", import.meta.url)), "services.yaml"), { HA_URL: "http://localhost:1", HA_CORE_TOKEN: "t" });
  const p = new PermissionPolicy(services);
  // User decision 2026-12-12: the simple controls run without asking;
  // search-and-play and the relative volume still ask.
  const media: [string, "write" | "confirm"][] = [
    ["HassMediaPause", "write"],
    ["HassMediaUnpause", "write"],
    ["HassMediaNext", "write"],
    ["HassMediaPrevious", "write"],
    ["HassSetVolume", "write"],
    ["HassMediaPlayerMute", "write"],
    ["HassMediaPlayerUnmute", "write"],
    ["HassSetVolumeRelative", "confirm"],
    ["HassMediaSearchAndPlay", "confirm"],
  ];
  // Classified whatever the registering integration's prefix is.
  for (const [intent, level] of media) {
    for (const tool of [`media_player__${intent}`, `media__${intent}`]) {
      assert.deepEqual(p.classifyTool("home-assistant", tool), { classified: true, level }, tool);
      assert.equal(p.levelFor(`${HA}${tool}`).level, level, tool);
      assert.equal(p.levelFor(`${HA}${tool}`).reason, `rule:*__${intent}`, tool);
    }
  }
  // A `write` media intent still escalates on a risky argument (confirm_inputs).
  assert.equal(p.levelFor(`${HA}media_player__HassMediaPause`, { domain: "lock" }).level, "confirm");
  // Globs, not exact names: HA lists them only while a media player is exposed,
  // so they never raise a "rule not in the list" dev-note.
  assert.ok(!p.exactToolRules("home-assistant").some((r) => r.includes("HassMedia") || r.includes("HassSetVolume")));
  // Anchored: only the named intents match, not longer or other names.
  for (const other of ["media_player__HassMediaShuffleAll", "media_player__HassSetVolumeLater", "media_player__HassMediaPause2", "HassMediaPause"]) {
    assert.deepEqual(p.classifyTool("home-assistant", other), { classified: false, level: "confirm" }, other);
  }
});
