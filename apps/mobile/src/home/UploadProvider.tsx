import { workspaceWords } from "@dohc/interface-words/workspace";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAccountStores } from "../account/AccountProvider";
import { useWorkspaces } from "../chats/Workspaces";
import { useShowToast } from "../notices/Toast";
import {
  MAX_WORKSPACE_UPLOAD_BYTES,
  pickDocument,
  sanitizeUploadFileName,
} from "../server/binaryFiles";
import { shownProblem } from "../server/client";
import {
  canWriteFiles,
  fileWriteOperations,
  fileWriteRefusalText,
  newFileRequestId,
} from "../server/fileWrites";
import { views, type WorkspaceData } from "../server/workspaceData";
import type { SignIn } from "../server/account";
import { useLatest } from "../useLatest";
import { instanceFailureState } from "../workspace/failureReports";
import { useFailureNotice } from "../workspace/useView";
import {
  clearedUpload,
  pickedUpload,
  uploadFailed,
  uploadStarted,
  type UploadAttempt,
  type UploadFailure,
} from "./uploadModel";

/** Starts an upload to the open workspace: the picker, then the send. */
type StartUpload = () => void;

const UploadContext = createContext<StartUpload | null>(null);

/** Upload file, for All work's create menu. It needs UploadProvider. */
export function useStartUpload(): StartUpload {
  const start = useContext(UploadContext);
  if (!start) throw new Error("useStartUpload needs UploadProvider");
  return start;
}

/**
 * The open workspace's file upload, kept above the screens, so a send, its failure and its Try again outlive leaving
 * All work. Try again sends the same request id and bytes. A new store or sign-in cancels the send and drops what it
 * kept, and an answer that comes after is dropped.
 */
export function UploadProvider({ children }: { children: ReactNode }) {
  const { data, signIn } = useAccountStores();
  const { current } = useWorkspaces();
  const showToast = useShowToast();
  const canEditFiles = canWriteFiles(data, current);
  const live = useLatest({ data, signIn, canEditFiles });
  const [failure, setFailure] = useState<UploadFailure>(() =>
    clearedUpload(null, data?.instance ?? 0),
  );
  const attempt = useRef<{ upload: UploadAttempt; workspace: WorkspaceData; owner: SignIn } | null>(
    null,
  );
  // The send in flight; while there is one, another doesn't start.
  const sending = useRef<AbortController | null>(null);
  const picking = useRef(false);
  const instance = data?.instance ?? 0;
  useEffect(() => {
    setFailure((prev) => clearedUpload(prev, instance));
    return () => {
      sending.current?.abort();
      sending.current = null;
      attempt.current = null;
    };
  }, [data?.workspaceId, instance, signIn]);

  // Whether a result still belongs to the store and sign-in it was asked for.
  const inScope = useCallback(
    (asked: WorkspaceData, by: SignIn) =>
      live.current.data === asked && live.current.signIn === by && by.isCurrent() && asked.isOpen(),
    [live],
  );

  const send = useCallback(async () => {
    const { data, signIn, canEditFiles } = live.current;
    const asked = attempt.current;
    if (
      !data ||
      !signIn ||
      !canEditFiles ||
      sending.current ||
      !asked ||
      asked.workspace !== data ||
      asked.owner !== signIn ||
      !inScope(data, signIn)
    )
      return;
    setFailure((prev) => uploadStarted(prev, data.instance));
    const controller = new AbortController();
    sending.current = controller;
    const stale = () => controller.signal.aborted || !inScope(data, signIn);
    try {
      const result = await fileWriteOperations(signIn.client, data.workspaceId).uploadFile(
        asked.upload,
        controller.signal,
      );
      if (stale()) return;
      attempt.current = null;
      if (result.ok) {
        data.invalidate(views.files);
        showToast({ tone: "success", title: workspaceWords.fileUploaded(result.path) });
      } else {
        const body = fileWriteRefusalText(result.refusal);
        setFailure((prev) => uploadFailed(prev, data.instance, "refused", body));
      }
    } catch (error) {
      if (stale()) return;
      const problem = shownProblem(error);
      if (problem !== null) {
        if (problem === "refused") attempt.current = null;
        setFailure((prev) => uploadFailed(prev, data.instance, problem));
      }
    } finally {
      if (sending.current === controller) sending.current = null;
    }
  }, [inScope, live, showToast]);

  const shown = instanceFailureState(failure, instance);
  useFailureNotice(
    `upload:${data?.workspaceId ?? "none"}:file`,
    workspaceWords.fileUploadFailed,
    shown,
    shown.problem === "refused" ? null : () => void send(),
  );

  // The menu can outlive its workspace. Keep the identity that offered Upload file.
  const start = useCallback(async () => {
    if (
      !data ||
      !signIn ||
      !live.current.canEditFiles ||
      !inScope(data, signIn) ||
      sending.current ||
      picking.current
    )
      return;
    picking.current = true;
    try {
      const picked = await pickDocument(MAX_WORKSPACE_UPLOAD_BYTES);
      if (!inScope(data, signIn) || !live.current.canEditFiles || sending.current) return;
      const next = pickedUpload(
        picked,
        MAX_WORKSPACE_UPLOAD_BYTES,
        sanitizeUploadFileName,
        newFileRequestId,
      );
      if (next === null) return;
      if ("toast" in next) {
        showToast({ tone: "failure", title: next.toast });
        return;
      }
      attempt.current = { upload: next.send, workspace: data, owner: signIn };
      await send();
    } finally {
      picking.current = false;
    }
  }, [data, signIn, inScope, live, send, showToast]);
  const startUpload = useCallback(() => void start(), [start]);
  return <UploadContext value={startUpload}>{children}</UploadContext>;
}
