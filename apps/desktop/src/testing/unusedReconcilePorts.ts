import type { ShareViewFilesDependencies } from "../workspaces/shareViewFiles";

export const unusedReconcilePorts: Pick<
  ShareViewFilesDependencies,
  | "resolveRelay"
  | "pull"
  | "recordRefusals"
  | "markEnded"
  | "updateUnsavedPaths"
  | "retireTarget"
  | "assertProjectionRoot"
  | "createMount"
  | "removeMount"
  | "signedInAccount"
> = {
  signedInAccount: { settle: async () => undefined, current: () => null },
  resolveRelay: async () => null,
  pull: async () => {
    throw new Error("Unexpected pull");
  },
  recordRefusals: async () => undefined,
  markEnded: async () => undefined,
  updateUnsavedPaths: async () => undefined,
  retireTarget: async () => undefined,
  assertProjectionRoot: async () => undefined,
  createMount: async () => undefined,
  removeMount: async () => ({ folderLeft: false }),
};
