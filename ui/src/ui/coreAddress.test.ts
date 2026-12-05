/**
 * Default Core address (T11.6): the page's own origin when a browser loads the
 * UI over HTTPS (the Pi's TLS listener); today's default everywhere else.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectScreen } from "./ConnectScreen.tsx";
import { DEFAULT_CORE_URL, defaultCoreUrl, TRAY_CORE_PARAM, trayCoreUrl } from "./coreAddress.ts";

const loc = (href: string) => {
  const u = new URL(href);
  return { protocol: u.protocol, host: u.host, hostname: u.hostname };
};

describe("defaultCoreUrl", () => {
  it("browser page over https: wss to the same host and port", () => {
    expect(defaultCoreUrl("web", loc("https://192.0.2.10:8743/"))).toBe("wss://192.0.2.10:8743/ws");
    expect(defaultCoreUrl("web", loc("https://192.0.2.10/index.html?x=1#notifications"))).toBe("wss://192.0.2.10/ws");
    expect(defaultCoreUrl("web", loc("https://[fd00::a]:8743/"))).toBe("wss://[fd00::a]:8743/ws");
  });

  it("http pages keep today's default (tray UiServer, dev server)", () => {
    expect(defaultCoreUrl("web", loc("http://localhost:8703/"))).toBe(DEFAULT_CORE_URL);
    expect(defaultCoreUrl("web", loc("http://127.0.0.1:5173/"))).toBe(DEFAULT_CORE_URL);
    expect(DEFAULT_CORE_URL).toBe("ws://localhost:8700/ws");
  });

  it("the Android WebView keeps today's default, also with the web adapter fallback", () => {
    expect(defaultCoreUrl("android", loc("https://appassets.androidplatform.net/assets/ui/index.html"))).toBe(DEFAULT_CORE_URL);
    expect(defaultCoreUrl("web", loc("https://appassets.androidplatform.net/assets/ui/index.html"))).toBe(DEFAULT_CORE_URL);
    expect(defaultCoreUrl("android", loc("https://192.0.2.10:8743/"))).toBe(DEFAULT_CORE_URL);
  });

  it("no location or another scheme: today's default", () => {
    expect(defaultCoreUrl("web", undefined)).toBe(DEFAULT_CORE_URL);
    expect(defaultCoreUrl("web", loc("file:///C:/ui/index.html"))).toBe(DEFAULT_CORE_URL);
  });
});

describe("ConnectScreen address field", () => {
  const render = (initialUrl: string, defaultUrl?: string) =>
    renderToStaticMarkup(
      createElement(ConnectScreen, { initialUrl, initialToken: "", defaultUrl, onSubmit: () => {} }),
    );

  it("prefills the given default when nothing is stored", () => {
    const html = render("", "wss://192.0.2.10:8743/ws");
    expect(html).toContain('value="wss://192.0.2.10:8743/ws"');
    expect(html).toContain('placeholder="wss://192.0.2.10:8743/ws"');
  });

  it("a stored address wins over the default", () => {
    expect(render("ws://192.0.2.20:8700/ws", "wss://192.0.2.10:8743/ws")).toContain('value="ws://192.0.2.20:8700/ws"');
  });

  it("without a default: today's ws://localhost:8700/ws", () => {
    expect(render("")).toContain(`value="${DEFAULT_CORE_URL}"`);
  });
});

describe("trayCoreUrl (the tray passes the development Core's address, plan 8.5)", () => {
  const page = (href: string) => {
    const u = new URL(href);
    return { protocol: u.protocol, hostname: u.hostname, search: u.search };
  };
  const withCore = (value: string, base = "http://localhost:8703/") =>
    page(`${base}?${TRAY_CORE_PARAM}=${encodeURIComponent(value)}`);

  it("takes a loopback ws address on the tray's page, rebuilt from its parts", () => {
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:8710/ws"))).toBe("ws://127.0.0.1:8710/ws");
    expect(trayCoreUrl("web", withCore("ws://localhost:8710/ws"))).toBe("ws://localhost:8710/ws");
    expect(trayCoreUrl("web", withCore("ws://[::1]:8710/ws"))).toBe("ws://[::1]:8710/ws");
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:1024/ws"))).toBe("ws://127.0.0.1:1024/ws");
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:65535/ws"))).toBe("ws://127.0.0.1:65535/ws");
  });

  it("works on every loopback page served over http, next to a panel hash", () => {
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:8710/ws", "http://127.0.0.1:5173/"))).toBe("ws://127.0.0.1:8710/ws");
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:8710/ws", "http://[::1]:8703/"))).toBe("ws://127.0.0.1:8710/ws");
    const u = new URL("http://localhost:8703/?core=ws%3A%2F%2F127.0.0.1%3A8710%2Fws#dev");
    expect(trayCoreUrl("web", { protocol: u.protocol, hostname: u.hostname, search: u.search })).toBe("ws://127.0.0.1:8710/ws");
  });

  it("no parameter, or no page: null (the stored address is used)", () => {
    expect(trayCoreUrl("web", page("http://localhost:8703/"))).toBeNull();
    expect(trayCoreUrl("web", page("http://localhost:8703/?other=1"))).toBeNull();
    expect(trayCoreUrl("web", undefined)).toBeNull();
  });

  it("ignored outside a loopback http page: the Pi's https origin, other hosts, Android", () => {
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:8710/ws", "https://192.0.2.10:8743/"))).toBeNull();
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:8710/ws", "https://localhost:8703/"))).toBeNull();
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:8710/ws", "http://192.0.2.10:8703/"))).toBeNull();
    expect(trayCoreUrl("web", withCore("ws://127.0.0.1:8710/ws", "http://localhost.example:8703/"))).toBeNull();
    expect(trayCoreUrl("android", withCore("ws://127.0.0.1:8710/ws"))).toBeNull();
  });

  it("refuses addresses that are not loopback", () => {
    for (const value of [
      "ws://192.0.2.10:8710/ws",
      "ws://example.com:8710/ws",
      "ws://localhost.example.com:8710/ws",
      "ws://127.0.0.1.example.com:8710/ws",
      "ws://[fd00::1]:8710/ws",
      "ws://0.0.0.0:8710/ws",
      "ws://127.0.0.2:8710/ws",
      "ws://127.1:8710/ws",
      "ws://0x7f.0.0.1:8710/ws",
      "ws://[0:0:0:0:0:0:0:1]:8710/ws",
      "ws://LOCALHOST:8710/ws",
    ]) {
      expect(trayCoreUrl("web", withCore(value)), value).toBeNull();
    }
  });

  it("refuses other schemes, user info, other paths, query, fragment and odd ports", () => {
    for (const value of [
      "wss://127.0.0.1:8710/ws",
      "http://127.0.0.1:8710/ws",
      "javascript:alert(1)",
      "//127.0.0.1:8710/ws",
      "127.0.0.1:8710",
      "ws://user:pw@127.0.0.1:8710/ws",
      "ws://user@127.0.0.1:8710/ws",
      "ws://127.0.0.1:8710/",
      "ws://127.0.0.1:8710",
      "ws://127.0.0.1:8710/other",
      "ws://127.0.0.1:8710/ws/",
      "ws://127.0.0.1:8710/ws?x=1",
      "ws://127.0.0.1:8710/ws#x",
      "ws://127.0.0.1:8710/ws?",
      "ws://127.0.0.1:8710/ws#",
      "ws://@127.0.0.1:8710/ws",
      "ws://:@127.0.0.1:8710/ws",
      "ws://127.0.0.1:8710/other/../ws",
      "ws://127.0.0.1:8710/./ws",
      "ws://127.0.0.1:8710/%77s",
      "ws://127.0.0.1:08710/ws",
      " ws://127.0.0.1:8710/ws",
      "ws://127.0.0.1:8710/ws ",
      "WS://127.0.0.1:8710/ws",
      "ws://127.0.0.1/ws",
      "ws://127.0.0.1:80/ws",
      "ws://127.0.0.1:1023/ws",
      "ws://127.0.0.1:65536/ws",
      "ws://127.0.0.1:0/ws",
      "",
      `ws://127.0.0.1:8710/ws${" ".repeat(60)}`,
    ]) {
      expect(trayCoreUrl("web", withCore(value)), JSON.stringify(value)).toBeNull();
    }
  });

  it("refuses the parameter given twice", () => {
    const search = `?core=${encodeURIComponent("ws://127.0.0.1:8710/ws")}&core=${encodeURIComponent("ws://127.0.0.1:8711/ws")}`;
    expect(trayCoreUrl("web", { protocol: "http:", hostname: "localhost", search })).toBeNull();
  });
});
