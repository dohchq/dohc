import { createContext } from "react";

export type AppReviewCollectionTarget = {
  datasetPath: string;
  tableId: string;
};

export type AppReviewOpenRequest = {
  workspaceId: string;
  appRoot: string;
  versionId: string;
  title: string;
  localApproval: "tab" | "browser" | null;
  formSource?: { groupId: string; collection: string };
  forMembers?: boolean;
};

export type AppReviewHost = {
  openReview: (request: AppReviewOpenRequest) => void;
  closeReview: (appRoot: string, versionId: string) => void;
  isReviewOpen: (appRoot: string, versionId: string) => boolean;
  localApprovals: (appRoot: string, versionId: string) => number;
};

export const AppReviewCollectionContext = createContext<AppReviewHost | null>(null);

const PUBLICATION_ID = /^[a-f0-9]{64}$/;

/** Appends a verified app publication query parameter to an authorized http(s) share link. */
export function appLinkUrl(
  shareUrl: string | null | undefined,
  publicationId: string,
): string | null {
  if (!shareUrl || !PUBLICATION_ID.test(publicationId)) return null;
  let url: URL;
  try {
    url = new URL(shareUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.searchParams.set("app", publicationId);
  return url.toString();
}
