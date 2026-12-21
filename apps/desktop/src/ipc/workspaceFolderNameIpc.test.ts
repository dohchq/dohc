import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workspaceFolderNameOperations } from "./bridgeContract";
import { firstFreeFolderName, registerWorkspaceFolderNameIpc } from "./workspaceFolderNameIpc";

let location: string;
let handle!: (trusted: boolean, payload: unknown) => Promise<unknown>;
const usableRoot = vi.fn((path: string) => path);

beforeEach(async () => {
  location = await mkdtemp(join(tmpdir(), "dohc-folder-name-"));
  usableRoot.mockClear();
  registerWorkspaceFolderNameIpc<boolean, never>(
    {
      handle(channel, handler) {
        expect(channel).toBe(workspaceFolderNameOperations.suggestWorkspaceFolderName.channel);
        handle = handler;
      },
      assertTrustedSender(trusted) {
        if (!trusted) throw new Error("Untrusted sender");
      },
      withActiveWorkspace: vi.fn(() => {
        throw new Error("Device operation must not enter a workspace");
      }),
    },
    usableRoot,
  );
});

afterEach(async () => {
  await rm(location, { recursive: true, force: true });
});

it("refuses a location dohc never offered", async () => {
  usableRoot.mockImplementationOnce(() => {
    throw new Error("Workspace root must be chosen through dohc.");
  });
  await expect(handle(true, { rootPath: location, name: "Personal" })).rejects.toThrow(
    "chosen through dohc",
  );
});

it("skips existing folders and lost races without reserving or confirming either twice", async () => {
  await mkdir(join(location, "Studio"));
  const reserve = vi.fn(async (path: string) => path.endsWith("Studio 3"));
  expect(await firstFreeFolderName(location, "Studio", usableRoot, reserve)).toBe("Studio 3");
  expect(reserve.mock.calls).toEqual([[`${location}/Studio 2`], [`${location}/Studio 3`]]);
});

it("refuses automatic join if every candidate was taken during confirmation", async () => {
  const reserve = vi.fn(async () => false);
  await expect(firstFreeFolderName(location, "Shop", usableRoot, reserve)).rejects.toThrow(/99/);
  expect(reserve).toHaveBeenCalledTimes(99);
});
