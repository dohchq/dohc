import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScheduleRecord } from "@dohc/automation-executor/automation-scheduler";
import { afterEach, expect, it, vi } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { createScheduleRecords } from "./scheduleRecords";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile), rm: vi.fn(actual.rm) };
});

const record: ScheduleRecord = {
  schedules: [
    {
      automationId: "collection:Tasks#remind",
      collectionPath: "Tasks",
      name: "Remind",
      scheduleHash: "hash",
      enabledSince: 1,
      throughMs: 2,
      trigger: { kind: "schedule", every: "day", at: "09:00", timezone: "Asia/Singapore" },
    },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
});

async function world() {
  const directory = join(await createTestScratch("schedule-records-"), "schedules");
  const records = createScheduleRecords(directory);
  await records.save("home-a", record);
  await records.save("home-b", record);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  return { directory, records };
}

it("keeps a record it could not read, and still reads the others", async () => {
  const { records } = await world();
  vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error("read"), { code: "EIO" }));

  expect((await records.readAll()).map(({ workspaceId }) => workspaceId)).toEqual(["home-b"]);
  expect((await records.readAll()).map(({ workspaceId }) => workspaceId)).toEqual([
    "home-a",
    "home-b",
  ]);
});

it("removes a file that is not a record, and reads the others when it cannot", async () => {
  const { directory, records } = await world();
  await writeFile(join(directory, "a-damaged.json"), "");
  vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error("remove"), { code: "EIO" }));

  expect(await records.readAll()).toHaveLength(2);
  expect(await readdir(directory)).toContain("a-damaged.json");
  expect(await records.readAll()).toHaveLength(2);
  expect(await readdir(directory)).toEqual(["home-a.json", "home-b.json"]);
});
