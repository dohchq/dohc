import type { FileDisplayKind } from "./kinds";

export type WorkspaceRefTarget =
  | { readonly kind: "file"; readonly objectId: string }
  | { readonly kind: "channel"; readonly channelId: string }
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "dataset"; readonly datasetId: string }
  | { readonly kind: "table"; readonly datasetId: string; readonly tableId: string }
  | { readonly kind: "version"; readonly versionId: string };

export type WorkspaceRefSource =
  | { readonly workspaceId: string; readonly receivedSource?: never }
  | { readonly receivedSource: string; readonly workspaceId?: never };

export const isReceivedSource = (value: unknown): value is string =>
  typeof value === "string" && /^share-source:v1:[0-9a-f]{64}$/u.test(value);
export const isReceivedObject = (value: unknown): value is string =>
  typeof value === "string" && /^share-object:v1:[0-9a-f]{64}$/u.test(value);

export function isWorkspaceRefSource(value: unknown): value is WorkspaceRefSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const source = value as Record<string, unknown>;
  return "workspaceId" in source
    ? !("receivedSource" in source) &&
        typeof source.workspaceId === "string" &&
        source.workspaceId.length > 0
    : isReceivedSource(source.receivedSource);
}

/** Native identity and display labels. A reference grants no access. */
interface WorkspaceRef<Target extends WorkspaceRefTarget = WorkspaceRefTarget> {
  readonly source: WorkspaceRefSource;
  readonly target: Target;
  readonly labels: {
    readonly path?: string;
    readonly name: string;
    readonly displayKind: FileDisplayKind | "channel" | "thread" | "dataset" | "table" | "version";
  };
}

export type WorkspaceFileRef = WorkspaceRef<Extract<WorkspaceRefTarget, { kind: "file" }>>;
