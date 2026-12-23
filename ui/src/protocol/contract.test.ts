/**
 * Protocol contract, UI side (docs/02 "Protocol examples"): the Core's example frames
 * (protocol/examples.json, written from core/test/protocol-examples.ts) against ./types.ts,
 * the parser and the client. The Core side is core/test/protocol-contract.test.ts.
 * There is no known difference between the two type files.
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

describe("protocol contract with the Core (protocol/examples.json)", () => {
  it("ClientMessage: nothing the Core's types do not know", () => {
    const { typeErrors, missing } = checkExamples({ ts, file, type: "ClientMessage", examples: clientToCore });
    expect(typeErrors, "Core examples that do not fit ui/src/protocol/types.ts").toEqual({});
    expect(missing, "parts of ClientMessage no Core example shows").toEqual([]);
  });

  it("ServerMessage: takes every Core frame, expects nothing the Core does not send", () => {
    const { typeErrors, missing } = checkExamples({ ts, file, type: "ServerMessage", examples: coreToClient });
    expect(typeErrors, "Core examples that do not fit ui/src/protocol/types.ts").toEqual({});
    expect(missing, "parts of ServerMessage no Core example shows").toEqual([]);
  });

  it("CoreFeature: the same names as the Core's", () => {
    const known = examplesJson.coreToClient["welcome: every feature"].features;
    expect(unionValues({ ts, file, type: "CoreFeature" }).sort()).toEqual([...known].sort());
  });

  it.each(Object.entries(coreToClient))("parseServerMessage keeps the frame: %s", (_name, frame) => {
    expect(parseServerMessage(JSON.stringify(frame))).toEqual(frame);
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
