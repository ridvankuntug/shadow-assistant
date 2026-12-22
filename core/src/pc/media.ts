/**
 * Media and volume on the PC (docs/11 T77; vault plan T77.2c): `pc_media` and `pc_volume`,
 * two `PcToolSpec`s of the shared flow (`tools.ts`, T30).
 *
 * | Tool        | Arguments                                                       | Level                          | Row (docs/11 D3)        |
 * |-------------|-----------------------------------------------------------------|--------------------------------|-------------------------|
 * | `pc_media`  | `op` (`pause` \| `play` \| `next` \| `previous`)                 | write                          | `media · system:media`  |
 * | `pc_volume` | `op` (`set` \| `up` \| `down` \| `mute` \| `unmute`), `percent` | write; `up` / `down` **ask**   | `volume · system:volume`|
 *
 * The tray runs them through SMTC and Core Audio (no media or volume keys), so both work while
 * the PC is locked and while a game is fullscreen: neither opens a window (no `opensWindow`, no
 * D8 rule). The relative ops ask through `prepare` (`PcResolution.confirm`, the T38 level rule for
 * relative volume: "sesi kıs" asks, "sesi yüzde 30 yap" does not); the action log writes
 * `confirm: "level"`. `percent` belongs to `set` and is then required: a `set` without it is
 * refused before the gate (for the model; tier 0 always has the number), and a `percent` given to
 * another op is dropped (the PC side would refuse it).
 *
 * The answer's `data` (tray `PcMedia.cs` / `PcVolume.cs`): media `{already?}` (pause with nothing
 * playing, play with something playing: nothing was sent), volume `{percent, muted, already?}`
 * after the call. `no_media`: no media session fits ("Bilgisayarda çalan bir şey yok.").
 *
 * Unnamed media wording is the PC (docs/11 Q5); a Home Assistant speaker or TV named by the user
 * is not (the descriptions say so).
 */
import { z } from "zod";
import type { PcTargetRef } from "./permissions.js";
import { PC_NO_FALLBACK, PC_NOT_HA } from "./tool-availability.js";
import type { PcResolution, PcToolSpec } from "./tools.js";

export const PC_MEDIA_TOOL = "pc_media";
export const PC_VOLUME_TOOL = "pc_volume";
export const PC_MEDIA_OPS = ["pause", "play", "next", "previous"] as const;
export const PC_VOLUME_OPS = ["set", "up", "down", "mute", "unmute"] as const;
export type PcMediaOp = (typeof PC_MEDIA_OPS)[number];
export type PcVolumeOp = (typeof PC_VOLUME_OPS)[number];
/** `up` / `down` move the level by this many points (tray `PcVolumeControl.Step`). */
export const PC_VOLUME_STEP = 10;

/** What the user hears (Turkish). */
export const PC_MEDIA_TEXT = {
  paused: "Duraklattım.",
  alreadyPaused: "Zaten duraklatılmış.",
  playing: "Devam ettiriyorum.",
  alreadyPlaying: "Zaten çalıyor.",
  next: "Sonraki parçaya geçtim.",
  previous: "Önceki parçaya döndüm.",
  level: (percent: number) => `Bilgisayarın sesi yüzde ${percent}.`,
  muted: "Bilgisayarın sesini kapattım.",
  alreadyMuted: "Ses zaten kapalı.",
  unmuted: "Bilgisayarın sesini açtım.",
  noMedia: "Bilgisayarda çalan bir şey yok.",
  /** The relative ops ask (T38 level rule). */
  confirmDown: `Bilgisayarın sesi ${PC_VOLUME_STEP} puan kısılsın mı?`,
  confirmUp: `Bilgisayarın sesi ${PC_VOLUME_STEP} puan açılsın mı?`,
} as const;

const MEDIA_REF: PcTargetRef = { action: "media", kind: "system", id: "media", label: "Medya kontrolü" };
const VOLUME_REF: PcTargetRef = { action: "volume", kind: "system", id: "volume", label: "Bilgisayarın sesi" };


/** Not a Home Assistant media player: only when the user named none (docs/11 Q5). */
const NOT_HA_MEDIA =
  "Kullanıcı bir hoparlör, TV ya da başka bir medya cihazı adı söylemediyse müzik, video ve ses komutları bilgisayar içindir; " +
  "adıyla söylenen bir Home Assistant medya cihazı için bu aracı kullanma.";

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function mediaDone(data: unknown, params: Record<string, unknown> | undefined): string {
  const already = record(data).already === true;
  switch (params?.op) {
    case "pause":
      return already ? PC_MEDIA_TEXT.alreadyPaused : PC_MEDIA_TEXT.paused;
    case "play":
      return already ? PC_MEDIA_TEXT.alreadyPlaying : PC_MEDIA_TEXT.playing;
    case "next":
      return PC_MEDIA_TEXT.next;
    case "previous":
      return PC_MEDIA_TEXT.previous;
    default:
      return "Tamam.";
  }
}

const isPercent = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100;

function volumeDone(data: unknown, params: Record<string, unknown> | undefined): string {
  const d = record(data);
  switch (params?.op) {
    case "mute":
      return d.already === true ? PC_MEDIA_TEXT.alreadyMuted : PC_MEDIA_TEXT.muted;
    case "unmute":
      return PC_MEDIA_TEXT.unmuted;
    case "set":
    case "up":
    case "down": {
      // The level after the call, as the PC reports it; for `set` the asked level when the answer has none.
      const percent = isPercent(d.percent) ? d.percent : params.op === "set" && isPercent(params.percent) ? params.percent : undefined;
      return percent !== undefined ? PC_MEDIA_TEXT.level(percent) : "Tamam.";
    }
    default:
      return "Tamam.";
  }
}

export const PC_MEDIA_SPEC: PcToolSpec = {
  name: PC_MEDIA_TOOL,
  action: "media",
  label: MEDIA_REF.label,
  level: "write",
  description:
    "Kullanıcının Windows bilgisayarında çalan müziği / videoyu kontrol eder (tarayıcıdaki YouTube, YouTube Music, " +
    "oynatıcılar). op: 'pause' = duraklat / müziği durdur (çalan her şeyi duraklatır; çalan yoksa bir şey yapmaz), " +
    "'play' = devam ettir, 'next' = sonraki parça, 'previous' = önceki parça. Bilgisayar kilitliyken ve oyun tam " +
    `ekrandayken de çalışır. Yeni bir şey aramak / açmak için değil (onun için pc_youtube). ${NOT_HA_MEDIA} ${PC_NOT_HA}`,
  done: "Tamam.",
  doneText: mediaDone,
  codes: { no_media: `${PC_MEDIA_TEXT.noMedia} ${PC_NO_FALLBACK}` },
  userCodes: { no_media: PC_MEDIA_TEXT.noMedia },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  shape: {
    op: z.enum(PC_MEDIA_OPS).describe("pause | play | next | previous"),
  },
  resolve(args): PcResolution {
    return { ok: true, ref: MEDIA_REF, params: { op: args.op } };
  },
};

export const PC_VOLUME_SPEC: PcToolSpec = {
  name: PC_VOLUME_TOOL,
  action: "volume",
  label: VOLUME_REF.label,
  level: "write",
  description:
    "Kullanıcının Windows bilgisayarının ses düzeyini ayarlar (varsayılan çıkış aygıtı). op: 'set' = yüzde `percent` yap " +
    "(0-100, yalnız set ile ve o zaman zorunlu; sessizdeyse sesi de açar), 'up' / 'down' = " +
    `${PC_VOLUME_STEP} puan aç / kıs (sistem önce kullanıcıya sorar; 'up' sessizdeyse sesi de açar), 'mute' = sesi kapat / ` +
    "sessize al, 'unmute' = sesi geri aç. 'Sesi kıs' için down, 'sesi aç / artır' için up kullan; bir yüzde söylendiyse set. " +
    `Bilgisayar kilitliyken ve oyun tam ekrandayken de çalışır. ${NOT_HA_MEDIA} ${PC_NOT_HA}`,
  done: "Tamam.",
  doneText: volumeDone,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  shape: {
    op: z.enum(PC_VOLUME_OPS).describe("set | up | down | mute | unmute"),
    percent: z.number().int().min(0).max(100).optional().describe("0-100; set only, then required"),
  },
  resolve(args): PcResolution {
    const op = args.op as PcVolumeOp;
    if (op === "set") {
      if (!isPercent(args.percent)) {
        return {
          ok: false,
          decision: "failed",
          text: "pc_volume set needs percent (an integer 0-100). Ask the user which level they want; nothing was changed.",
        };
      }
      return { ok: true, ref: VOLUME_REF, params: { op, percent: args.percent } };
    }
    // `percent` is for `set` only: dropped here (the PC side refuses it).
    if (op === "up" || op === "down") {
      return { ok: true, ref: VOLUME_REF, params: { op }, confirm: true, summary: op === "up" ? PC_MEDIA_TEXT.confirmUp : PC_MEDIA_TEXT.confirmDown };
    }
    return { ok: true, ref: VOLUME_REF, params: { op } };
  },
};

/** Both specs, in the order of `pcToolSpecs`. */
export const PC_MEDIA_TOOL_SPECS: readonly PcToolSpec[] = [PC_MEDIA_SPEC, PC_VOLUME_SPEC];
