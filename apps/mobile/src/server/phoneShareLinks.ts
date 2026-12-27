import { sharingWords } from "@dohc/interface-words/sharing";
import * as Crypto from "expo-crypto";
import { Platform, Share } from "react-native";
import { choose } from "../confirm";
import { copyText } from "../copy";
import type { SignIn } from "./account";
import { isFields, okAnswer, segment } from "./api";

function readShareUrl(answer: unknown): string | null {
  const result = okAnswer(answer)?.result;
  if (
    !isFields(result) ||
    typeof result.shareId !== "string" ||
    typeof result.grantId !== "string" ||
    typeof result.path !== "string" ||
    (result.access !== "view" && result.access !== "comment")
  )
    return null;
  return result.urlUnavailable !== true && typeof result.url === "string" && result.url.length > 0
    ? result.url
    : null;
}

/** Prompts the owner for View or Comment link access, creates/reuses the link, and shares or copies it. */
export async function offerFileShareLink(input: {
  readonly signIn: Pick<SignIn, "isCurrent" | "client">;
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
    const url = await input.signIn.client.send(
      "POST",
      `/sync/${segment(input.workspaceId)}/ops/shareFileLink`,
      readShareUrl,
      {
        path: input.path,
        access,
        ...(input.subjectName ? { subjectName: input.subjectName } : {}),
        ...(input.expectedObjectId ? { expectedObjectId: input.expectedObjectId } : {}),
        operationId: Crypto.randomUUID(),
      },
      { signal: input.signal },
    );
    if (!stillLive()) return;
    copyText(url);
    input.showToast({ tone: "success", title: sharingWords.linkCopied });
    void Share.share(
      Platform.OS === "ios"
        ? { url, title: input.subjectName ?? input.path }
        : { message: url, title: input.subjectName ?? input.path },
    ).catch(() => undefined);
  } catch {
    if (stillLive()) input.showToast({ tone: "failure", title: sharingWords.linkUnavailable });
  }
}
