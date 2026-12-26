import { z } from "zod";
import {
  CopyLocalWorkspaceSecretsInput,
  CopyLocalWorkspaceSecretsResult,
  WorkspaceSecretName,
  WorkspaceSecretsState,
  WorkspaceSecretWriteInput,
} from "@dohc/workspace-contracts/workspace-secrets";
import type { OperationTable } from "./operationTable";

const WorkspaceSecretWorkspace = z.object({ workspaceId: z.string().min(1).max(256) }).strict();

function secretGuard(reason: string) {
  return {
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check: "workspaceSecretsHandlers.currentRendererSession",
      reason: "The sender must show this workspace; " + reason,
    },
  } as const;
}
const relaySecretGuard = secretGuard("relay calls run without a workspace lease.");

export const workspaceSecretsOperations = {
  listWorkspaceSecrets: {
    capabilityId: "workspace.secrets.list",
    ...relaySecretGuard,
    channel: "desktop:list-workspace-secrets",
    payload: WorkspaceSecretWorkspace,
    result: WorkspaceSecretsState,
  },
  setWorkspaceSecret: {
    capabilityId: "workspace.secrets.set",
    ...relaySecretGuard,
    channel: "desktop:set-workspace-secret",
    payload: WorkspaceSecretWorkspace.extend({ secret: WorkspaceSecretWriteInput }),
    result: WorkspaceSecretsState,
  },
  deleteWorkspaceSecret: {
    capabilityId: "workspace.secrets.delete",
    ...relaySecretGuard,
    channel: "desktop:delete-workspace-secret",
    payload: WorkspaceSecretWorkspace.extend({ name: WorkspaceSecretName }),
    result: WorkspaceSecretsState,
  },
  clearLocalWorkspaceSecrets: {
    capabilityId: "workspace.secrets.delete",
    ...secretGuard("the vault is this computer's copy."),
    channel: "desktop:clear-local-workspace-secrets",
    payload: WorkspaceSecretWorkspace,
    result: WorkspaceSecretsState,
  },
  copyLocalWorkspaceSecretsToServer: {
    capabilityId: "workspace.secrets.set",
    ...secretGuard("copying local secrets to the server is an explicit owner desktop action."),
    channel: "desktop:copy-local-workspace-secrets-to-server",
    payload: WorkspaceSecretWorkspace.extend({ input: CopyLocalWorkspaceSecretsInput }),
    result: CopyLocalWorkspaceSecretsResult,
  },
} as const satisfies OperationTable;
