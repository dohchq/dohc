import { workspaceWords } from "@dohc/interface-words/workspace";
import type { PickedDocument } from "../server/binaryFiles";
import type { ReadProblem } from "../server/workspaceData";

/** The last upload's failure, for the store `instance` it was made in, and how many in a row. */
export type UploadFailure = {
  readonly instance: number;
  readonly problem: ReadProblem | null;
  readonly body?: string;
  readonly failures: number;
};

/** One upload, kept until it is answered, so Try again sends the same request id and bytes. */
export type UploadAttempt = {
  readonly path: string;
  readonly requestId: string;
  readonly bytesBase64: string;
};

/** No failure for `instance`. It keeps the same object when it is already clear, so the mount renders nothing again. */
export function clearedUpload(prev: UploadFailure | null, instance: number): UploadFailure {
  return prev &&
    prev.instance === instance &&
    prev.problem === null &&
    prev.failures === 0 &&
    !prev.body
    ? prev
    : { instance, problem: null, failures: 0 };
}

/** A send starts: the shown failure goes, and the count stays while the store does. */
export function uploadStarted(prev: UploadFailure, instance: number): UploadFailure {
  return { instance, problem: null, failures: prev.instance === instance ? prev.failures : 0 };
}

/** A send failed: one more in a row while the store stays. */
export function uploadFailed(
  prev: UploadFailure,
  instance: number,
  problem: ReadProblem,
  body?: string,
): UploadFailure {
  return {
    instance,
    problem,
    ...(body === undefined ? {} : { body }),
    failures: (prev.instance === instance ? prev.failures : 0) + 1,
  };
}

/**
 * What a picked file does: an upload to send, a failure toast to show, or nothing when the picker was cancelled.
 * `safePath` is `sanitizeUploadFileName`; it refuses names a workspace can't keep.
 */
export function pickedUpload(
  picked: PickedDocument,
  maxBytes: number,
  safePath: (name: string) => string | null,
  requestId: () => string,
): { readonly send: UploadAttempt } | { readonly toast: string } | null {
  if (!picked.ok) {
    if (picked.reason === "too-large")
      return { toast: workspaceWords.fileOverLimit(picked.name, picked.size, maxBytes) };
    if (picked.reason === "empty") return { toast: workspaceWords.fileEmpty };
    if (picked.reason === "unreadable") return { toast: workspaceWords.fileUploadFailed };
    return null;
  }
  const path = safePath(picked.name);
  if (!path) return { toast: workspaceWords.filePathNotAllowed };
  return { send: { path, requestId: requestId(), bytesBase64: picked.bytesBase64 } };
}
