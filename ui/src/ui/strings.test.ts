import { describe, expect, it } from "vitest";
import {
  CONNECTION_LABEL,
  connectionLabel,
  reconnectNoticeText,
  connectionMessage,
  DEV_ACTION_LABEL,
  DEV_CAUSE_TITLE,
  DEV_INPUT_LABEL,
  devRecognizedText,
  devRouteText,
  devActionLabel,
  devConfirmText,
  devDomainsText,
  devErrorText,
  devKindText,
  devNoteMetaText,
  devCommandText,
  devPatternText,
  devRuleDetails,
  devStatusText,
  devToolText,
  memoryCharsText,
  notificationSourceText,
  notificationsErrorText,
  notificationsUnreadText,
  memoryErrorText,
  memoryWarningText,
  PHASE_LABEL,
  stageLabel,
  stageOffline,
  pcWakeText,
  waitText,
} from "./strings.ts";

describe("memory panel texts", () => {
  it("known warnings in Turkish, with the topic title when known", () => {
    const titles = { tercihler: "Tercihler" };
    expect(memoryWarningText({ code: "note_over_budget", topic: "tercihler" }, titles)).toBe("“Tercihler” notu önerilen boyutu aştı.");
    expect(memoryWarningText({ code: "note_full", topic: "ev" }, titles)).toBe("“ev” notu dolu; bu konuya yeni bilgi eklenmiyor.");
    expect(memoryWarningText({ code: "note_full:tercihler" }, titles)).toContain("“Tercihler” notu dolu");
    expect(memoryWarningText({ code: "memory_full" })).toMatch(/^Hafıza dolu/);
    expect(memoryWarningText({ code: "brief_over_budget" })).toMatch(/^Kısa özet/);
  });

  it("unknown warning codes as free text", () => {
    expect(memoryWarningText({ code: "disk_slow" })).toBe("Uyarı: disk_slow");
    expect(memoryWarningText({ code: "odd", topic: "ev" })).toBe("Uyarı: odd (ev)");
  });

  it("errors: local timeout/connection, bad_request, otherwise the notice text", () => {
    expect(memoryErrorText("timeout")).toMatch(/yanıt vermedi/);
    expect(memoryErrorText("connection")).toMatch(/Bağlantı koptu/);
    expect(memoryErrorText("bad_request", "unknown entryId")).toMatch(/Listeyi yenile/);
    expect(memoryErrorText("internal")).toBe("Çekirdekte beklenmeyen bir hata oluştu.");
    expect(memoryErrorText("weird", "boom")).toBe("Hata: boom");
  });

  it("character counts", () => {
    expect(memoryCharsText(412, 800)).toBe("412 / 800 karakter");
    expect(memoryCharsText(96)).toBe("96 karakter");
  });
});

describe("development panel texts", () => {
  it("rule pattern with Turkish slots, action label and details", () => {
    expect(devPatternText(["<ad>", "yüzde", "<sayi>", "yap"])).toBe("‹cihaz› yüzde ‹sayı› yap");
    expect(devToolText("light__HassLightSet")).toBe("parlaklık ayarla");
    expect(devToolText("intent__HassTurnOff")).toBe("kapat");
    expect(devToolText("x__Other")).toBe("x__Other");
    expect(devDomainsText(["light", "media_player", "fan"])).toBe("ışık, medya oynatıcı, fan");
    expect(
      devRuleDetails({ tokens: ["<ad>"], tool: "light__HassLightSet", domains: ["light"], numberRange: { min: 20, max: 80 }, observations: 3 }),
    ).toEqual(["Eylem: parlaklık ayarla", "Cihaz türü: ışık", "Sayı aralığı: 20–80", "3 kez görüldü"]);
    expect(devRuleDetails({ tokens: ["<ad>"], tool: "intent__HassTurnOn", domains: [], observations: 1 })).toEqual([
      "Eylem: aç",
      "1 kez görüldü",
    ]);
  });

  it("a PC phrasing (T37): its slot, its action, no device type", () => {
    expect(devPatternText(["bana", "<hedef>", "açıver"])).toBe("bana ‹hedef› açıver");
    expect(devRuleDetails({ tokens: ["<hedef>", "açıver"], tool: "pc_open_app", domains: [], observations: 3 })).toEqual([
      "Eylem: bilgisayarda uygulama aç",
      "3 kez görüldü",
    ]);
    expect(devToolText("pc_play_game")).toBe("bilgisayarda oyun aç");
    expect(devToolText("pc_open_site")).toBe("bilgisayarda site aç");
  });

  it("rule results: none yet, too few for a rate, a rate (T75)", () => {
    const rule = { tokens: ["<ad>"], tool: "intent__HassTurnOn", domains: [], observations: 3 };
    const lines = (results: { worked: number; mixed: number; failed: number; unknown: number }, hitRate?: number) =>
      devRuleDetails({ ...rule, results, ...(hitRate !== undefined ? { hitRate } : {}) }).slice(2);
    expect(lines({ worked: 0, mixed: 0, failed: 0, unknown: 0 })).toEqual(["Sonuç: henüz kayıt yok"]);
    expect(lines({ worked: 2, mixed: 0, failed: 1, unknown: 4 })).toEqual([
      "Sonuç: 2 işe yaradı, 0 karışık, 1 olmadı, 4 bilinmiyor",
      "İsabet: az veri (bilinen 3 sonuç), oran için erken",
    ]);
    expect(lines({ worked: 4, mixed: 1, failed: 0, unknown: 0 }, 80)[1]).toBe("İsabet: %80 (bilinen 5 sonuç)");
  });

  it("statuses and kinds in Turkish; unknown values as-is", () => {
    expect(devStatusText("candidate")).toBe("aday");
    expect(devStatusText("brand_new")).toBe("brand_new");
    expect(devKindText("missing_capability")).toBe("Eksik yetenek");
    expect(devKindText("future_kind")).toBe("future_kind");
    expect(DEV_ACTION_LABEL).toEqual({ add_rule: "Kuralı ekle", ignore: "Yok say", fixed: "Düzeltildi", remove_rule: "Kaldır", accept: "Kabul", cause_stt: "Ses tanıma", cause_understanding: "Anlama" });
    expect(devKindText("ha_urgency")).toBe("Ev uyarısı aciliyet önerisi");
    expect(devKindText("misunderstood")).toBe("Yanlış anlaşılan komut");
    expect(DEV_ACTION_LABEL.cause_stt).toBe("Ses tanıma");
    expect(devActionLabel("cause_understanding", "open")).toBe("Anlama");
    expect(DEV_INPUT_LABEL).toEqual({ voice: "Sesli", text: "Yazılı" });
    expect(Object.values(DEV_CAUSE_TITLE)).toEqual(["Belirlenmedi", "Ses tanıma hatası", "Anlama hatası"]);
    expect(devRecognizedText("salonu aç")).toBe("tanınan metin: “salonu aç”");
    expect(devRecognizedText("salonu…")).toBe("tanınan metin: “salonu…” (kısaltılmış olabilir)");
    expect(devRouteText(0, "lights_on")).toBe("katman 0 · kural lights_on");
    expect(devRouteText(2)).toBe("katman 2");
    expect(devRouteText(undefined, "x")).toBe("kural x");
    expect(devRouteText()).toBe("");
    expect(devKindText("unknown_name")).toBe("Bilinmeyen ad"); // T51: the Core's tier-0 name note
    expect(devConfirmText("accept", "open")).toBeNull(); // "Kabul" asks nothing more: the suggestion is the question
  });

  it("T7.w.8: \"Yeniden aç\" on a suspended rule; add, re-open and remove ask first, the others do not", () => {
    expect(devActionLabel("add_rule", "candidate")).toBe("Kuralı ekle");
    expect(devActionLabel("add_rule", "suspended")).toBe("Yeniden aç");
    expect(devActionLabel("remove_rule", "active")).toBe("Kaldır");
    expect(devActionLabel("ignore", "suspended")).toBe("Yok say");
    expect(devConfirmText("add_rule", "candidate")?.yes).toBe("Evet, ekle");
    expect(devConfirmText("add_rule", "suspended")?.yes).toBe("Evet, yeniden aç");
    expect(devConfirmText("remove_rule", "active")).toMatchObject({ yes: "Evet, kaldır" });
    expect(devConfirmText("remove_rule", "active")?.question).toMatch(/kaldırılsın mı/);
    expect(devConfirmText("ignore", "candidate")).toBeNull();
    expect(devConfirmText("fixed", "open")).toBeNull();
  });

  it("errors: local timeout/connection, unknown_item, not_allowed, otherwise the notice text", () => {
    expect(devErrorText("timeout")).toMatch(/yanıt vermedi/);
    expect(devErrorText("connection")).toMatch(/Bağlantı koptu/);
    expect(devErrorText("unknown_item")).toMatch(/Listeyi yenile/);
    expect(devErrorText("not_allowed")).toMatch(/yetkisi yok/);
    expect(devErrorText("internal")).toBe("Çekirdekte beklenmeyen bir hata oluştu.");
    expect(devErrorText("weird", "boom")).toBe("Hata: boom");
  });
});

describe("notification inbox texts", () => {
  it("source labels (unknown as-is), unread count and error texts", () => {
    expect(notificationSourceText("device-state")).toBe("Cihaz durumu");
    expect(notificationSourceText("turn")).toBe("Yanıt");
    expect(notificationSourceText("pc-wake")).toBe("Bilgisayarı uyandırma");
    expect(notificationSourceText("yeni-kaynak")).toBe("yeni-kaynak");
    expect(notificationsUnreadText(3)).toBe("3 okunmamış bildirim");
    expect(notificationsErrorText("timeout")).toContain("yanıt vermedi");
    expect(notificationsErrorText("unknown_item")).toContain("artık yok");
    expect(notificationsErrorText("notifications_unavailable")).toBe("Bildirimler okunamadı.");
  });
});

describe("stage label", () => {
  it("says Hazır only while connected", () => {
    expect(stageLabel("idle", "connected")).toBe("Hazır");
    for (const status of ["connecting", "authenticating", "reconnecting", "unauthorized", "incompatible", "closed"] as const) {
      expect(stageLabel("idle", status)).not.toBe(PHASE_LABEL.idle);
    }
  });

  it("shows the connection state while disconnected and idle", () => {
    expect(stageLabel("idle", "connecting")).toBe("Bağlanıyor…");
    expect(stageLabel("idle", "authenticating")).toBe("Bağlanıyor…");
    expect(stageLabel("idle", "reconnecting")).toBe("Bağlanılamadı");
    expect(stageLabel("idle", "unauthorized")).toBe("Bağlanılamadı");
    expect(stageLabel("idle", "incompatible")).toBe("Sürüm uyumsuz");
    expect(stageLabel("idle", "closed")).toBe("Bağlı değil");
  });

  it("marks only the connection-state labels as offline", () => {
    expect(stageOffline("idle", "reconnecting")).toBe(true);
    expect(stageOffline("idle", "connected")).toBe(false);
    expect(stageOffline("speaking", "reconnecting")).toBe(false);
  });

  it("keeps a running phase's own label", () => {
    expect(stageLabel("speaking", "reconnecting")).toBe("Konuşuyorum");
    expect(stageLabel("thinking", "connected")).toBe("Düşünüyorum");
  });
});

describe("dev note meta text", () => {
  it("shows status and count, and the last-seen part only when present", () => {
    expect(devNoteMetaText("open", 3, "")).toBe("açık · 3 kez");
    expect(devNoteMetaText("fixed", 1, "12:30")).toBe("düzeltildi · 1 kez · son: 12:30");
  });
});

describe("dev command text (T69)", () => {
  it("names the newest command, the older ones, and the time only when known", () => {
    expect(devCommandText("salonu aç", "10 Ara 20:00", true)).toBe("son komut: “salonu aç” (10 Ara 20:00)");
    expect(devCommandText("salonu aç", "", false)).toBe("önceki: “salonu aç”");
  });
});

describe("connection label (T44)", () => {
  it("a retry before the first welcome is not a lost connection", () => {
    expect(connectionLabel("reconnecting", false)).toBe("Bağlanılamadı");
    expect(connectionLabel("reconnecting", true)).toBe("Bağlantı koptu");
  });

  it("every other status keeps its label", () => {
    for (const status of ["connecting", "authenticating", "connected", "unauthorized", "incompatible", "closed"] as const) {
      expect(connectionLabel(status, false)).toBe(CONNECTION_LABEL[status]);
      expect(connectionLabel(status, true)).toBe(CONNECTION_LABEL[status]);
    }
  });
});

describe("reconnect notice (T63)", () => {
  it("carries the countdown that left the top bar", () => {
    expect(reconnectNoticeText(2_400)).toBe("Çekirdeğe ulaşılamıyor; 3 sn içinde yeniden denenecek.");
    expect(reconnectNoticeText(undefined)).toBe("Çekirdeğe ulaşılamıyor.");
  });
});

describe("connection message box (T64.5)", () => {
  const base = { connectedOnce: true, coreUrl: "ws://192.168.1.20:8700/ws", attempt: 3 };

  it("titles with the top bar's short status", () => {
    expect(connectionMessage(base).title).toBe("Bağlantı koptu");
    expect(connectionMessage({ ...base, connectedOnce: false }).title).toBe("Bağlanılamadı");
  });

  it("says why, the address, what is being tried and what to do, one per line", () => {
    const lines = connectionMessage(base).text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^Çekirdekle bağlantı kesildi\./);
    expect(lines[1]).toBe("Adres: ws://192.168.1.20:8700/ws");
    expect(lines[2]).toBe("3 deneme başarısız oldu; kendiliğinden yeniden deneniyor.");
    expect(lines[3]).toContain("“Şimdi dene”");
    expect(lines[3]).toContain("Bağlantı ayarları");
    expect(lines[3]).not.toContain("uyandır");
  });

  it("mentions a wrong address when nothing was ever connected", () => {
    expect(connectionMessage({ ...base, connectedOnce: false }).text.split("\n")[0]).toContain("adres yanlış");
  });

  it("never offers the wake: it goes through the Core, which cannot be reached now (T65.2)", () => {
    expect(connectionMessage({ ...base, connectedOnce: false }).text).not.toContain("uyandır");
  });

  it("drops the count before any failed attempt", () => {
    expect(connectionMessage({ ...base, attempt: 0 }).text.split("\n")[2]).toBe("Kendiliğinden yeniden deneniyor.");
  });
});

describe("Bilgisayarı uyandır message (T65.2)", () => {
  it("shows the Core's own text as is", () => {
    expect(pcWakeText({ kind: "rate_limited", message: "Çekirdeğin metni.", retryAfterS: 30 })).toBe("Çekirdeğin metni.");
  });

  it("waits in seconds below a minute, whole minutes (rounded up) from 60 s on", () => {
    expect(waitText(0.2)).toBe("1 saniye");
    expect(waitText(45)).toBe("45 saniye");
    expect(waitText(60)).toBe("1 dakika");
    expect(waitText(61)).toBe("2 dakika");
    expect(waitText(240)).toBe("4 dakika");
  });

  it("without the Core's text: locked / rate_limited say the wait, sent says how long the PC needs", () => {
    expect(pcWakeText({ kind: "locked", message: "", retryAfterS: 600 })).toBe(
      "Uyandırma servisi çekirdeği yanlış anahtar denemeleri yüzünden geçici olarak kilitledi; istek gönderilmedi. Yaklaşık 10 dakika sonra tekrar denenebilir.",
    );
    expect(pcWakeText({ kind: "locked", message: "" })).not.toContain("Yaklaşık");
    expect(pcWakeText({ kind: "rate_limited", message: "", retryAfterS: 45 })).toContain("yaklaşık 45 saniye sonra gönderilebilir");
    expect(pcWakeText({ kind: "rate_limited", message: "" })).toContain("biraz bekle");
    expect(pcWakeText({ kind: "sent", message: "", waitS: 240 })).toBe(
      "Uyandırma isteği gönderildi. Bilgisayarın açılması birkaç dakika sürebilir (en fazla yaklaşık 4 dakika).",
    );
    expect(pcWakeText({ kind: "sent", message: "" })).toBe("Uyandırma isteği gönderildi. Bilgisayarın açılması birkaç dakika sürebilir.");
  });

  it("has a text for every outcome, and one for an unknown kind", () => {
    for (const kind of [
      "sending",
      "offline",
      "no_answer",
      "connection_lost",
      "unreachable",
      "not_configured",
      "rejected",
      "failed",
      "read_only",
      "something_new",
    ]) {
      expect(pcWakeText({ kind, message: "" }).length).toBeGreaterThan(10);
    }
    expect(pcWakeText({ kind: "offline", message: "" })).toContain("Çekirdeğe bağlı değil");
    expect(pcWakeText({ kind: "something_new", message: "" })).toBe(pcWakeText({ kind: "failed", message: "" }));
  });
});
