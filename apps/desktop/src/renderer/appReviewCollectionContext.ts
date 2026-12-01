import { createContext } from "react";

export type AppReviewCollectionTarget = {
  datasetPath: string;
  tableId: string;
};

export type AppReviewReturn = {
  workspaceId: string;
  appRoot: string;
  versionId: string;
  title: string;
  datasetPath: string;
  onReturn: () => void;
  onDismiss: () => void;
};

export type AppReviewCollectionHost = {
  openCollection: (
    target: AppReviewCollectionTarget,
    review: Omit<AppReviewReturn, "datasetPath">,
  ) => boolean;
  clearReturn: (appRoot: string, versionId: string) => void;
};

export const AppReviewCollectionContext = createContext<AppReviewCollectionHost | null>(null);
