import { expect, it } from "vitest";
import {
  SecretKeyEnvelopeError,
  envelopeKeyCheck,
  unwrapWorkspaceDataKey,
  workspaceDataKeyCheck,
  wrapWorkspaceDataKey,
} from "./secretKeyEnvelope";

it("gives a damaged envelope and a wrong passphrase the same public error", async () => {
  const workspaceId = "workspace-1";
  const { envelopeJson } = await wrapWorkspaceDataKey({
    dataKey: new Uint8Array(32).fill(7),
    passphrase: "right",
    workspaceId,
  });
  const failure = (input: { envelopeJson: string; passphrase: string }) =>
    unwrapWorkspaceDataKey({ ...input, workspaceId }).then(
      () => {
        throw new Error("the unwrap succeeded");
      },
      (error: unknown) => error,
    );

  for (const error of [
    await failure({ envelopeJson: "{", passphrase: "right" }),
    await failure({ envelopeJson, passphrase: "wrong" }),
  ]) {
    expect(error).toBeInstanceOf(SecretKeyEnvelopeError);
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      name: "SecretKeyEnvelopeError",
      code: "unwrap-failed",
    });
    expect(Object.getOwnPropertyNames(structuredClone(error)).sort()).toEqual(["message", "stack"]);
  }
});

it("reads no key check from a legacy or unreadable envelope", async () => {
  const { envelopeJson } = await wrapWorkspaceDataKey({
    dataKey: new Uint8Array(32).fill(7),
    passphrase: "right",
    workspaceId: "workspace-1",
  });
  const { keyCheckBase64: _dropped, ...legacy } = JSON.parse(envelopeJson);
  expect(envelopeKeyCheck(JSON.stringify(legacy))).toBeNull();
  expect(envelopeKeyCheck("{")).toBeNull();
  await expect(
    unwrapWorkspaceDataKey({
      envelopeJson: JSON.stringify(legacy),
      passphrase: "right",
      workspaceId: "workspace-1",
    }),
  ).resolves.toEqual(Buffer.alloc(32, 7));
});

it("refuses an envelope whose key check names a different key", async () => {
  const workspaceId = "workspace-1";
  const { envelopeJson } = await wrapWorkspaceDataKey({
    dataKey: new Uint8Array(32).fill(7),
    passphrase: "right",
    workspaceId,
  });
  const swapped = JSON.stringify({
    ...JSON.parse(envelopeJson),
    keyCheckBase64: workspaceDataKeyCheck(new Uint8Array(32).fill(8), workspaceId),
  });
  await expect(
    unwrapWorkspaceDataKey({ envelopeJson: swapped, passphrase: "right", workspaceId }),
  ).rejects.toBeInstanceOf(SecretKeyEnvelopeError);
});
