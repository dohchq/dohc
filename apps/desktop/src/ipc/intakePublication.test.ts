import { expect, test, vi } from "vitest";
import { appViewOperations } from "./bridgeContract";
import { createIntakePublication } from "./intakePublication";
import type { RegistryEntry } from "../workspaces/registryStore";

test("only the active home can confirm a prepared intake, without supplying an account, list or grant", () => {
  const { guard, payload } = appViewOperations.publishIntake;
  expect(guard).toBe("active-workspace");
  const input = { action: "publish", workspaceId: "home", digest: "a".repeat(64) };
  expect(payload.parse(input)).toEqual(input);
  for (const extra of [
    { datasetId: "other" },
    { userId: "owner" },
    { grantId: "other" },
    { url: "https://example.test" },
    { digest: undefined },
  ])
    expect(payload.safeParse({ ...input, ...extra }).success).toBe(false);
});

test("rejects a switched, connected, paused or received home before loading credentials or publishing anything", async () => {
  const workspace = {
    workspaceId: "home",
    kind: "personal",
    mode: "local-first",
    rootPath: "original",
    attachmentId: Symbol(),
  } as const;
  let current: RegistryEntry | null = workspace;
  const stop = vi.fn(async (): Promise<never> => {
    throw new Error("Unexpected side effect");
  });
  const publish = createIntakePublication({
    findWorkspace: () => current,
    compile: stop,
    withAdapter: stop,
    flushCapture: stop,
    currentCredentialGeneration: () => 1,
    relayJson: stop,
    upload: stop,
    credentials: stop,
    hostForWorkspace: stop,
    storeExists: stop,
  });
  const operation = {
    workspace,
    session: { generation: 1 },
    signal: new AbortController().signal,
    assertCurrent: () => {},
  };
  const remote = { serverUrl: "https://example.test", ownerUserId: "owner" };
  for (const value of [
    null,
    { ...workspace, remote },
    { ...workspace, pausedRemote: remote },
    { ...workspace, joinBootstrapPending: true as const },
    { ...workspace, kind: "shared" as const },
    { ...workspace, mode: "cloud-only" as const },
    {
      ...workspace,
      shareView: {
        shareId: "other",
        granterEmail: null,
        genericChatWritable: false,
        grantedSelector: { paths: ["other"], versionId: null, access: "view" as const },
      },
    },
  ]) {
    current = value;
    await expect(
      publish({ workspaceId: "home", action: "review", appRoot: "form" }, operation, 1),
    ).rejects.toThrow("original local workspace");
  }
  current = workspace;
  await expect(
    publish({ workspaceId: "another-home", action: "receive" }, operation, 1),
  ).rejects.toThrow("original local workspace");
  expect(stop).not.toHaveBeenCalled();
});
