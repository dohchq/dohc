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
  forMembers?: boolean;
};

export type AppReviewHost = {
  openReview: (request: AppReviewOpenRequest) => void;
  closeReview: (appRoot: string, versionId: string) => void;
  isReviewOpen: (appRoot: string, versionId: string) => boolean;
  localApprovals: (appRoot: string, versionId: string) => number;
};

export const AppReviewCollectionContext = createContext<AppReviewHost | null>(null);
