// @vitest-environment jsdom
import { workspaceWords } from "@dohc/interface-words/workspace";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAX_WORKSPACE_UPLOAD_BYTES as limit } from "../server/binaryFiles";
import { ServerError } from "../server/client";
import type { FileWriteResult } from "../server/fileWrites";
import { deferred } from "../server/testServer";
import type { ChatFileUpload } from "./chatFiles";
import { useChatFiles, type ChatFiles } from "./useChatFiles";

const uri = "file:///cache/photo.jpg";
const base64 = vi.fn<() => Promise<string>>();
const discard = vi.fn();
const upload = vi.fn(
  async ({ path }: ChatFileUpload, _signal: AbortSignal): Promise<FileWriteResult> => ({
    ok: true,
    path,
    objectId: "saved",
  }),
);
let size: number;
let refusal: string | undefined;
let retry: (() => void) | null;

vi.mock("expo-file-system", () => ({
  File: class {
    size = size;
    exists = true;
    base64 = base64;
    delete = discard;
  },
}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("../confirm", () => ({}));
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => ({
    signIn: { isCurrent: () => true },
    data: { workspaceId: "home", isOpen: () => true },
  }),
}));
vi.mock("../server/fileWrites", () => ({
  fileWriteOperations: () => ({ uploadFile: upload }),
  newFileRequestId: () => crypto.randomUUID(),
}));
vi.mock("../workspace/useView", () => ({
  useFailureNotice(
    _: string,
    _title: string,
    failure: { problem: string | null; body?: string },
    again: () => void,
  ) {
    if (failure.problem === "refused") refusal = failure.body;
    if (failure.problem === "offline") retry = again;
  },
}));

let files: ChatFiles;
let root: ReturnType<typeof createRoot>;
function Composer({ answer = null }: { answer?: string | null }) {
  files = useChatFiles("Room", answer)!;
  return null;
}
const paste = () => act(async () => files.paste([uri], 0));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  size = 1;
  refusal = undefined;
  retry = null;
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Composer)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("accepts exactly the limit and keeps the picture until removal", async () => {
  size = limit;
  base64.mockResolvedValue(Buffer.alloc(limit).toString("base64"));
  await paste();
  expect(files.items[0]).toMatchObject({ path: "Room/photo.jpg", picture: uri });
  expect(discard).not.toHaveBeenCalled();
  await act(async () => files.remove(files.items[0]!.id));
  expect(discard).toHaveBeenCalledOnce();
});

const overLimit = workspaceWords.fileOverLimit("photo.jpg", limit + 1, limit);
it.each([
  { reported: limit + 1, actual: limit + 1, message: overLimit },
  { reported: limit, actual: limit + 1, message: overLimit },
  { reported: 1, actual: 0, message: workspaceWords.fileEmpty },
  { reported: 1, actual: null, message: workspaceWords.fileReadFailed },
])(
  "discards without uploading when the copy reports $reported bytes and reads as $actual",
  async ({ reported, actual, message }) => {
    size = reported;
    if (actual === null) base64.mockRejectedValue(new Error("gone"));
    else base64.mockImplementation(async () => Buffer.alloc(actual).toString("base64"));
    await paste();
    expect(base64).toHaveBeenCalledTimes(size > limit ? 0 : 1);
    expect(upload).not.toHaveBeenCalled();
    expect(files.items).toEqual([]);
    expect(files.adding).toBe(false);
    expect(discard).toHaveBeenCalledOnce();
    expect(refusal).toBe(message);
  },
);

it("says which limit a pasted picture went over and what it had", async () => {
  const over = { unit: "pixels", actual: 108_000_000, limit: 104_857_600 } as const;
  await act(async () => files.paste([], 0, [over]));
  expect(refusal).toBe(
    "The picture has 108.0 megapixels. Pictures like it can have up to 104.8. Choose a smaller picture.",
  );
  await act(async () => files.paste([], 0, [{ unit: "bytes", actual: limit + 1, limit }]));
  expect(refusal).toBe(
    "The pictures being pasted are 10.1 MiB together. They can be up to 10 MiB. Paste fewer or smaller pictures.",
  );
});

it("keeps a late upload with the cancelled answer, even through a retry in another composer", async () => {
  const show = (answer: string | null) =>
    act(async () => root.render(createElement(Composer, { answer })));
  await show("q1");
  const read = deferred<string>();
  base64.mockReturnValue(read.promise);
  upload.mockRejectedValueOnce(new ServerError("offline"));
  await paste();
  expect(files.adding).toBe(true);
  await show(null);
  expect(files.adding).toBe(false);
  await act(async () => read.resolve("/w=="));
  await act(async () => retry!());
  expect(files.items).toEqual([]);
  await show("q2");
  expect(files.items).toEqual([]);
  await show("q1");
  expect(files.items[0]).toMatchObject({ path: "Room/photo.jpg", picture: uri });
  expect(discard).not.toHaveBeenCalled();
  await show(null);
  await act(async () => files.paste(["file:///cache/ordinary.jpg"], 0));
  expect(files.items.map((item) => item.path)).toEqual(["Room/ordinary.jpg"]);
  await act(async () => files.sent(files.items.map((item) => item.id)));
  expect(discard).toHaveBeenCalledOnce();
  await show("q1");
  expect(files.items.map((item) => item.path)).toEqual(["Room/photo.jpg"]);
});

it("rereads the copy and retries the renamed attempt after a dropped response", async () => {
  base64.mockResolvedValue("/w==");
  upload
    .mockResolvedValueOnce({ ok: false, refusal: "path-exists", reason: "taken" })
    .mockRejectedValueOnce(new ServerError("offline"));
  await paste();
  expect(files.items).toEqual([]);
  expect(discard).not.toHaveBeenCalled();
  await act(async () => retry!());
  const [renamed, signal] = upload.mock.calls[1]!;
  expect(renamed.path).toBe(`Room/photo-${renamed.requestId.slice(0, 6)}.jpg`);
  expect(renamed.bytesBase64).toBe("/w==");
  expect(signal.aborted).toBe(false);
  expect(upload.mock.calls[2]).toEqual([renamed, signal]);
  expect(base64).toHaveBeenCalledTimes(2);
  expect(files.items[0]!.path).toBe(renamed.path);
  await act(async () => files.sent([files.items[0]!.id]));
  expect(discard).toHaveBeenCalledOnce();
});

it("discards the copy and ignores a read that finishes after unmount", async () => {
  const read = deferred<string>();
  base64.mockReturnValue(read.promise);
  await paste();
  expect(files.adding).toBe(true);
  await act(async () => root.unmount());
  read.resolve("/w==");
  await read.promise;
  expect(upload).not.toHaveBeenCalled();
  expect(discard).toHaveBeenCalledOnce();
});
