/**
 * The Core address the connect screen starts with when none is stored
 * (docs/13 §4.1, T11.6). A stored address always wins (App passes it as
 * `initialUrl`); this is only the prefilled value, the user can change it.
 */
import type { ClientKind } from "../protocol/types.ts";

/** Today's default: the Core on the same PC (tray UiServer, `npm run dev`, Android before it is set up). */
export const DEFAULT_CORE_URL = "ws://localhost:8700/ws";

/** The Android shell's own asset origin (WebViewAssetLoader.DEFAULT_DOMAIN): https, but not a Core. */
const ANDROID_ASSET_HOST = "appassets.androidplatform.net";

/**
 * `wss://<same host>/ws` when the page is a browser page served over HTTPS
 * (the Pi Core's TLS listener serves the UI and `/ws` on the same origin);
 * otherwise DEFAULT_CORE_URL. The Android WebView (its own https asset origin)
 * and every http page (the tray's http://localhost, the dev server) keep the
 * old default.
 */
export function defaultCoreUrl(clientKind: ClientKind, location: Pick<Location, "protocol" | "host" | "hostname"> | undefined): string {
  if (clientKind !== "web" || !location) return DEFAULT_CORE_URL;
  if (location.protocol !== "https:" || !location.host) return DEFAULT_CORE_URL;
  if (location.hostname.toLowerCase() === ANDROID_ASSET_HOST) return DEFAULT_CORE_URL;
  return `wss://${location.host}/ws`;
}

/**
 * Query parameter the tray puts on the development UI's address
 * (`http://localhost:8703/?core=ws%3A%2F%2F127.0.0.1%3A8710%2Fws`, plan 8.5),
 * so the development Core's address need not be typed in.
 */
export const TRAY_CORE_PARAM = "core";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Lowest port taken from the URL: below it are the well-known ports, never a Core. */
const MIN_TRAY_CORE_PORT = 1024;
/** Longer than any valid value (`ws://localhost:65535/ws` is 23 characters). */
const MAX_TRAY_CORE_LENGTH = 64;
/**
 * The only shape taken, checked on the raw text before parsing: the URL parser
 * would otherwise turn `ws://@127.1:8710/x/../ws?` into an accepted address.
 */
const TRAY_CORE_SHAPE = /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{3,4})\/ws$/;

/**
 * The Core address the tray passed in the page's query (TRAY_CORE_PARAM), or
 * null. It is taken only when all of these hold, so a crafted link can never
 * point the UI (and its stored token) anywhere but a local port:
 * - a browser page (`web`) served over `http:` from a loopback host (the
 *   tray's UiServer, `npm run dev`); never on the Pi's https origin or Android;
 * - the parameter appears exactly once and is short;
 * - the raw text is exactly `ws://<localhost|127.0.0.1|[::1]>:<port>/ws`
 *   (lower case, no user info, query, fragment or other path; checked before
 *   parsing, so no parser normalisation can widen it), port 1024-65535, and it
 *   parses to the same parts.
 * The value returned is rebuilt from the parsed parts, never the raw text.
 * It is used for this page only; the caller does not store it (App).
 */
export function trayCoreUrl(
  clientKind: ClientKind,
  location: Pick<Location, "protocol" | "hostname" | "search"> | undefined,
): string | null {
  if (clientKind !== "web" || !location) return null;
  if (location.protocol !== "http:" || !LOOPBACK_HOSTS.has(location.hostname.toLowerCase())) return null;
  let values: string[];
  try {
    values = new URLSearchParams(location.search).getAll(TRAY_CORE_PARAM);
  } catch {
    return null;
  }
  if (values.length !== 1) return null;
  const raw = values[0];
  if (raw.length === 0 || raw.length > MAX_TRAY_CORE_LENGTH || !TRAY_CORE_SHAPE.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "ws:") return null;
  const host = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return null;
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/ws") return null;
  // `url.port` is "" for the scheme's default (80), which is below the minimum anyway.
  if (!/^\d{1,5}$/.test(url.port)) return null;
  const port = Number(url.port);
  if (port < MIN_TRAY_CORE_PORT || port > 65535) return null;
  return `ws://${host}:${port}/ws`;
}
