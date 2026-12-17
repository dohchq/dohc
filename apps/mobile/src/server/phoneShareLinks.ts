import { sharingWords } from "@dohc/interface-words/sharing";
import * as Crypto from "expo-crypto";
import { Platform, Share } from "react-native";
import { choose } from "../confirm";
import { copyText } from "../copy";
import type { SignIn } from "./account";
import type { ServerClient } from "./client";

export interface FileShareLinkResult {
  readonly shareId: string;
  readonly grantId: string;
  readonly access: "view" | "comment";
  readonly path: string;
  readonly reused: boolean;
  readonly url: string | null;
  readonly urlUnavailable: boolean;
}

function parseFileShareLinkResult(answer: unknown): FileShareLinkResult | null {
  const result =
    answer && typeof answer === "object" && "result" in answer
      ? (answer as { result?: unknown }).result
      : null;
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  const access = r.access === "view" || r.access === "comment" ? r.access : null;
  const url = typeof r.url === "string" && r.url.length > 0 ? r.url : null;
  if (
    typeof r.shareId !== "string" ||
    typeof r.grantId !== "string" ||
    typeof r.path !== "string" ||
    access === null
  )
    return null;
  return {
    shareId: r.shareId,
    grantId: r.grantId,
    access,
    path: r.path,
    reused: r.reused === true,
    url,
    urlUnavailable: r.urlUnavailable === true || url === null,
  };
}

/** Creates or reuses a single-file share link on the owner's relay. */
export async function createFileShareLink(
  client: ServerClient,
  workspaceId: string,
  input: {
    readonly path: string;
    readonly access: "view" | "comment";
    readonly subjectName?: string;
    readonly expectedObjectId?: string;
    readonly operationId?: string;
  },
  signal?: AbortSignal,
): Promise<FileShareLinkResult> {
  return await client.send(
    "POST",
    `/sync/${encodeURIComponent(workspaceId)}/ops/shareFileLink`,
    parseFileShareLinkResult,
    {
      path: input.path,
      access: input.access,
      ...(input.subjectName ? { subjectName: input.subjectName } : {}),
      ...(input.expectedObjectId ? { expectedObjectId: input.expectedObjectId } : {}),
      ...(input.operationId ? { operationId: input.operationId } : {}),
    },
    signal ? { signal } : undefined,
  );
}

/** Prompts the owner for View or Comment link access, creates/reuses the link, and shares or copies it. */
export async function offerFileShareLink(input: {
  readonly signIn: Pick<SignIn, "isCurrent">;
  readonly client: ServerClient;
  readonly workspaceId: string;
  readonly path: string;
  readonly subjectName?: string;
  readonly expectedObjectId?: string;
  readonly isLive?: () => boolean;
  readonly signal?: AbortSignal;
  readonly showToast: (toast: { tone: "success" | "failure"; title: string }) => void;
}): Promise<void> {
  const stillLive = () =>
    input.signIn.isCurrent() && input.isLive?.() !== false && !input.signal?.aborted;
  const chosen = await choose({
    title: sharingWords.shareLink,
    options: [{ label: sharingWords.shareLinkView }, { label: sharingWords.shareLinkComment }],
  });
  if (chosen === null || !stillLive()) return;
  const access = chosen === 0 ? "view" : "comment";
  try {
    const created = await createFileShareLink(
      input.client,
      input.workspaceId,
      {
        path: input.path,
        access,
        ...(input.subjectName ? { subjectName: input.subjectName } : {}),
        ...(input.expectedObjectId ? { expectedObjectId: input.expectedObjectId } : {}),
        operationId: Crypto.randomUUID(),
      },
      input.signal,
    );
    if (!stillLive()) return;
    if (created.urlUnavailable || !created.url) {
      input.showToast({ tone: "failure", title: sharingWords.linkUnavailable });
      return;
    }
    copyText(created.url);
    input.showToast({ tone: "success", title: sharingWords.linkCopied });
    void Share.share(
      Platform.OS === "ios"
        ? { url: created.url, title: input.subjectName ?? input.path }
        : { message: created.url, title: input.subjectName ?? input.path },
    ).catch(() => undefined);
  } catch {
    if (stillLive()) input.showToast({ tone: "failure", title: sharingWords.linkUnavailable });
  }
}
