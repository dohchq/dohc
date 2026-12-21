import { expect, it } from "vitest";
import type { OperationDefinition } from "./operationTable";
import { OPERATION_TABLES, operationTablesBridge } from "./operationTables";
import {
  OPERATION_TABLE_CHANNELS,
  operationTablesBridge as operationTableChannelsBridge,
} from "./operationTableChannels";

it("matches OPERATION_TABLES 1-to-1 on every operation name and IPC channel", () => {
  const expected: Record<string, string> = {};
  for (const table of OPERATION_TABLES) {
    for (const [name, definition] of Object.entries<OperationDefinition>(table)) {
      expected[name] = definition.channel;
    }
  }
  expect(OPERATION_TABLE_CHANNELS).toEqual(expected);
});

it("invokes the exact same channels as operationTablesBridge for every operation", async () => {
  const fromTables: Array<[string, unknown]> = [];
  const fromChannels: Array<[string, unknown]> = [];
  const tablesBridge = operationTablesBridge(async (channel, payload) => {
    fromTables.push([channel, payload]);
  }) as Record<string, (payload: unknown) => Promise<unknown>>;
  const channelsBridge = operationTableChannelsBridge(async (channel, payload) => {
    fromChannels.push([channel, payload]);
  }) as Record<string, (payload: unknown) => Promise<unknown>>;

  const names = Object.keys(tablesBridge).sort();
  expect(Object.keys(channelsBridge).sort()).toEqual(names);
  for (const name of names) {
    const marker = { op: name };
    await tablesBridge[name]!(marker);
    await channelsBridge[name]!(marker);
  }
  expect(fromChannels).toEqual(fromTables);
});
