# 22 - The Core's proof before a plain connection (T104)

Status: built (2026-12-30), live check open. All values in this document are invented.

## Why

The phone reaches the Core at a home address (plain `ws://` / `http://`, a private LAN IP) or an away address
(Tailscale, TLS), with one device token. On a foreign Wi-Fi another host may own that private IP and answer `/health`
like a Core. So the Core shows that it knows the token before the phone sends the token or any data over a plain
connection.

## Protocol

`K` = SHA-256 of the token (UTF-8). It is the digest the Core keeps anyway; the Core keeps no raw token.

`POST http://<core-host>:<CORE_PORT>/device/prove`, `Content-Type: application/json`, no `Authorization`:

```json
{"nonce":"<64 lower-case hex digits>","mac":"<64 lower-case hex digits>"}
```

- `nonce`: 32 random bytes, new for every request.
- `mac`: HMAC-SHA256(`K`, `"shadow-prove-1 phone\n"` + nonce), as hex. The nonce is signed as its hex text.

Answers, checked in this order:

| Status | Body | When |
|---|---|---|
| `405` | `{"error":"method_not_allowed"}`, `Allow: POST` | any other method |
| `415` | `{"error":"unsupported_media_type"}` | not `application/json` |
| `413` | `{"error":"payload_too_large"}` | body over 1024 bytes |
| `400` | `{"error":"bad_request","message":"…"}` | not JSON, or `nonce` / `mac` malformed |
| `401` | `{"error":"unauthorized","service":"core"}` | no device token made this `mac`, or the device may not be a normal client (`CORE_DEV_ROLE_DEVICES`) |
| `200` | `{"service":"core","mac":"<hex>"}` | `mac` = HMAC-SHA256(`K`, `"shadow-prove-1 core\n"` + nonce) |

- The Core signs only for someone who already knows a token, so nobody can use it to collect signatures. The two
  labels differ, so neither side's `mac` can be sent back as the other's.
- Every device's digest is compared, in constant time. A refused request logs one line without values, an accepted one none.
- The route is there in every role, on the plain listeners only (as `/device/state`). A body that does not arrive
  within 10 s drops the connection.

## The phone

| Address | "The Core answers" means |
|---|---|
| TLS (`wss://`) | `GET /health` says `"service":"core"`, as before: the certificate names the host |
| plain (`ws://`) | a valid proof |

The scheme decides, not the home or away slot: the away address may be plain too. `401` with `"service":"core"` = a Core
that does not know this token. Anything else (also `404` of an older Core) = not the Core. Redirects are not followed.

- **App open** (`CoreProbe.select`): home first, then away. A wrong token counts only when neither address answers;
  then the page shows its connect screen instead of "Çekirdeğe ulaşılamıyor".
- **Background** (`CoreProbe.reach`: health data, push registration, case battery): the same selection, without changing
  the app's choice. The request goes to the address, and with the token, that were asked. The health
  upload and the push registration send more than one request: they ask for a new proof before each one
  (`CoreProbe.proven`), because the phone may be in another network by then. A TLS address without a
  home address is not asked first.
- **Page:** before every WebSocket to an address without TLS, also at page load and at every reconnect, the page asks the
  shell (`proveCore`, docs/03 §4.1). Only `proven` opens the socket. `unauthorized` is the same as a refused `hello`;
  `unreachable`, an error or no answer within 15 s is a failed connect, with the usual backoff. The shell asks only
  the stored addresses. A browser, the tray and an older shell do not have the method: nothing changes there.

## Order of updates

The Core first, then the app. An app with this change does not use a plain address of an older Core: it takes the away
address, or shows the Core as unreachable when there is none with TLS.

## Not covered

- A host that can itself reach the real Core can pass the question on and relay the connection after it.
- The proof and the connection after it are two connections: a host that takes the address over in between is not noticed.
- Traffic at home stays unencrypted: who can read the LAN can read the token and the data.
- The question goes to whoever has the address, and its MAC allows guessing the token offline. That is hopeless for a
  random token; do not choose one by hand.
- A stranger can answer `401`: the phone then shows its connect screen, but sends nothing.

## Files

`core/src/auth.ts` (`prove`), `core/src/server.ts`; `CoreProof.kt`, `CoreProbe.kt`, `BridgeStorage.kt` (`addresses`),
`ShadowBridge.kt`; `ui/src/protocol/client.ts`, `ui/src/platform/android.ts`. The same fixed vector is in
`core/test/device-prove.test.ts` and `CoreProofTest.kt`.
