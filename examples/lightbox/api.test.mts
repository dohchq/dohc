import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as appKit from "../../packages/app-kit/src/app.tsx";
import type { AppClient, InvokeReply } from "../../packages/app-kit/src/app.tsx";

interface LightboxApiModule {
  invoke<T>(client: AppClient, operation: string, input: unknown): Promise<T>;
  acquirePhotoFileUrl(
    client: AppClient,
    fileId: string,
    operation: string,
    input: Record<string, unknown>,
    mimeType: string,
    priority?: "high" | "low",
  ): { promise: Promise<string>; release(): void };
  uploadPhoto(
    client: AppClient,
    file: File,
    key: string,
  ): Promise<{ fileId: string; width: number; height: number; bytes: number; ms: number }>;
}

const LIGHTBOX_API = resolve(import.meta.dirname, "portal/api.ts");

async function loadLightboxApi(): Promise<{
  api: LightboxApiModule;
  AppBackendError: typeof appKit.AppBackendError;
}> {
  vi.doMock("react", () => ({}));
  vi.doMock("dohc/app", () => appKit);
  const api = (await import(/* @vite-ignore */ LIGHTBOX_API)) as LightboxApiModule;
  return { api, AppBackendError: appKit.AppBackendError };
}

function thumb(
  api: LightboxApiModule,
  client: AppClient,
  id: string,
  priority: "high" | "low" = "low",
) {
  return api.acquirePhotoFileUrl(
    client,
    id,
    "assetFileAccess",
    { code: "GOLDHOUR2026", assetId: id },
    "image/jpeg",
    priority,
  );
}

function makeThrottledBroker(AppBackendError: typeof appKit.AppBackendError) {
  const burst = 30;
  const refillMs = 2000;
  const maxPending = 4;
  let tokens = burst;
  let updated = Date.now();
  let pending = 0;
  const started: string[] = [];
  const uploadKeys = new Map<string, string[]>();
  const take = (label: string) => {
    const now = Date.now();
    tokens = Math.min(burst, tokens + (now - updated) / refillMs);
    updated = now;
    if (pending >= maxPending) throw new AppBackendError(429);
    if (tokens < 1)
      throw new AppBackendError(429, undefined, undefined, Math.ceil((1 - tokens) * refillMs));
    tokens--;
    pending++;
    started.push(label);
  };
  let failFirstUploadOnce = true;
  const client: AppClient = {
    async invoke<T>(
      operation: string,
      _input?: unknown,
      idempotencyKey?: string,
    ): Promise<InvokeReply<T>> {
      take(`invoke:${operation}`);
      try {
        return {
          revision: 1,
          replayed: false,
          result: { ok: true, idempotencyKey } as T,
        };
      } finally {
        pending--;
      }
    },
    async upload(file, idempotencyKey) {
      const name = file.name;
      const contentType = file instanceof File ? file.type : file.contentType;
      const byteLength = file instanceof File ? file.size : 3;
      const seen = uploadKeys.get(name) ?? [];
      seen.push(idempotencyKey);
      uploadKeys.set(name, seen);
      if (failFirstUploadOnce && name === "shot_0.jpg") {
        failFirstUploadOnce = false;
        throw new AppBackendError(429);
      }
      take(`upload:${name}`);
      try {
        return {
          replayed: false,
          file: {
            fileId: `f_${name}`,
            name,
            contentType,
            byteLength,
            sha256: "a".repeat(64),
          },
        };
      } finally {
        pending--;
      }
    },
    async file(fileId) {
      take(`file:${fileId}`);
      try {
        const bytes = new Uint8Array([0]).buffer;
        return {
          file: {
            fileId,
            name: `${fileId}.jpg`,
            contentType: "image/jpeg",
            byteLength: 1,
            sha256: "a".repeat(64),
          },
          bytes,
          blob: () => new Blob([bytes], { type: "image/jpeg" }),
        };
      } finally {
        pending--;
      }
    },
    read: async () => {
      throw new Error("unused");
    },
    attempt: async () => {
      throw new Error("unused");
    },
    external: async () => {
      throw new Error("unused");
    },
    openCollection: async () => false,
    close: () => undefined,
    dataset: () => client,
  };
  return { client, started, uploadKeys };
}

let blobCounter = 0;

beforeEach(() => {
  blobCounter = 0;
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-24T00:00:00Z"));
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1200, height: 800, close() {} }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext() {
        return { fillStyle: "", fillRect() {}, drawImage() {} };
      }
      async convertToBlob() {
        return new Blob([new Uint8Array(64)], { type: "image/jpeg" });
      }
    },
  );
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++blobCounter}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("waits out a share link's retry time, sends a click before queued thumbnails, and promotes a requested one", async () => {
  const { api, AppBackendError } = await loadLightboxApi();
  const { client, started } = makeThrottledBroker(AppBackendError);
  const files = () => started.filter((entry) => entry.startsWith("file:"));

  const thumbs = Array.from({ length: 34 }, (_, index) => thumb(api, client, `photo_${index}`));
  await vi.advanceTimersByTimeAsync(0);
  expect(files()).toHaveLength(30);

  const picked = api.invoke(client, "toggleClientPick", { assetId: "photo_0", selected: true });
  const promoted = thumb(api, client, "photo_33", "high");
  expect(promoted.promise).toBe(thumbs[33]!.promise);
  await vi.advanceTimersByTimeAsync(1999);
  expect(started).toHaveLength(30);
  await vi.advanceTimersByTimeAsync(1);
  await expect(picked).resolves.toMatchObject({ ok: true });
  expect(started[30]).toBe("invoke:toggleClientPick");

  await vi.advanceTimersByTimeAsync(2000);
  expect(started[31]).toBe("file:photo_33");
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(Promise.all(thumbs.map((lease) => lease.promise))).resolves.toHaveLength(34);
});

it("paces 18 sequential photo uploads and registrations across the 30-token burst and reuses idempotency key on 429", async () => {
  const { api, AppBackendError } = await loadLightboxApi();
  const { client, uploadKeys } = makeThrottledBroker(AppBackendError);

  const run = (async () => {
    const ids: string[] = [];
    for (let index = 0; index < 18; index++) {
      const file = new File([new Uint8Array([1, 2, 3])], `shot_${index}.jpg`, {
        type: "image/jpeg",
      });
      const sent = await api.uploadPhoto(client, file, `key-${index}`);
      await api.invoke(client, "uploadAsset", {
        shootId: "shoot_positano",
        fileId: sent.fileId,
        previewFileId: sent.previewFileId,
        width: sent.width,
        height: sent.height,
      });
      ids.push(sent.fileId);
    }
    return ids;
  })();

  await vi.advanceTimersByTimeAsync(140_000);
  const uploadedIds = await run;
  expect(uploadedIds).toHaveLength(18);
  const firstKeys = uploadKeys.get("shot_0.jpg")!;
  expect(firstKeys).toEqual(["upload:key-0", "upload:key-0"]);
  expect(uploadKeys.get("shot_0-preview.jpg")).toEqual(["preview:key-0"]);
  expect(new Set([...uploadKeys.values()].map((keys) => keys[0])).size).toBe(36);
});
