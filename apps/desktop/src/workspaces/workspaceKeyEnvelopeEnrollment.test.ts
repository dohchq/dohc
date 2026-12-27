import { wrapWorkspaceDataKey } from "@dohc/security-contract/secret-key-envelope";
import type {
  DaemonErrorCode,
  Event,
  JsonValue,
  Request,
  Response,
  Retryability,
} from "@dohc/workspace-engine-client";
import { describe, expect, it } from "vitest";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import {
  EngineRelayClient,
  RelayConfiguredDaemonClientSource,
  RelayTransportRouteGuard,
  type EngineRelayWorkspaceClient,
} from "./engineRelayClient";
import { OTHER_KEY_PROTECTS } from "@dohc/security-contract/secret-passphrase";
import { enrollWorkspaceKeyEnvelope } from "./workspaceKeyEnvelopeEnrollment";
import { createTestScratch } from "./testTemp";

const WORKSPACE_ID = "sentinel-key-envelope-workspace";
const PASSPHRASE = "sentinel boundary passphrase";
const SENTINEL = Buffer.from("DOHC_RAW_KEY_SENTINEL_20260728!!", "ascii");
const ETAG = "e".repeat(64);

type Refusal = {
  code: DaemonErrorCode;
  message: string;
  retry: Retryability;
};

type KeyBehavior =
  | { kind: "accept"; envelopeJson?: string }
  | { kind: "refuseUpload"; refusal: Refusal }
  | { kind: "missingDownload"; refusal: Refusal }
  | { kind: "scripted"; steps: KeyStep[] };

type KeyStep =
  | { method: "keys.upload"; result: "conflict" }
  | { method: "keys.download"; result: "found"; envelopeJson: string }
  | { method: "keys.download"; result: "unreachable" };

function snapshotError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { value: String(error) };
  const record = error as Error & {
    wireCode?: unknown;
    retry?: unknown;
    disposition?: unknown;
    cause?: unknown;
    wireError?: unknown;
  };
  return {
    name: record.name,
    message: record.message,
    wireCode: record.wireCode,
    retry: record.retry,
    disposition: record.disposition,
    wireError: record.wireError,
    cause:
      record.cause instanceof Error
        ? {
            name: record.cause.name,
            message: record.cause.message,
            wireError: (record.cause as Error & { wireError?: unknown }).wireError,
          }
        : record.cause,
  };
}

class BoundaryRecordingDaemon implements EngineDaemonClient {
  readonly outboundFrames: Request[] = [];
  readonly inboundFrames: unknown[] = [];
  readonly rawErrors: Record<string, unknown>[] = [];

  constructor(private readonly behavior: KeyBehavior) {}

  onEvent(_handler: (event: Event) => void): () => void {
    return () => undefined;
  }

  private response(request: Request, result: JsonValue): Response {
    const response = { id: request.id, result } satisfies Response;
    this.inboundFrames.push(structuredClone(response));
    return response;
  }

  private refuse(request: Request, refusal: Refusal): never {
    const errorFrame = { id: request.id, error: refusal };
    this.inboundFrames.push(structuredClone(errorFrame));
    const error = Object.assign(new Error(refusal.message), {
      name: "EngineClientError",
      wireError: refusal,
    });
    this.rawErrors.push(snapshotError(error));
    throw error;
  }

  private nextStep(method: KeyStep["method"]): KeyStep | null {
    if (this.behavior.kind !== "scripted") return null;
    const step = this.behavior.steps.shift();
    if (!step || step.method !== method) {
      throw new Error(`Expected scripted ${step?.method ?? "end of script"}, received ${method}.`);
    }
    return step;
  }

  async sendRequest(request: Request): Promise<Response> {
    this.outboundFrames.push(structuredClone(request));
    switch (request.method) {
      case "workspace.open":
        return this.response(request, { workspace: "sentinel-workspace-handle" });
      case "workspace.close":
        return this.response(request, { closed: true });
      case "keys.upload": {
        if (this.behavior.kind === "refuseUpload") {
          this.refuse(request, this.behavior.refusal);
        }
        if (this.nextStep("keys.upload")?.result === "conflict") {
          this.refuse(request, {
            code: "CONFLICT",
            message: "relay key envelope conflict",
            retry: "no",
          });
        }
        return this.response(request, { etag: ETAG });
      }
      case "keys.download": {
        if (this.behavior.kind === "missingDownload") {
          this.refuse(request, this.behavior.refusal);
        }
        const step = this.nextStep("keys.download");
        if (step?.result === "unreachable") {
          this.refuse(request, {
            code: "WORKSPACE_UNAVAILABLE",
            message: "relay-unreachable",
            retry: "afterBackoff",
          });
        }
        const envelopeJson =
          step?.result === "found"
            ? step.envelopeJson
            : this.behavior.kind === "accept"
              ? this.behavior.envelopeJson
              : undefined;
        if (envelopeJson === undefined) {
          throw new Error("Boundary mock has no envelope to download.");
        }
        return this.response(request, { envelopeJson, etag: ETAG });
      }
      default:
        throw new Error(`Unexpected boundary request: ${request.method}`);
    }
  }

  close(): void {}
}

async function harness(behavior: KeyBehavior): Promise<{
  daemon: BoundaryRecordingDaemon;
  client: EngineRelayWorkspaceClient;
  sessions: EngineWorkspaceSessions;
}> {
  const rootPath = await createTestScratch("dohc-key-boundary-");
  const daemon = new BoundaryRecordingDaemon(behavior);
  const routes = new RelayTransportRouteGuard();
  const sessions = new EngineWorkspaceSessions(
    new RelayConfiguredDaemonClientSource({ currentClient: () => daemon }, routes),
    { transportRebindAttempts: 1 },
  );
  const relay = new EngineRelayClient({
    sessions,
    routes,
    requestDeadlineMs: 1_000,
  });
  return {
    daemon,
    client: relay.bind({
      workspaceId: WORKSPACE_ID,
      rootPath,
      relay: { baseUrl: "https://relay.test", token: "boundary-token" },
    }),
    sessions,
  };
}

function recordingErrors(
  transport: EngineRelayWorkspaceClient,
  translatedErrors: Record<string, unknown>[],
): EngineRelayWorkspaceClient {
  return {
    ...transport,
    uploadKeyEnvelope: async (input) => {
      try {
        return await transport.uploadKeyEnvelope(input);
      } catch (error) {
        translatedErrors.push(snapshotError(error));
        throw error;
      }
    },
    downloadKeyEnvelope: async () => {
      try {
        return await transport.downloadKeyEnvelope();
      } catch (error) {
        translatedErrors.push(snapshotError(error));
        throw error;
      }
    },
  };
}

const sentinelEncodings = [
  SENTINEL.toString("ascii"),
  SENTINEL.toString("base64"),
  SENTINEL.toString("hex"),
  [...SENTINEL].map((byte) => `\\u${byte.toString(16).padStart(4, "0")}`).join(""),
  JSON.stringify([...SENTINEL]),
];

function expectNoSentinel(label: string, surfaces: unknown): void {
  const serialized = JSON.stringify(surfaces);
  for (const encoding of sentinelEncodings) {
    expect(
      serialized.includes(encoding),
      `raw workspace key sentinel leaked into ${label} as ${encoding}`,
    ).toBe(false);
  }
}

describe("workspace key-envelope daemon custody boundary", () => {
  it("keeps the raw-key sentinel out of RPC frames and errors", async () => {
    const wrapped = await wrapWorkspaceDataKey({
      dataKey: SENTINEL,
      passphrase: PASSPHRASE,
      workspaceId: WORKSPACE_ID,
    });

    const upload = await harness({ kind: "accept" });
    const uploadErrors: Record<string, unknown>[] = [];
    await enrollWorkspaceKeyEnvelope({
      workspaceId: WORKSPACE_ID,
      dataKey: Buffer.from(SENTINEL),
      passphrase: PASSPHRASE,
      transport: recordingErrors(upload.client, uploadErrors),
      installDataKey: async () => {
        throw new Error("Upload enrollment must not install a key.");
      },
    });
    await upload.sessions.closeAll();

    const download = await harness({
      kind: "accept",
      envelopeJson: wrapped.envelopeJson,
    });
    const downloadErrors: Record<string, unknown>[] = [];
    const installed: Buffer[] = [];
    await enrollWorkspaceKeyEnvelope({
      workspaceId: WORKSPACE_ID,
      dataKey: null,
      passphrase: PASSPHRASE,
      transport: recordingErrors(download.client, downloadErrors),
      installDataKey: async (dataKey) => {
        installed.push(Buffer.from(dataKey));
      },
    });
    expect(installed).toEqual([SENTINEL]);
    installed[0]?.fill(0);
    await download.sessions.closeAll();

    const uploadRefusal = await harness({
      kind: "refuseUpload",
      refusal: {
        code: "FORBIDDEN",
        message: "workspace operation failed",
        retry: "no",
      },
    });
    const uploadRefusalErrors: Record<string, unknown>[] = [];
    const uploadRefusalError = await enrollWorkspaceKeyEnvelope({
      workspaceId: WORKSPACE_ID,
      dataKey: Buffer.from(SENTINEL),
      passphrase: PASSPHRASE,
      transport: recordingErrors(uploadRefusal.client, uploadRefusalErrors),
      installDataKey: async () => undefined,
    }).catch((error: unknown) => error);
    expect(uploadRefusalError).toMatchObject({
      name: "DaemonRefusalError",
      wireCode: "FORBIDDEN",
      disposition: "terminal",
    });
    const uploadRefusalEnrollmentErrors = [snapshotError(uploadRefusalError)];
    await uploadRefusal.sessions.closeAll();

    const missing = await harness({
      kind: "missingDownload",
      refusal: {
        code: "KEY_ENVELOPE_MISSING",
        message: "workspace operation failed",
        retry: "no",
      },
    });
    const missingErrors: Record<string, unknown>[] = [];
    await expect(
      enrollWorkspaceKeyEnvelope({
        workspaceId: WORKSPACE_ID,
        dataKey: null,
        passphrase: PASSPHRASE,
        transport: recordingErrors(missing.client, missingErrors),
        installDataKey: async () => {
          throw new Error("A missing envelope must not install a key.");
        },
      }),
    ).resolves.toBeUndefined();
    expect(missingErrors).toContainEqual(
      expect.objectContaining({ name: "RelayKeyEnvelopeMissingError" }),
    );
    await missing.sessions.closeAll();

    const boundaries = [
      ["upload boundary", upload.daemon, uploadErrors],
      ["download boundary", download.daemon, downloadErrors],
      [
        "upload refusal boundary",
        uploadRefusal.daemon,
        [...uploadRefusalErrors, ...uploadRefusalEnrollmentErrors],
      ],
      ["missing download boundary", missing.daemon, missingErrors],
    ] as const;
    for (const [label, daemon, translatedErrors] of boundaries) {
      expectNoSentinel(label, {
        outboundFrames: daemon.outboundFrames,
        inboundFrames: daemon.inboundFrames,
        rawErrors: daemon.rawErrors,
        translatedErrors,
      });
    }

    const keyRequests = boundaries.flatMap(([, daemon]) =>
      daemon.outboundFrames.filter((frame) => frame.method.startsWith("keys.")),
    );
    expect(keyRequests.length).toBeGreaterThanOrEqual(4);
    expect(
      keyRequests
        .filter((frame) => frame.method === "keys.upload")
        .every(
          (frame) => typeof (frame.params as Record<string, unknown>).envelopeJson === "string",
        ),
    ).toBe(true);
  }, 30_000);
});

describe("workspace key-envelope resume", () => {
  it("resumes a computer without the key and leaves protected files locked", async () => {
    let asked = false;
    await enrollWorkspaceKeyEnvelope({
      workspaceId: WORKSPACE_ID,
      dataKey: "missing",
      resume: true,
      transport: {
        downloadKeyEnvelope: async () => {
          asked = true;
          throw new Error("Resume asked the server for the key");
        },
      } as never,
      installDataKey: async () => {
        throw new Error("Resume installed a key");
      },
    });
    expect(asked).toBe(false);
  });
});

describe("workspace key-envelope conflict retries", () => {
  it("reports an outage instead of taking it for a server without an envelope", async () => {
    const context = await harness({
      kind: "scripted",
      steps: [
        { method: "keys.upload", result: "conflict" },
        { method: "keys.download", result: "unreachable" },
      ],
    });

    await expect(
      enrollWorkspaceKeyEnvelope({
        workspaceId: WORKSPACE_ID,
        dataKey: Buffer.from(SENTINEL),
        passphrase: PASSPHRASE,
        transport: context.client,
        installDataKey: async () => undefined,
      }),
    ).rejects.toMatchObject({ name: "RelayUnreachableError" });
    expect(
      context.daemon.outboundFrames.filter((frame) => frame.method === "keys.upload"),
    ).toHaveLength(1);
    await context.sessions.closeAll();
  });

  it("refuses to replace an envelope that wraps a different key", async () => {
    const { envelopeJson } = await wrapWorkspaceDataKey({
      dataKey: Buffer.alloc(32, 3),
      passphrase: "another computer's passphrase",
      workspaceId: WORKSPACE_ID,
    });
    const context = await harness({
      kind: "scripted",
      steps: [
        { method: "keys.upload", result: "conflict" },
        { method: "keys.download", result: "found", envelopeJson },
      ],
    });

    await expect(
      enrollWorkspaceKeyEnvelope({
        workspaceId: WORKSPACE_ID,
        dataKey: Buffer.from(SENTINEL),
        passphrase: PASSPHRASE,
        transport: context.client,
        installDataKey: async () => undefined,
      }),
    ).rejects.toThrow(OTHER_KEY_PROTECTS);
    expect(
      context.daemon.outboundFrames.filter((frame) => frame.method === "keys.upload"),
    ).toHaveLength(1);
    await context.sessions.closeAll();
  });
});
