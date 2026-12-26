import type {
  AttendeePage,
  AttendeesInput,
  FileReply,
  InvokeReply,
  ListRegistrationsInput,
  ManualEntryInput,
  PaymentTotal,
  PublicSession,
  RegisterInput,
  RegisterResult,
  RegistrationPage,
  RegistrationSummary,
  SetPlayerReclubInput,
  SetStatusInput,
  StatusResult,
  UploadReply,
} from "./ui-types.ts";

import { AppBackendError as BackendError, createAppClient, type BackendStatus } from "dohc/app";
import {
  decodeBase64,
  validRegistrationAttemptResult,
  type ReceiptUpload,
  type RegistrationAttempt,
  type RegistrationAttemptRequest,
  type RegistrationAttemptResult,
} from "./recovery.ts";

export { BackendError, type BackendStatus };
export * from "./recovery.ts";

export const backendStatus = (error: unknown): BackendStatus | null =>
  error instanceof BackendError ? error.status : null;

/** Optional embedding hooks. Durable retries use the trusted host's browser participant scope. */
export interface AppContext {
  /** A private status token the host already knows, for example from a status link. */
  readonly initialStatusToken?: string;
  /** Called after a registration is saved so the host can keep the private token. */
  rememberStatusToken?(token: string): void;
  /** A retained attempt to resume, for example from a recovery file. The form restores its draft, stays frozen, and offers Retry. */
  readonly pendingAttempt?: RegistrationAttempt;
  /** Called with the attempt when its outcome becomes unknown, and with null once it settles or is discarded. */
  pendingAttemptChanged?(attempt: RegistrationAttempt | null): void;
}
export const defaultAppContext: AppContext = {};

export interface BackendPort {
  invoke<T>(operation: string, input: unknown, idempotencyKey: string): Promise<InvokeReply<T>>;
  upload(receipt: ReceiptUpload, idempotencyKey: string): Promise<UploadReply>;
  file(fileId: string, operation: string, input: unknown): Promise<FileReply>;
  attempt(request: RegistrationAttemptRequest): Promise<RegistrationAttemptResult>;
  close(): void;
}

export function connectBackend(): BackendPort {
  const client = createAppClient();
  return {
    invoke: client.invoke.bind(client),
    upload: (receipt, key) =>
      client.upload(
        {
          name: receipt.name,
          contentType: receipt.contentType,
          bytes: decodeBase64(receipt.bytesBase64),
        },
        key,
      ),
    file: (fileId, operation, input) => client.file(fileId, operation, input),
    async attempt(request) {
      const result = await client.attempt("register", request);
      if (!validRegistrationAttemptResult(result)) throw new BackendError(503);
      return result;
    },
    close: () => client.close(),
  };
}

export interface FundraiserClient {
  registrationAttempt(request: RegistrationAttemptRequest): Promise<RegistrationAttemptResult>;
  listPublicSessions(): Promise<PublicSession[]>;
  uploadReceipt(receipt: ReceiptUpload, idempotencyKey: string): Promise<UploadReply>;
  register(input: RegisterInput, idempotencyKey: string): Promise<InvokeReply<RegisterResult>>;
  lookupStatus(token: string): Promise<StatusResult>;
  listRegistrations(input: ListRegistrationsInput): Promise<RegistrationPage>;
  setStatus(
    input: SetStatusInput,
    idempotencyKey: string,
  ): Promise<RegistrationSummary & { paymentMethod?: SetStatusInput["paymentMethod"] }>;
  manualEntry(
    input: ManualEntryInput,
    idempotencyKey: string,
  ): Promise<InvokeReply<RegistrationSummary>>;
  attendees(input: AttendeesInput): Promise<AttendeePage>;
  setPlayerReclub(
    input: SetPlayerReclubInput,
    idempotencyKey: string,
  ): Promise<SetPlayerReclubInput>;
  totals(): Promise<PaymentTotal[]>;
  receipt(registrationId: string): Promise<FileReply>;
  close(): void;
}

/** Reads use a fresh key per call. Mutations receive the key their caller retains across retries. */
export function createFundraiserClient(port: BackendPort = connectBackend()): FundraiserClient {
  const read = async <T>(operation: string, input: unknown): Promise<T> =>
    (await port.invoke<T>(operation, input, `read:${crypto.randomUUID()}`)).result;
  return {
    registrationAttempt: (request) => port.attempt(request),
    listPublicSessions: () => read("listPublicSessions", {}),
    uploadReceipt: (receipt, key) => port.upload(receipt, key),
    register: (input, key) => port.invoke<RegisterResult>("register", input, key),
    lookupStatus: (token) => read("lookupStatus", { token }),
    listRegistrations: (input) => read("listRegistrations", input),
    setStatus: async (input, key) =>
      (await port.invoke<RegistrationSummary>("setStatus", input, key)).result,
    manualEntry: (input, key) => port.invoke<RegistrationSummary>("manualEntry", input, key),
    attendees: (input) => read("attendees", input),
    setPlayerReclub: async (input, key) =>
      (await port.invoke<SetPlayerReclubInput>("setPlayerReclub", input, key)).result,
    totals: () => read("totals", {}),
    receipt: async (id) =>
      port.file((await read<{ fileId: string }>("receiptAccess", { id })).fileId, "receiptAccess", {
        id,
      }),
    close: () => port.close(),
  };
}
