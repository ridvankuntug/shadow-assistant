/**
 * T32 (old T17.6): sites and searches on the PC (pc/sites.ts; docs/11 D5 "Sites", D6);
 * T35 (old T17.9): `pc_watch` (Prime Video / HBO Max / Anizium search pages), verified and
 * switched on 2026-12-10 with YouTube Music; the off path is tested with test tables.
 * Host checks, the alias catalogue, the DNS existence check (an injected lookup: nothing
 * here touches the network), the per-turn row limit, disabled search services, the D8
 * lock rule and the D9 log without query texts. The gate and the agent channel are fakes.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PcRequest, PcResponse } from "../src/agent-channel.js";
import { McpGateway, type GatewayGate } from "../src/mcp-gateway.js";
import type { PermissionDecision, ToolCallOrigin } from "../src/model-provider.js";
import { PcStateTracker, type AgentStateReport } from "../src/pc-state.js";
import type { PcActionRecord } from "../src/pc/action-log.js";
import { canonicalHost, PcPermissionStore, pcPermissionView } from "../src/pc/permissions.js";
import {
  checkHost,
  isPublicAddress,
  normalizeSiteName,
  openWatchServices,
  resolveSearch,
  resolveSite,
  SEARCH_SERVICES,
  searchServiceOn,
  WATCH_SERVICES,
  type SearchService,
  SITE_CATALOGUE,
  siteLabel,
  SITES_TEXT,
  SITES_USER_TEXT,
  type SiteLookup,
  WATCH_BLOCK_END,
  WATCH_BLOCK_START,
  watchServicesBlock,
} from "../src/pc/sites.js";
import { SeriesStore } from "../src/series.js";
import { PC_SERVICE, pcToolAvailability } from "../src/pc/tool-availability.js";
import { MAX_NEW_PC_ROWS_PER_TURN, PC_TOOLS_TEXT, PC_USER_TEXT, pcTools, type PcCommandChannel } from "../src/pc/tools.js";

const base = mkdtempSync(join(tmpdir(), "shadow-pc-sites-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;

const MANAGER = "browser";
const report = (pc: { locked?: boolean; fullscreen?: boolean } = {}): AgentStateReport => ({
  session: "active",
  tray: true,
  pc: { locked: pc.locked ?? false, fullscreen: pc.fullscreen ?? false, gameMode: false },
});

/** A fake resolver: a fixed table; anything else has no answer. Counts lookups. */
class FakeDns {
  table = new Map<string, string[]>([
    ["example.org", ["93.184.215.14"]],
    ["www.example.org", ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"]],
    ["a.example.net", ["198.252.206.1"]],
    ["b.example.net", ["198.252.206.2"]],
    ["c.example.net", ["198.252.206.3"]],
    ["d.example.net", ["198.252.206.4"]],
    ["xn--bcher-kva.de", ["81.169.145.1"]],
    ["router.example.com", ["192.168.1.1"]],
    ["mixed.example.com", ["93.184.215.14", "10.0.0.5"]],
    ["tailnet.example.com", ["100.101.102.103"]],
    ["v6local.example.com", ["fd00::1"]],
    ["mapped.example.com", ["::ffff:127.0.0.1"]],
  ]);
  hang = new Set<string>();
  asked: string[] = [];
  lookup: SiteLookup = async (host) => {
    this.asked.push(host);
    if (this.hang.has(host)) return new Promise<string[]>(() => {});
    const a = this.table.get(host);
    if (!a) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return a;
  };
}

class FakeChannel implements PcCommandChannel {
  sent: PcRequest[] = [];
  answer: Omit<PcResponse, "requestId"> = { ok: true, code: "done" };
  /** A tray or service from before T35.2: it does not know `titleId`. */
  old = false;
  async request(req: PcRequest): Promise<PcResponse> {
    this.sent.push(req);
    if (this.old && req.params && "titleId" in req.params) return { requestId: `r-${this.sent.length}`, ok: false, code: "rejected" };
    return { requestId: `r-${this.sent.length}`, ...this.answer };
  }
}

class MemorySink {
  records: PcActionRecord[] = [];
  async append(r: PcActionRecord): Promise<void> {
    this.records.push(r);
  }
}

async function setup(o: { state?: AgentStateReport; services?: Record<string, SearchService>; openWhileLocked?: boolean; series?: SeriesStore } = {}) {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  const store = new PcPermissionStore({ dir, managers: [MANAGER] });
  await store.load();
  const tracker = new PcStateTracker();
  tracker.report(o.state ?? report());
  const channel = new FakeChannel();
  const sink = new MemorySink();
  const dns = new FakeDns();
  const logs: string[] = [];
  const tools = pcTools({
    channel: () => channel,
    permissions: pcPermissionView(store),
    state: () => tracker.snapshot(),
    actions: sink,
    log: (level, m) => logs.push(`${level} ${m}`),
    sites: { lookup: dns.lookup, timeoutMs: 50, ...(o.services ? { searchServices: o.services } : {}), ...(o.series ? { series: o.series } : {}) },
    ...(o.openWhileLocked !== undefined ? { openWhileLocked: o.openWhileLocked } : {}),
  });
  const gw = new McpGateway({ availability: pcToolAvailability(tracker), sources: [{ kind: "local", service: PC_SERVICE, tools }] });
  const asked: string[] = [];
  let origin: ToolCallOrigin = { device: "phone", sessionId: "s-1", turnId: "t1", tier: 1 };
  const call = (tool: string, args: Record<string, unknown>) => {
    const gate: GatewayGate = Object.assign(
      async (name: string, input: Record<string, unknown>): Promise<PermissionDecision> => {
        asked.push(name);
        return { behavior: "allow", updatedInput: input };
      },
      { origin },
    );
    return gw.call(PC_SERVICE, tool, args, gate, { signal: new AbortController().signal, toolUseID: "tu" });
  };
  const turn = (turnId: string) => {
    origin = { ...origin, turnId };
  };
  /** Switches the one unswitched row on (created off by a refusal first). */
  const allow = async (tool: string, args: Record<string, unknown>) => {
    const r = await call(tool, args);
    assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true), "first call refused, row added");
    const row = (await store.list()).rows.find((x) => !x.enabled);
    assert.ok(row);
    assert.deepEqual(await store.setEnabled(MANAGER, row.rowId, true), { ok: true, changed: true });
    channel.sent = [];
    sink.records = [];
    asked.length = 0;
    return row;
  };
  return { store, tracker, channel, sink, dns, logs, call, turn, allow, asked };
}

const textOf = (r: { content: Array<{ text: string }> }) => r.content[0]?.text ?? "";

// ------------------------------------------------------------------ host syntax (docs/11 D5 "Rejected outright")

test("checkHost accepts plain public host names and keeps www for opening, drops it for the row", () => {
  assert.deepEqual(checkHost("example.org"), { ok: true, host: "example.org", rowHost: "example.org" });
  assert.deepEqual(checkHost("  WWW.Example.ORG. "), { ok: true, host: "www.example.org", rowHost: "example.org" });
  assert.deepEqual(checkHost("https://example.org/"), { ok: true, host: "example.org", rowHost: "example.org" });
  assert.deepEqual(checkHost("example.org/"), { ok: true, host: "example.org", rowHost: "example.org" });
  assert.deepEqual(checkHost("music.youtube.com"), { ok: true, host: "music.youtube.com", rowHost: "music.youtube.com" });
  assert.deepEqual(checkHost("bücher.de"), { ok: true, host: "xn--bcher-kva.de", rowHost: "xn--bcher-kva.de" });
});

test("checkHost refuses IP literals, localhost, single labels, private suffixes, ports, user info, paths and other schemes", () => {
  const refused = [
    // IP literals, also the forms a browser reads as IPv4
    "1.2.3.4", "127.0.0.1", "8.8.8.8", "2130706433", "0x7f.0.0.1", "0177.0.0.1", "127.1", "[::1]", "::1", "[2001:db8::1]",
    "https://192.168.1.1/",
    // localhost and single labels
    "localhost", "LOCALHOST", "foo.localhost", "intranet", "router", "com",
    // private-use suffixes
    "nas.local", "printer.lan", "svc.internal", "box.home.arpa", "1.0.0.127.in-addr.arpa", "pc.localdomain",
    // ports (also the default one the URL parser would drop)
    "example.org:8080", "example.org:443", "https://example.org:443/", "example.org:",
    "https://example.org:443/a/..", "example.org/a/..", "example.org/./", "https://https://example.org", "example.org//",
    // user info
    "user@example.org", "user:pw@example.org", "https://user@example.org/",
    // paths, queries, fragments
    "example.org/watch", "https://example.org/path", "example.org?q=1", "example.org#x", "https://example.org/?q=1",
    // schemes other than https
    "http://example.org", "ftp://example.org", "javascript:alert(1)", "file:///c:/x", "mailto:a@example.org", "https:example.org",
    // not a host at all
    "", "   ", "two words.com", "exa mple.org", "ex%61mple.org", "a\\b.org", "under_score.example.org", "-bad.example.org", "bad-.example.org",
    "example..org", ".example.org", "www.com", "x".repeat(64) + ".com",
  ];
  for (const raw of refused) assert.equal(checkHost(raw).ok, false, raw);
});

test("siteLabel shows the Unicode and the ASCII form of an IDN, the ASCII form alone otherwise", () => {
  assert.equal(siteLabel("xn--bcher-kva.de"), "bücher.de (xn--bcher-kva.de)");
  assert.equal(siteLabel("youtube.com"), "youtube.com");
});

test("isPublicAddress refuses private, loopback, link-local, CGNAT, multicast, reserved and mapped addresses", () => {
  for (const a of ["93.184.215.14", "8.8.8.8", "2606:4700::1111"]) assert.equal(isPublicAddress(a), true, a);
  for (const a of [
    "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "100.127.255.255", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "192.0.2.1", "::1", "::", "fe80::1", "fd00::1", "fc00::1", "ff02::1", "::ffff:127.0.0.1",
    "::ffff:8.8.8.8", "2001:db8::1", "not-an-ip", "",
  ]) {
    assert.equal(isPublicAddress(a), false, a);
  }
});

// ------------------------------------------------------------------ resolution

test("catalogue names resolve to committed hosts without a DNS lookup; the spoken name is kept as an alias", async () => {
  const dns = new FakeDns();
  const yt = await resolveSite("YouTube'u", { lookup: dns.lookup });
  assert.deepEqual(yt, {
    ok: true,
    ref: { action: "open_site", kind: "site", id: "youtube.com", label: "youtube.com", alias: "youtube" },
    target: "www.youtube.com",
    summary: "youtube.com açılsın mı?",
  });
  const music = await resolveSite("YouTube Music", { lookup: dns.lookup });
  assert.ok(music.ok && music.ref.id === "music.youtube.com" && music.target === "music.youtube.com");
  for (const [name, row] of [["gmail", "mail.google.com"], ["Vikipedi", "tr.wikipedia.org"], ["google", "google.com"], ["İnstagram", "instagram.com"]] as const) {
    const r = await resolveSite(name, { lookup: dns.lookup });
    assert.ok(r.ok && r.ref.id === row, name);
  }
  // A catalogue host typed exactly as a host is not looked up either.
  assert.ok((await resolveSite("https://WWW.YouTube.com/", { lookup: dns.lookup })).ok);
  assert.deepEqual(dns.asked, []);
  // Only the exact catalogue hosts skip DNS: a host sharing a catalogue row key is looked up.
  assert.deepEqual(await resolveSite("www.www.youtube.com", { lookup: dns.lookup }), { ok: false, decision: "not_found", text: SITES_TEXT.notFound, user: SITES_USER_TEXT.notFound });
  dns.table.set("www.mail.google.com", ["127.0.0.1"]);
  assert.deepEqual(await resolveSite("www.mail.google.com", { lookup: dns.lookup }), { ok: false, decision: "not_found", text: SITES_TEXT.privateAddress, user: SITES_USER_TEXT.privateAddress });
  assert.deepEqual(dns.asked, ["www.www.youtube.com", "www.mail.google.com"]);
  dns.asked.length = 0;
  // A label the permission list could not store (> 200 characters) is refused before DNS.
  const long = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(30)}.com`;
  assert.equal(checkHost(long).ok, true);
  assert.deepEqual(await resolveSite(long, { lookup: dns.lookup }), { ok: false, decision: "not_found", text: SITES_TEXT.notHost, user: SITES_USER_TEXT.notHost });
  assert.deepEqual(dns.asked, []);
    // Every catalogue host is a valid public host name and a valid row id.
  for (const e of SITE_CATALOGUE) {
    const c = checkHost(e.host);
    assert.ok(c.ok && c.host === e.host && canonicalHost(e.host) === c.rowHost, e.host);
  }
  assert.equal(normalizeSiteName("  YouTube   Music’i "), "youtube music");
});

test("an invented domain (no DNS answer) is 'bulamadım'; a timeout too; one lookup each", async () => {
  const dns = new FakeDns();
  assert.deepEqual(await resolveSite("shadow-invented-site.example", { lookup: dns.lookup }), { ok: false, decision: "not_found", text: SITES_TEXT.notFound, user: SITES_USER_TEXT.notFound });
  dns.hang.add("slow.example.com");
  const t0 = Date.now();
  assert.deepEqual(await resolveSite("slow.example.com", { lookup: dns.lookup, timeoutMs: 30 }), { ok: false, decision: "not_found", text: SITES_TEXT.notFound, user: SITES_USER_TEXT.notFound });
  assert.ok(Date.now() - t0 < 1000);
  // An empty answer is no answer.
  dns.table.set("empty.example.com", []);
  assert.equal((await resolveSite("empty.example.com", { lookup: dns.lookup })).ok, false);
  assert.deepEqual(dns.asked, ["shadow-invented-site.example", "slow.example.com", "empty.example.com"]);
});

test("a host resolving to a private, Tailscale or mapped address is refused, also when only one address is private", async () => {
  const dns = new FakeDns();
  for (const h of ["router.example.com", "mixed.example.com", "tailnet.example.com", "v6local.example.com", "mapped.example.com"]) {
    assert.deepEqual(await resolveSite(h, { lookup: dns.lookup }), { ok: false, decision: "not_found", text: SITES_TEXT.privateAddress, user: SITES_USER_TEXT.privateAddress }, h);
  }
  const ok = await resolveSite("www.example.org", { lookup: dns.lookup });
  assert.ok(ok.ok && ok.target === "www.example.org" && ok.ref.id === "example.org");
  const idn = await resolveSite("bücher.de", { lookup: dns.lookup });
  assert.ok(idn.ok && idn.ref.label === "bücher.de (xn--bcher-kva.de)" && idn.target === "xn--bcher-kva.de");
});

/** The real table with the given services switched off (the "not verified yet" path; all real ones are on). */
const withDisabled = (...ids: string[]): Record<string, SearchService> =>
  Object.fromEntries(Object.entries(SEARCH_SERVICES).map(([id, svc]) => [id, ids.includes(id) ? { ...svc, enabled: false } : svc]));

test("searches: enabled services resolve to their row with the query as target; a disabled one is refused", () => {
  assert.deepEqual(resolveSearch("web", "  hava\n durumu  "), {
    ok: true,
    ref: { action: "web_search", kind: "search", id: "web", label: "Google araması" },
    target: "hava durumu",
    summary: "Google araması sayfası açılsın mı?",
  });
  const yt = resolveSearch("youtube", "lofi");
  assert.ok(yt.ok && yt.ref.action === "media_search" && yt.ref.id === "youtube");
  assert.deepEqual(yt.ok && yt.params, { service: "youtube" });
  assert.ok(searchServiceOn(SEARCH_SERVICES.youtube_music), "docs/11 D6: YouTube Music verified 2026-12-10");
  assert.deepEqual(resolveSearch("youtube_music", "lofi"), {
    ok: true,
    ref: { action: "media_search", kind: "search", id: "youtube-music", label: "YouTube Music araması" },
    target: "lofi",
    params: { service: "youtube_music" },
    summary: "YouTube Music araması sayfası açılsın mı?",
  });
  // The "not verified yet" path (a disabled service): refused before any row.
  assert.deepEqual(resolveSearch("youtube_music", "lofi", withDisabled("youtube_music")), { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff });
  assert.deepEqual(resolveSearch("web", " \t "), { ok: false, decision: "not_found", text: SITES_TEXT.badQuery });
});

// ------------------------------------------------------------------ through the flow

test("pc_open_site: invented domain → bulamadım, no row, nothing sent; a rejected host the same", async () => {
  const s = await setup();
  const r = await s.call("pc_open_site", { site: "shadow-invented-site.example" });
  assert.equal(r.isError, true);
  assert.equal(textOf(r), SITES_TEXT.notFound);
  const ip = await s.call("pc_open_site", { site: "http://192.168.1.1/admin" });
  assert.equal(textOf(ip), SITES_TEXT.notHost);
  const priv = await s.call("pc_open_site", { site: "router.example.com" });
  assert.equal(textOf(priv), SITES_TEXT.privateAddress);
  assert.deepEqual((await s.store.list()).rows, []);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.row, x.label]), [["not_found", null, null], ["not_found", null, null], ["not_found", null, null]]);
});

test("pc_open_site: off row refused; switched on, one pc_request with the host only (never a URL)", async () => {
  const s = await setup();
  const row = await s.allow("pc_open_site", { site: "www.example.org" });
  assert.equal(row.label, "example.org");
  assert.equal(row.action, "open_site");
  const r = await s.call("pc_open_site", { site: "www.example.org" });
  assert.equal(textOf(r), "Siteyi bilgisayarda açtım.");
  assert.notEqual(r.isError, true);
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_open_site", target: "www.example.org" }]);
  // The same row without www (docs/11 D3: exact host without www.).
  await s.call("pc_open_site", { site: "example.org" });
  assert.deepEqual(s.channel.sent[1], { op: "run", action: "pc_open_site", target: "example.org" });
  assert.equal((await s.store.list()).rows.length, 1);
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.row, x.label]), [["done", row.rowId, "example.org"], ["done", row.rowId, "example.org"]]);
});

test("at most 3 new rows per turn; further refusals in that turn add nothing; a new turn may add again", async () => {
  assert.equal(MAX_NEW_PC_ROWS_PER_TURN, 3);
  const s = await setup();
  for (const h of ["a.example.net", "b.example.net", "c.example.net"]) {
    assert.equal(textOf(await s.call("pc_open_site", { site: h })), PC_TOOLS_TEXT.notAllowed(true), h);
  }
  const fourth = await s.call("pc_open_site", { site: "d.example.net" });
  assert.equal(textOf(fourth), PC_TOOLS_TEXT.notAllowed(false));
  // A search row is a new row too: the limit is per turn over every PC tool.
  assert.equal(textOf(await s.call("pc_web_search", { query: "x" })), PC_TOOLS_TEXT.notAllowed(false));
  // A refusal of an existing row still counts its request.
  assert.equal(textOf(await s.call("pc_open_site", { site: "a.example.net" })), PC_TOOLS_TEXT.notAllowed(true));
  let rows = (await s.store.list()).rows;
  assert.deepEqual(rows.map((r) => r.label).sort(), ["a.example.net", "b.example.net", "c.example.net"]);
  assert.equal(rows.find((r) => r.label === "a.example.net")?.requests, 2);
  assert.ok(s.logs.some((l) => l.includes("3 new rows this turn already")));
  assert.ok(!s.logs.some((l) => l.includes("d.example.net")), "the Core log has no host");
  s.turn("t2");
  assert.equal(textOf(await s.call("pc_open_site", { site: "d.example.net" })), PC_TOOLS_TEXT.notAllowed(true));
  rows = (await s.store.list()).rows;
  assert.equal(rows.length, 4);
  assert.deepEqual(s.channel.sent, []);
});

test("searches through the flow: web and YouTube send the service id and the query; the query is in no log", async () => {
  const s = await setup();
  const web = await s.allow("pc_web_search", { query: "gizli sorgu bir" });
  assert.equal(web.label, "Google araması");
  const r = await s.call("pc_web_search", { query: "gizli sorgu iki" });
  assert.equal(textOf(r), "Arama sayfasını bilgisayarda açtım.");
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_web_search", target: "gizli sorgu iki" }]);

  const yt = await s.allow("pc_youtube", { query: "gizli sorgu üç", service: "youtube" });
  assert.equal(yt.action, "media_search");
  await s.call("pc_youtube", { query: "gizli sorgu dört", service: "youtube" });
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_youtube", target: "gizli sorgu dört", params: { service: "youtube" } }]);
  assert.equal(s.sink.records.length, 1);
  assert.equal(s.sink.records[0]?.label, "YouTube araması");
  assert.ok(!JSON.stringify(s.sink.records).includes("gizli"), "docs/11 D9: no search text in the action log");
  assert.ok(!s.logs.some((l) => l.includes("gizli")), "no search text in the Core log");
  const rows = (await s.store.list()).rows;
  assert.ok(!JSON.stringify(rows).includes("gizli"), "no search text in the permission list");
});

test("a YouTube grant does not carry over to YouTube Music: its own row, created off; nothing sent", async () => {
  const s = await setup();
  await s.allow("pc_youtube", { query: "a", service: "youtube" });
  const r = await s.call("pc_youtube", { query: "a", service: "youtube_music" });
  assert.equal(textOf(r), PC_TOOLS_TEXT.notAllowed(true));
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual((await s.store.list()).rows.map((x) => [x.label, x.enabled]).sort(), [
    ["YouTube Music araması", false],
    ["YouTube araması", true],
  ]);
});

test("a disabled (not verified) YouTube Music is refused before any row or request", async () => {
  const s = await setup({ services: withDisabled("youtube_music") });
  await s.allow("pc_youtube", { query: "a", service: "youtube" });
  const r = await s.call("pc_youtube", { query: "a", service: "youtube_music" });
  assert.equal(textOf(r), SITES_TEXT.serviceOff);
  assert.equal(r.isError, true);
  assert.deepEqual(s.channel.sent, []);
  assert.equal((await s.store.list()).rows.length, 1, "no youtube-music row");
  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.row]), [["unavailable", null]]);
});

test("docs/11 D8 (T31.1): sites and searches are tried while the PC is locked; done notes the lock", async () => {
  const s = await setup();
  const calls = [
    ["pc_open_site", { site: "youtube" }, "Siteyi bilgisayarda açtım."],
    ["pc_web_search", { query: "x" }, "Arama sayfasını bilgisayarda açtım."],
    ["pc_youtube", { query: "x", service: "youtube" }, "Arama sayfasını bilgisayarda açtım."],
    ["pc_watch", { query: "dizi", service: "prime_video" }, "Arama sayfasını bilgisayarda açtım."],
  ] as const;
  for (const [i, [tool, args]] of calls.entries()) {
    s.turn(`allow-${i}`); // at most MAX_NEW_PC_ROWS_PER_TURN new rows per turn
    await s.allow(tool, args);
  }
  s.tracker.report(report({ locked: true }));
  for (const [tool, args, done] of calls) {
    const r = await s.call(tool, args);
    assert.equal(textOf(r), `${done} ${PC_USER_TEXT.openedWhileLocked}`, tool);
    assert.equal(r.isError, false, tool);
  }
  assert.deepEqual(s.channel.sent.map((x) => x.action), calls.map(([t]) => t));
});

test("docs/11 D8, refusal switched on: sites and searches are refused while the PC is locked (no row, nothing sent), asked while fullscreen", async () => {
  const s = await setup({ state: report({ locked: true }), openWhileLocked: false });
  for (const [tool, args] of [
    ["pc_open_site", { site: "youtube" }],
    ["pc_web_search", { query: "x" }],
    ["pc_youtube", { query: "x", service: "youtube" }],
  ] as const) {
    const r = await s.call(tool, args);
    assert.equal(textOf(r), PC_TOOLS_TEXT.desktopLocked, tool);
  }
  assert.deepEqual((await s.store.list()).rows, []);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["locked", "locked", "locked"]);

  const f = await setup({ state: report({ fullscreen: true }) });
  f.tracker.report(report());
  await f.allow("pc_open_site", { site: "youtube" });
  f.tracker.report(report({ fullscreen: true }));
  await f.call("pc_open_site", { site: "youtube" });
  assert.equal(f.asked.length, 1);
  assert.equal(f.channel.sent.length, 1);
  assert.deepEqual(f.sink.records.map((x) => [x.decision, x.confirm]), [["done", "fullscreen"]], "fullscreen asks first (docs/11 D8)");
});

// ------------------------------------------------------------------ series and films (T35, pc_watch)

test("pc_watch services: one row id each, all on (verified 2026-12-10), each with a template", () => {
  assert.deepEqual([...WATCH_SERVICES], ["prime_video", "hbo_max", "anizium"]);
  assert.deepEqual(
    WATCH_SERVICES.map((id) => [id, SEARCH_SERVICES[id].action, SEARCH_SERVICES[id].rowId, SEARCH_SERVICES[id].enabled, SEARCH_SERVICES[id].hasTemplate]),
    [
      ["prime_video", "media_search", "prime-video", true, true],
      ["hbo_max", "media_search", "hbo-max", true, true],
      ["anizium", "media_search", "anizium", true, true],
    ],
  );
  for (const [id, rowId, label] of [
    ["prime_video", "prime-video", "Prime Video araması"],
    ["hbo_max", "hbo-max", "HBO Max araması"],
    ["anizium", "anizium", "Anizium araması"],
  ] as const) {
    assert.deepEqual(resolveSearch(id, "  Şahsiyet 2. sezon\t3. bölüm "), {
      ok: true,
      ref: { action: "media_search", kind: "search", id: rowId, label },
      target: "Şahsiyet 2. sezon 3. bölüm",
      params: { service: id },
      summary: `${label} sayfası açılsın mı?`,
    });
  }
});

test("a disabled service, or one without a template even if enabled by mistake, is off; an unknown id is off too", () => {
  const disabled = withDisabled("prime_video", "hbo_max", "anizium");
  const noTemplate: Record<string, SearchService> = {
    ...SEARCH_SERVICES,
    // A test-only stand-in for a future service whose search address is not known yet.
    hbo_max: { ...SEARCH_SERVICES.hbo_max, enabled: true, hasTemplate: false },
  };
  assert.equal(searchServiceOn(disabled.prime_video as SearchService), false);
  assert.equal(searchServiceOn(noTemplate.hbo_max as SearchService), false);
  for (const id of WATCH_SERVICES) {
    assert.deepEqual(resolveSearch(id, "dizi", disabled), { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff }, id);
  }
  assert.deepEqual(resolveSearch("hbo_max", "dizi", noTemplate), { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff });
  for (const id of ["vimeo", "constructor", "__proto__", "toString", ""]) {
    assert.deepEqual(resolveSearch(id, "dizi"), { ok: false, decision: "unavailable", text: SITES_TEXT.serviceOff }, id);
  }
});

test("pc_watch with a disabled (not verified) table: every service refused; no row, nothing sent, the query in no log", async () => {
  const s = await setup({ services: withDisabled(...WATCH_SERVICES) });
  for (const service of WATCH_SERVICES) {
    const r = await s.call("pc_watch", { query: "gizli dizi 2. sezon 3. bölüm", service });
    assert.equal(r.isError, true, service);
    assert.equal(textOf(r), SITES_TEXT.serviceOff, service);
  }
  assert.deepEqual((await s.store.list()).rows, []);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.sink.records.map((x) => [x.tool, x.decision, x.row]), [
    ["pc_watch", "unavailable", null],
    ["pc_watch", "unavailable", null],
    ["pc_watch", "unavailable", null],
  ]);
  assert.ok(!JSON.stringify(s.sink.records).includes("gizli"));
  assert.ok(!s.logs.some((l) => l.includes("gizli")));
});

test("pc_watch: a service the tool does not name (web, youtube) is refused, never resolved to that row", async () => {
  const s = await setup();
  for (const service of ["web", "youtube", "youtube_music", "netflix"]) {
    const r = await s.call("pc_watch", { query: "x", service });
    assert.equal(r.isError, true, service);
  }
  assert.deepEqual((await s.store.list()).rows, []);
  assert.deepEqual(s.channel.sent, []);
});

test("pc_watch: one row per service, a Prime grant does not cover HBO Max; the query only in target", async () => {
  const s = await setup();
  const prime = await s.allow("pc_watch", { query: "gizli dizi bir", service: "prime_video" });
  assert.deepEqual([prime.action, prime.label], ["media_search", "Prime Video araması"]);
  const r = await s.call("pc_watch", { query: "gizli dizi 2. sezon 3. bölüm", service: "prime_video" });
  assert.equal(textOf(r), "Arama sayfasını bilgisayarda açtım.");
  assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_watch", target: "gizli dizi 2. sezon 3. bölüm", params: { service: "prime_video" } }]);

  // HBO Max and Anizium: their own rows, created off; nothing sent.
  assert.equal(textOf(await s.call("pc_watch", { query: "gizli dizi iki", service: "hbo_max" })), PC_TOOLS_TEXT.notAllowed(true));
  assert.equal(textOf(await s.call("pc_watch", { query: "gizli dizi üç", service: "anizium" })), PC_TOOLS_TEXT.notAllowed(true));
  assert.equal(s.channel.sent.length, 1);
  const rows = (await s.store.list()).rows;
  assert.deepEqual(rows.map((x) => [x.label, x.enabled]).sort(), [
    ["Anizium araması", false],
    ["HBO Max araması", false],
    ["Prime Video araması", true],
  ]);
  // Not the YouTube row either (a new turn: this turn already added 3 rows).
  s.turn("t2");
  assert.equal(textOf(await s.call("pc_youtube", { query: "x", service: "youtube" })), PC_TOOLS_TEXT.notAllowed(true));

  assert.deepEqual(s.sink.records.map((x) => [x.decision, x.label]).slice(0, 3), [
    ["done", "Prime Video araması"],
    ["not_allowed", "HBO Max araması"],
    ["not_allowed", "Anizium araması"],
  ]);
  assert.ok(!JSON.stringify(s.sink.records).includes("gizli"), "docs/11 D9: no query in the action log");
  assert.ok(!JSON.stringify(rows).includes("gizli"), "no query in the permission list");
  assert.ok(!s.logs.some((l) => l.includes("gizli")), "no query in the Core log");
});

test("pc_watch while the PC is locked, refusal switched on: refused, no row, nothing sent (docs/11 D8)", async () => {
  const s = await setup({ state: report({ locked: true }), openWhileLocked: false });
  const r = await s.call("pc_watch", { query: "dizi", service: "prime_video" });
  assert.equal(textOf(r), PC_TOOLS_TEXT.desktopLocked);
  assert.deepEqual((await s.store.list()).rows, []);
  assert.deepEqual(s.channel.sent, []);
  assert.deepEqual(s.sink.records.map((x) => x.decision), ["locked"]);
  // With a disabled (not verified) service, a locked PC still answers "not verified" first: the target is resolved first.
  const off = await setup({ state: report({ locked: true }), services: withDisabled("anizium"), openWhileLocked: false });
  assert.equal(textOf(await off.call("pc_watch", { query: "dizi", service: "anizium" })), SITES_TEXT.serviceOff);
});

// ------------------------------------------------------------------ T35.1: open series / film services for the model

test("open watch services: only rows that exist AND are on, with an enabled template; none → 'yok'; the block is read-only", async () => {
  const s = await setup();
  const view = pcPermissionView(s.store);
  const block = (services?: Record<string, SearchService>) => watchServicesBlock(view, services);
  // No rows at all: nothing is open (a missing row is closed).
  assert.deepEqual(openWatchServices(view), []);
  assert.equal(block(), `${WATCH_BLOCK_START}\nBilgisayarda açık dizi/film hizmeti yok.\n${WATCH_BLOCK_END}`);
  // Prime switched on, HBO Max refused (row off), Anizium never asked (no row).
  await s.allow("pc_watch", { query: "x", service: "prime_video" });
  assert.equal(textOf(await s.call("pc_watch", { query: "x", service: "hbo_max" })), PC_TOOLS_TEXT.notAllowed(true));
  assert.deepEqual(openWatchServices(view), ["prime_video"]);
  assert.equal(block(), `${WATCH_BLOCK_START}\nBilgisayarda açık dizi/film hizmetleri: Prime Video (prime_video).\n${WATCH_BLOCK_END}`);
  // HBO Max switched on too (on the page): both, in the tool's enum order.
  const hbo = (await s.store.list()).rows.find((r) => r.label === "HBO Max araması");
  assert.ok(hbo);
  await s.store.setEnabled(MANAGER, hbo.rowId, true);
  assert.equal(block(), `${WATCH_BLOCK_START}\nBilgisayarda açık dizi/film hizmetleri: Prime Video (prime_video), HBO Max (hbo_max).\n${WATCH_BLOCK_END}`);
  // A service whose template is off is not open, whatever its row says.
  assert.deepEqual(openWatchServices(view, withDisabled("prime_video")), ["hbo_max"]);
  // Prime switched off again: gone from the block (a lapsed subscription).
  const prime = (await s.store.list()).rows.find((r) => r.label === "Prime Video araması");
  assert.ok(prime);
  await s.store.setEnabled(MANAGER, prime.rowId, false);
  assert.deepEqual(openWatchServices(view), ["hbo_max"]);
  // Reading never writes: the file is the same after many reads.
  const before = (await s.store.list()).rows;
  for (let i = 0; i < 3; i++) block();
  assert.deepEqual((await s.store.list()).rows, before);
});

test("open watch services: an unavailable list counts as nothing open (fail closed); other search rows never count", () => {
  assert.deepEqual(openWatchServices({ lookup: () => ({ state: "unavailable" }) }), []);
  const asked: string[] = [];
  const allOn = {
    lookup: (ref: { action: string; kind: string; id: string }) => {
      asked.push(`${ref.action}|${ref.kind}|${ref.id}`);
      return { state: "on" as const, rowId: "p-0000000000000000" };
    },
  };
  assert.deepEqual(openWatchServices(allOn), ["prime_video", "hbo_max", "anizium"]);
  assert.deepEqual(asked, ["media_search|search|prime-video", "media_search|search|hbo-max", "media_search|search|anizium"]);
});

test("the pc_watch text: use the open services of <dizi_film>, never offer a closed one, still call the named one (the refusal says 'izinli değil')", () => {
  const watch = pcTools({ channel: () => undefined, permissions: { lookup: () => ({ state: "unavailable" }), recordRefusal: async () => ({ ok: false, reason: "unavailable" }) } }).find(
    (t) => t.name === "pc_watch",
  );
  assert.ok(watch);
  assert.ok(watch.description.includes(WATCH_BLOCK_START));
  assert.match(watch.description, /kapalı olsa da onu ver/);
  assert.match(watch.description, /orada olmayan \(kapalı\) bir hizmeti önerme/);
  assert.match(watch.description, /açık dizi\/film hizmeti yok/);
  assert.match(PC_TOOLS_TEXT.notAllowed(false), /bu komut izinli değil/);
});

// ------------------------------------------------------------------ the series list (T35.2, made-up names and ids)

const PRIME_ID = "0TESTTESTTEST01";
async function listed() {
  const series = new SeriesStore({ dir: join(base, `series${++dirs}`) });
  await series.save({ name: "Yıldız Yolcusu", service: "anizium", titleId: "12345" });
  await series.save({ name: "Ay Işığı", service: "prime_video", titleId: PRIME_ID });
  await series.save({ name: "Deniz Feneri", service: "hbo_max" });
  await series.save({ name: "Kara", service: "anizium", titleId: "777" });
  const s = await setup({ series });
  for (const [i, service] of WATCH_SERVICES.entries()) {
    s.turn(`allow${i}`);
    await s.allow("pc_watch", { query: "x", service });
  }
  return s;
}

test("pc_watch of a listed series: every branch sends service + id (never a URL) and says what was opened", async () => {
  const s = await listed();
  const ext = (name: string) => `<dis_veri kaynak="dizi listesi">${name}</dis_veri>`;
  const page = (name: string) => `${ext(name)} dizisinin sayfasını bilgisayarda açtım.`;
  const search = "Arama sayfasını bilgisayarda açtım.";
  const cases: Array<[Record<string, unknown>, string, Record<string, unknown>, string]> = [
    [{ query: "yıldız yolcusu'nu" }, "Yıldız Yolcusu", { service: "anizium", titleId: "12345" }, page("Yıldız Yolcusu")],
    [{ query: "Yıldız Yolcusu", service: "anizium", resume: true }, "Yıldız Yolcusu", { service: "anizium", titleId: "12345" }, page("Yıldız Yolcusu")],
    [{ query: "Yıldız Yolcusu", season: 2, episode: 3 }, "Yıldız Yolcusu 2. sezon 3. bölüm", { service: "anizium", titleId: "12345", season: 2, episode: 3 }, `${ext("Yıldız Yolcusu")} dizisinin 2. sezon 3. bölüm sayfasını bilgisayarda açtım.`],
    [{ query: "Yıldız Yolcusu", episode: 3 }, "Yıldız Yolcusu 3. bölüm", { service: "anizium", titleId: "12345" }, page("Yıldız Yolcusu")],
    [{ query: "Yıldız Yolcusu", service: "prime_video", season: 2 }, "Yıldız Yolcusu 2. sezon", { service: "prime_video" }, search],
    [{ query: "Ay Işığı" }, "Ay Işığı", { service: "prime_video", titleId: PRIME_ID }, page("Ay Işığı")],
    [{ query: "Ay Işığı", resume: true }, "Ay Işığı", { service: "prime_video", titleId: PRIME_ID, resume: true }, `${ext("Ay Işığı")} dizisini kaldığın yerden bilgisayarda açtım.`],
    [{ query: "Ay Işığı", season: 1, episode: 2, resume: true }, "Ay Işığı 1. sezon 2. bölüm", { service: "prime_video", titleId: PRIME_ID }, page("Ay Işığı")],
    [{ query: "Deniz Feneri", season: 1 }, "Deniz Feneri 1. sezon", { service: "hbo_max" }, search],
    // Never another title through a stem: the user's own text is searched.
    [{ query: "Karadayı", service: "anizium" }, "Karadayı", { service: "anizium" }, search],
    [{ query: "Yıldız", service: "anizium" }, "Yıldız", { service: "anizium" }, search],
  ];
  for (const [args, target, params, said] of cases) {
    s.channel.sent = [];
    assert.equal(textOf(await s.call("pc_watch", args)), said, JSON.stringify(args));
    assert.deepEqual(s.channel.sent, [{ op: "run", action: "pc_watch", target, params }]);
  }
  assert.ok(s.logs.every((l) => !/yıldız|12345|TESTTEST/i.test(l)));
});

test("pc_watch: not listed without a service opens nothing; bad numbers are refused", async () => {
  const s = await listed();
  const none = textOf(await s.call("pc_watch", { query: "Bilinmeyen Dizi" }));
  assert.match(none, /hiçbir şey açılmadı/);
  for (const id of WATCH_SERVICES) assert.ok(none.includes(`(${id})`), id);
  for (const bad of [{ season: 0 }, { episode: 1000 }, { season: 1.5 }]) assert.equal((await s.call("pc_watch", { query: "Yıldız Yolcusu", ...bad })).isError, true);
  assert.deepEqual(s.channel.sent, []);
  assert.match(textOf(await (await setup()).call("pc_watch", { query: "x" })), /Açık dizi\/film hizmeti yok/);
});

test("pc_watch: a closed service stays closed for a listed series", async () => {
  const series = new SeriesStore({ dir: join(base, `series${++dirs}`) });
  await series.save({ name: "Yıldız Yolcusu", service: "anizium", titleId: "12345" });
  const s = await setup({ series });
  assert.equal(textOf(await s.call("pc_watch", { query: "Yıldız Yolcusu" })), PC_TOOLS_TEXT.notAllowed(true));
  assert.deepEqual((await s.store.list()).rows.map((r) => [r.label, r.enabled]), [["Anizium araması", false]]);
  assert.deepEqual(s.channel.sent, []);
});

test("pc_watch: an older tray refuses the id, the search page is opened instead and named so; once only", async () => {
  const s = await listed();
  s.channel.old = true;
  assert.equal(textOf(await s.call("pc_watch", { query: "Yıldız Yolcusu", season: 2, episode: 3 })), "Arama sayfasını bilgisayarda açtım.");
  assert.deepEqual(s.channel.sent.map((r) => r.params), [{ service: "anizium", titleId: "12345", season: 2, episode: 3 }, { service: "anizium" }]);
  assert.equal(s.channel.sent[1]?.target, "Yıldız Yolcusu 2. sezon 3. bölüm");
  // Any other answer is not repeated, and a refused search neither.
  s.channel.old = false;
  for (const [code, sent] of [["failed", 1], ["timeout", 1], ["rejected", 2]] as const) {
    s.channel.sent = [];
    s.channel.answer = { ok: false, code };
    assert.equal((await s.call("pc_watch", { query: "Yıldız Yolcusu" })).isError, true);
    assert.equal(s.channel.sent.length, sent, code);
  }
});

test("pc_watch window place: the page texts stay true when the browser is not seen in front", async () => {
  const s = await listed();
  const said = async (args: Record<string, unknown>, place: string) => {
    s.channel.answer = { ok: true, code: "done", data: { window: place } };
    return textOf(await s.call("pc_watch", args));
  };
  assert.match(await said({ query: "Yıldız Yolcusu" }, "behind"), /Yıldız Yolcusu<\/dis_veri> dizisinin sayfasını bilgisayarda açtım ama tarayıcı arkada kaldı/);
  assert.match(await said({ query: "Yıldız Yolcusu", season: 1, episode: 1 }, "unknown"), /dizisinin 1\. sezon 1\. bölüm sayfasını açma komutunu gönderdim/);
  assert.match(await said({ query: "Ay Işığı", resume: true }, "unknown"), /dizisini kaldığın yerden açma komutunu gönderdim/);
});
