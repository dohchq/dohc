import { workspaceWords } from "@dohc/interface-words/workspace";
import { describe, expect, it } from "vitest";
import {
  clearedUpload,
  pickedUpload,
  uploadFailed,
  uploadStarted,
  type UploadFailure,
} from "./uploadModel";

const keep = (name: string) => (name.startsWith(".") ? null : name);
const id = () => "req-1";

describe("upload failures", () => {
  it("keeps a clear state's object for the same store", () => {
    const clear = clearedUpload(null, 3);
    expect(clearedUpload(clear, 3)).toBe(clear);
    expect(clearedUpload(clear, 4)).toEqual({ instance: 4, problem: null, failures: 0 });
  });

  it("clears a failure", () => {
    const failed = uploadFailed(clearedUpload(null, 1), 1, "refused", "No room");
    expect(clearedUpload(failed, 1)).toEqual({ instance: 1, problem: null, failures: 0 });
  });

  it("counts failures in a row while the store stays", () => {
    let state: UploadFailure = clearedUpload(null, 1);
    state = uploadFailed(uploadStarted(state, 1), 1, "offline");
    state = uploadFailed(uploadStarted(state, 1), 1, "offline");
    expect(state).toEqual({ instance: 1, problem: "offline", failures: 2 });
    expect(uploadStarted(state, 1)).toEqual({ instance: 1, problem: null, failures: 2 });
  });

  it("starts the count again in a new store", () => {
    const old = uploadFailed(clearedUpload(null, 1), 1, "offline");
    expect(uploadStarted(old, 2)).toEqual({ instance: 2, problem: null, failures: 0 });
    expect(uploadFailed(old, 2, "refused", "Refused")).toEqual({
      instance: 2,
      problem: "refused",
      body: "Refused",
      failures: 1,
    });
  });
});

describe("pickedUpload", () => {
  it("sends the picked bytes under a new request id", () => {
    expect(
      pickedUpload(
        { ok: true, name: "notes.pdf", mimeType: "application/pdf", bytesBase64: "AAAA" },
        10,
        keep,
        id,
      ),
    ).toEqual({ send: { path: "notes.pdf", requestId: "req-1", bytesBase64: "AAAA" } });
  });

  it("refuses a name the workspace can't keep", () => {
    expect(
      pickedUpload(
        { ok: true, name: ".env", mimeType: "text/plain", bytesBase64: "AAAA" },
        10,
        keep,
        id,
      ),
    ).toEqual({ toast: workspaceWords.filePathNotAllowed });
  });

  it("says why a picked file can't be sent", () => {
    expect(
      pickedUpload({ ok: false, reason: "too-large", name: "big.mov", size: 20 }, 10, keep, id),
    ).toEqual({ toast: workspaceWords.fileOverLimit("big.mov", 20, 10) });
    expect(pickedUpload({ ok: false, reason: "empty" }, 10, keep, id)).toEqual({
      toast: workspaceWords.fileEmpty,
    });
    expect(pickedUpload({ ok: false, reason: "unreadable" }, 10, keep, id)).toEqual({
      toast: workspaceWords.fileUploadFailed,
    });
  });

  it("does nothing when the picker is cancelled", () => {
    expect(pickedUpload({ ok: false, reason: "canceled" }, 10, keep, id)).toBeNull();
  });
});
