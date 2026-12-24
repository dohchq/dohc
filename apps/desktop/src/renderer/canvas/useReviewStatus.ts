import { useEffect } from "react";
import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import type { OwnerAppPublicationResult } from "../../ipc/ownerAppPublicationContract";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

type LocalPublication = Extract<
  OwnerAppPublicationResult,
  { kind: "localListed" }
>["publications"][number];

type ReviewStatus = { status: "approved" | "changed"; approval: LocalPublication | null } | null;

// checkLocal captures waiting edits before it reads an approved app's source, so a burst of saves in the app's folder,
// as an agent's edit makes, runs one check once the folder settles.
const REVIEW_STATUS_SETTLE_MS = 1000;

export function useReviewStatus(
  workspaceId: string,
  appRoot: string,
  enabled: boolean,
  versionId = "main",
): ReviewStatus {
  const { value, retry } = useWorkspaceQuery<ReviewStatus>(useWorkspaceSession(), {
    key: `app-review-status:${workspaceId}:${versionId}:${appRoot}`,
    manual: true,
    // A failed check shows no status until a later check answers.
    load: async () => {
      try {
        const checked = await bridge().publishOwnerApp({
          action: "checkLocal",
          workspaceId,
          appRoot,
          versionId,
          sourceIfApproved: true,
        });
        if (checked.kind !== "localChecked") return null;
        if (checked.staged || checked.review === "changed")
          return { status: "changed", approval: checked.approval };
        return checked.review === "approved"
          ? { status: "approved", approval: checked.approval }
          : null;
      } catch {
        return null;
      }
    },
  });
  useEffect(() => {
    if (!enabled) return;
    void retry();
    const onFocus = () => void retry();
    window.addEventListener("focus", onFocus);
    const stop = bridge().onLocalAppsChanged((event) => {
      if (event.workspaceId === workspaceId) void retry();
    });
    let settling: ReturnType<typeof setTimeout> | undefined;
    const stopActivity = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      if (!activityAffectsFiles(event)) return;
      if (event.paths && !event.paths.some((path) => path.startsWith(`${appRoot}/`))) return;
      clearTimeout(settling);
      settling = setTimeout(() => void retry(), REVIEW_STATUS_SETTLE_MS);
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      stop();
      stopActivity();
      clearTimeout(settling);
    };
  }, [enabled, workspaceId, appRoot, retry]);
  return enabled ? (value ?? null) : null;
}
