/**
 * The built-in `shadow-series` service (T35.2, docs/11 D6): `series_save`, `series_list` and
 * `series_remove` over the user's series list (series.ts). Runs in the Core alone, so it also
 * works while the PC is off; `pc_watch` (pc/sites.ts) reads the same list.
 *
 * Levels are code-fixed (reserved name): the list is `read`, the two changes are `write` behind
 * the write gate (`seriesGate`), which asks unless the user's current sentence says exactly this.
 */
import { z } from "zod";
import { EXTERNAL_SOURCES, externalText } from "./external-text.js";
import type { GatewaySource, LocalTool, LocalToolResult } from "./mcp-gateway.js";
import { WATCH_SERVICE_NAMES, WATCH_SERVICES, type WatchServiceId } from "./pc/sites.js";
import { MAX_SERIES_NAME, parseSeriesLink, SERIES_LIST, SERIES_REMOVE, SERIES_SAVE, SERIES_SERVICE, seriesName, type SeriesEntry, type SeriesFailure, type SeriesStore } from "./series.js";
import type { ServiceDef } from "./services.js";

export const SERIES_TEXT = {
  badName: "Dizi adı boş ya da çok uzun; listeye bir şey yazılmadı.",
  badLink:
    "Bu bağlantı kaydedilemez; listeye bir şey yazılmadı. Yalnız Anizium'daki dizi ya da bölüm sayfasının veya Prime Video'daki dizi " +
    "sayfasının (primevideo.com/detail/…) https bağlantısı olur. Bağlantı olmadan da ekleyebilirim; o zaman hizmetin arama sayfası açılır.",
  otherService: (given: string, linked: string) => `Bağlantı ${linked} sayfası ama hizmet ${given} denmiş; listeye bir şey yazılmadı. Kullanıcıya hangisi olduğunu sor.`,
  empty: "Dizi listesi boş.",
  notListed: "Bu adla bir dizi listede yok; bir şey silinmedi.",
  failed: {
    invalid: "Bu kayıt geçerli değil; listeye bir şey yazılmadı.",
    cap: "Dizi listesi dolu; yeni dizi eklenmedi. Önce listeden bir dizi çıkarılmalı.",
    unknown: "Bu adla bir dizi listede yok; bir şey silinmedi.",
    unavailable: "Dizi listesi şu an okunamıyor; bir şey değişmedi.",
    write_failed: "Dizi listesi yazılamadı; bir şey değişmedi.",
  } satisfies Record<SeriesFailure, string>,
} as const;

const say = (text: string): LocalToolResult => ({ text, isError: true });
/** What a save on another service changes in the entry; the user must hear it. */
function serviceChange(old: Readonly<SeriesEntry> | undefined, service: WatchServiceId): string {
  if (!old || old.service === service) return "";
  return ` Önceki kaydın hizmeti ${WATCH_SERVICE_NAMES[old.service]}; yerine ${WATCH_SERVICE_NAMES[service]} yazılır${old.titleId !== undefined ? " ve eski sayfa kaydı silinir" : ""}.`;
}
const isService = (v: unknown): v is WatchServiceId => (WATCH_SERVICES as readonly unknown[]).includes(v);
const nameShape = z.string().min(1).max(MAX_SERIES_NAME).describe("Dizinin adı, kullanıcının söylediği gibi ama ek almadan ('Örnek Dizi'yi' değil 'Örnek Dizi').");

export function seriesTools(store: SeriesStore): LocalTool[] {
  return [
    {
      name: SERIES_SAVE,
      description:
        "Bir diziyi ya da filmi kullanıcının dizi listesine ekler ya da oradaki kaydını günceller ('X'i dizi listeme ekle, Anizium'da'; yeni sezonun " +
        "bağlantısı da böyle yenilenir). Bilgisayar kapalıyken de çalışır. Kullanıcı sayfanın bağlantısını verdiyse `link` olarak aynen ver; " +
        "bağlantıyı kendin bulma ya da uydurma. Hizmeti söylemediyse ve bağlantıdan da belli değilse sor. Yalnız kullanıcı isteyince çağır.",
      strict: true,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      shape: {
        name: nameShape,
        service: z.enum(WATCH_SERVICES).describe("'prime_video', 'hbo_max' ya da 'anizium'."),
        link: z.string().min(1).max(2_048).optional().describe("Kullanıcının mesajında verdiği sayfa bağlantısı."),
      },
      // Before the gate: what cannot be saved never becomes a card.
      async prepare(args) {
        const name = seriesName(String(args.name));
        if (name === undefined || !isService(args.service)) return say(SERIES_TEXT.badName);
        const link = args.link !== undefined ? parseSeriesLink(String(args.link)) : undefined;
        if (args.link !== undefined && !link) return say(SERIES_TEXT.badLink);
        const label = WATCH_SERVICE_NAMES[args.service];
        if (link && link.service !== args.service) return say(SERIES_TEXT.otherService(label, WATCH_SERVICE_NAMES[link.service]));
        const old = store.lookup(name);
        const change = old.status === "ok" ? serviceChange(old.entry, args.service) : "";
        return { plan: { summary: `"${name}" dizi listene eklensin mi? (${label}${link ? ", sayfa bağlantısıyla" : ""})${change}` } };
      },
      async handler(args) {
        const service = args.service as WatchServiceId;
        const link = args.link !== undefined ? parseSeriesLink(String(args.link)) : undefined;
        if (args.link !== undefined && link?.service !== service) return say(SERIES_TEXT.badLink);
        const r = await store.save({ name: String(args.name), service, ...(link ? { titleId: link.titleId } : {}) });
        if (!r.ok) return say(SERIES_TEXT.failed[r.reason]);
        const opens = r.entry.titleId !== undefined ? "Açması istenince dizinin sayfası açılır." : "Sayfa bağlantısı yok; açması istenince hizmetin arama sayfası açılır.";
        return { text: `${r.previous ? "Listedeki kayıt güncellendi" : "Dizi listesine eklendi"} (${WATCH_SERVICE_NAMES[service]}).${serviceChange(r.previous, service)} ${opens}`, isError: false };
      },
    },
    {
      name: SERIES_LIST,
      description: "Kullanıcının dizi listesini verir: adlar ve hizmetleri ('dizi listemde ne var'). Bilgisayar kapalıyken de çalışır.",
      strict: true,
      annotations: { readOnlyHint: true },
      shape: {},
      async handler() {
        const all = store.list();
        if (!all) return say(SERIES_TEXT.failed.unavailable);
        if (all.length === 0) return { text: SERIES_TEXT.empty, isError: false };
        const lines = all.map((e) => `- ${e.name} (${WATCH_SERVICE_NAMES[e.service]}${e.titleId !== undefined ? "" : ", yalnız arama"})`);
        return { text: `Dizi listesi (${all.length}):\n${externalText(EXTERNAL_SOURCES.series, lines.join("\n"))}`, isError: false };
      },
    },
    {
      name: SERIES_REMOVE,
      description: "Bir diziyi kullanıcının dizi listesinden çıkarır ('X'i listemden çıkar'). Yalnız kullanıcı isteyince çağır.",
      strict: true,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      shape: { name: nameShape },
      async prepare(args) {
        if (!store.list()) return say(SERIES_TEXT.failed.unavailable);
        const hit = store.lookup(String(args.name));
        if (hit.status === "none") return say(SERIES_TEXT.notListed);
        return { plan: { summary: `"${hit.entry.name}" dizi listenden çıkarılsın mı?`, data: hit.entry.key } };
      },
      async handler(_args, ctx) {
        const r = await store.remove(typeof ctx.prepared === "string" ? ctx.prepared : "");
        return r.ok ? { text: "Dizi listeden çıkarıldı.", isError: false } : say(SERIES_TEXT.failed[r.reason]);
      },
    },
  ];
}

/** The gateway source and its permission entry; levels fixed in code. */
export function seriesService(store: SeriesStore): { source: GatewaySource; def: ServiceDef } {
  return {
    source: { kind: "local", service: SERIES_SERVICE, tools: seriesTools(store) },
    def: {
      name: SERIES_SERVICE,
      kind: "series",
      enabled: true,
      permission: "confirm",
      tools: [
        { pattern: SERIES_LIST, level: "read" },
        { pattern: SERIES_SAVE, level: "write" },
        { pattern: SERIES_REMOVE, level: "write" },
      ],
      confirmInputs: {},
      targetCheck: true,
    },
  };
}
