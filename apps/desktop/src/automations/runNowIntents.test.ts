import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { createRunNowIntents, type RunNowIntent } from "./runNowIntents";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const intent = (noticeId: string): RunNowIntent => ({
  notice: { store: "account", noticeId },
  account: "relay#owner",
  workspaceId: "home",
  automationId: "collection:Tasks#remind",
});

afterEach(() => {
  vi.restoreAllMocks();
});

const world = async () => {
  const file = join(await createTestScratch("run-now-"), "run-now.json");
  return { file, intents: createRunNowIntents(file) };
};

it("refuses to save over intents it could not read", async () => {
  const { intents } = await world();
  await intents.save(intent("first"));
  vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error("read"), { code: "EIO" }));

  await expect(intents.save(intent("second"))).rejects.toThrow("read");
  expect(await intents.list()).toEqual([intent("first")]);
});

it("sets a damaged file aside and starts again", async () => {
  const { file, intents } = await world();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await writeFile(file, '[{"notice":');

  await intents.save(intent("first"));
  expect(await intents.list()).toEqual([intent("first")]);
  expect(await readFile(`${file}.damaged`, "utf8")).toBe('[{"notice":');
  expect(warn).toHaveBeenCalledTimes(1);
});
