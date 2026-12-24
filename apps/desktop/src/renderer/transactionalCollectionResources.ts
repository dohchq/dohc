import {
  APP_BACKEND_UPLOAD_BYTES,
  parseAppBackendFile,
  type AppBackendFile,
} from "@dohc/security-contract/app-backend";

export interface CollectionResourceScope {
  workspaceId: string;
  datasetId: string;
  revision: number;
  revisionSha256: string;
}
export interface CollectionUploadRequest extends CollectionResourceScope {
  fieldId: string;
  idempotencyKey: string;
  file: File;
}
export interface CollectionFileRequest extends CollectionResourceScope {
  fileId: string;
  read?: {
    operationId: string;
    fieldId: string;
    input: import("@dohc/security-contract/app-backend").AppBackendJson;
  };
}
export interface CollectionRelationRequest extends CollectionResourceScope {
  fieldId: string;
  search: string;
  limit: 20 | 100;
}
export interface CollectionRelationOption {
  value: string | number;
  label: string;
}
export interface CollectionResources {
  uploadFile?(request: CollectionUploadRequest, signal: AbortSignal): Promise<AppBackendFile>;
  readFile?(
    request: CollectionFileRequest,
    signal: AbortSignal,
  ): Promise<{ file: AppBackendFile; bytes: Uint8Array }>;
  resolveRelation?(
    request: CollectionRelationRequest,
    signal: AbortSignal,
  ): Promise<{ options: CollectionRelationOption[]; hasMore: boolean; revision?: number }>;
}
export type CollectionResourceError = (
  fallback: string,
  error: unknown,
  retry: (() => void) | null,
) => void;

/** Download only returned bytes; never navigate to authored paths, URLs, or file content. */
export function downloadCollectionFile(
  expectedId: string,
  response: { file: AppBackendFile; bytes: Uint8Array },
): void {
  const file = parseAppBackendFile(response.file);
  const { bytes } = response;
  if (
    file.fileId !== expectedId ||
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength > APP_BACKEND_UPLOAD_BYTES
  )
    throw new Error("The Collection returned an invalid file.");
  if (bytes.byteLength !== file.byteLength)
    throw new Error("The Collection returned an incomplete file.");
  const url = URL.createObjectURL(
    new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.hidden = true;
  try {
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}
