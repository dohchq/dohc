import { expect, it } from "vitest";
import type { OperationDefinition } from "./operationTable";
import { OPERATION_TABLES } from "./operationTables";
import { OPERATION_TABLE_CHANNELS } from "./operationTableChannels";

it("matches OPERATION_TABLES 1-to-1 on every operation name and IPC channel", () => {
  const expected: Record<string, string> = {};
  for (const table of OPERATION_TABLES) {
    for (const [name, definition] of Object.entries<OperationDefinition>(table)) {
      expected[name] = definition.channel;
    }
  }
  expect(OPERATION_TABLE_CHANNELS).toEqual(expected);
});
