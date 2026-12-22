/**
 * Protocol contract, UI side (docs/02 "Protocol examples"): the Core's example frames
 * (protocol/examples.json, written from core/test/protocol-examples.ts) against ./types.ts,
 * the parser and the client. The Core side is core/test/protocol-contract.test.ts.
 *
 * Differences that are meant to be there are listed below with their reason. Each entry must
 * still be a difference, so a list cannot go stale.
 */
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { checkExamples, unionValues, type ExampleFrames } from "../../../protocol/contract.mjs";
import examplesJson from "../../../protocol/examples.json";
import { CoreClient, type SocketLike } from "./client.ts";
import { parseServerMessage, type ClientKind } from "./types.ts";

const clientToCore: ExampleFrames = examplesJson.clientToCore;
const coreToClient: ExampleFrames = examplesJson.coreToClient;
const file = new URL("./types.ts", import.meta.url);

/** Frames the Core accepts but this client never sends: its own types are stricter. Value: what the type error names. */
const NEVER_SENT: Record<string, string> = {
  "hello: required fields only": "client", // the UI always names itself and its version
  "hello: development Core": "core", // only core/src/dev-link.ts opens this link
  "history_request: default limit": "limit", // the UI always asks for a number of items
};

/** A notification item without `origin`: the parser drops it, the title already starts with "[dev] ". */
const withoutOrigin = (item: object) => Object.fromEntries(Object.entries(item).filter(([k]) => k !== "origin"));

/** Frames the Core may send that this client does not (fully) read: the type error, and what the parser makes of them. */
const NOT_READ: Record<string, { error: string; parsed: (frame: object) => object | null }> = {
  // Only on the development Core's link, never to a UI.
  ...Object.fromEntries(
    Object.keys(coreToClient)
      .filter((name) => coreToClient[name].type === "dev_write_result")
      .map((name) => [name, { error: "dev_write_result", parsed: () => null }]),
  ),
  "notification: from the development Core": {
    error: "origin",
    parsed: (frame) => ({ ...frame, item: withoutOrigin((frame as { item: object }).item) }),
  },
  "notifications: with an item of the development Core": {
    error: "origin",
    parsed: (frame) => ({ ...frame, items: (frame as { items: object[] }).items.map(withoutOrigin) }),
  },
};

/** Fields this client takes as optional although today's Core always sends them. */
const TOLERATED = [
  "error.message is absent", // the parser asks only for `code`
  "pc_permissions.rows[].group is absent", // older Cores (before T35.1)
];

function expectOnly(typeErrors: Record<string, string>, known: Record<string, string>) {
  const unknown = Object.entries(typeErrors).filter(([name]) => !(name in known));
  expect(Object.fromEntries(unknown), "Core frames that do not fit ui/src/protocol/types.ts").toEqual({});
  for (const [name, error] of Object.entries(known)) {
    expect(typeErrors[name], `"${name}" is listed as a known difference`).toContain(error);
  }
}

describe("protocol contract with the Core (protocol/examples.json)", () => {
  it("ClientMessage: nothing the Core's types do not know", () => {
    const { typeErrors, missing } = checkExamples({ ts, file, type: "ClientMessage", examples: clientToCore });
    expectOnly(typeErrors, NEVER_SENT);
    expect(missing, "parts of ClientMessage no Core example shows").toEqual([]);
  });

  it("ServerMessage: takes every Core frame, expects nothing the Core does not send", () => {
    const { typeErrors, missing } = checkExamples({ ts, file, type: "ServerMessage", examples: coreToClient });
    expectOnly(typeErrors, Object.fromEntries(Object.entries(NOT_READ).map(([name, { error }]) => [name, error])));
    expect(missing.sort(), "parts of ServerMessage no Core example shows").toEqual(TOLERATED);
  });

  it("CoreFeature: only names the Core knows (the UI lists only those it uses)", () => {
    const known = examplesJson.coreToClient["welcome: every feature"].features;
    expect(unionValues({ ts, file, type: "CoreFeature" }).filter((f) => !known.includes(f))).toEqual([]);
  });

  it.each(Object.entries(coreToClient))("parseServerMessage keeps the frame: %s", (name, frame) => {
    const expected = name in NOT_READ ? NOT_READ[name].parsed(frame) : frame;
    expect(parseServerMessage(JSON.stringify(frame))).toEqual(expected);
  });

  it.each(["hello: browser", "hello: Android app"])("CoreClient sends the frame: %s", (name) => {
    const hello = clientToCore[name] as { type: string; token: string; client: ClientKind; clientVersion: string };
    const sent: unknown[] = [];
    const socket: SocketLike = {
      readyState: 1,
      send: (data) => sent.push(JSON.parse(data)),
      close: () => {},
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    const { token, client, clientVersion } = hello;
    const core = new CoreClient({
      url: "ws://core.invalid/ws",
      token,
      client,
      clientVersion,
      onMessage: () => {},
      onStatus: () => {},
      createSocket: () => socket,
    });
    core.start();
    socket.onopen?.({});
    core.stop();
    expect(sent).toEqual([hello]);
  });
});
