// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { reportRendererError } from "./rendererErrorReport";

const SECRET = "Secret Trip Plans";

function secretError(): Error {
  const error = new RangeError(`${SECRET} failed`);
  error.stack = `RangeError: ${SECRET} failed\n    at open (file:///C:/dohc/resources/app.asar/dist/renderer/index.js:1:2)`;
  return error;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("renderer error reports", () => {
  it("hands main the class and the stack's frames, never the message", () => {
    const reportRendererErrorCall = vi.fn(async () => undefined);
    vi.stubGlobal("dohcDesktop", { reportRendererError: reportRendererErrorCall });
    reportRendererError("uncaught", secretError());
    expect(reportRendererErrorCall).toHaveBeenCalledWith({
      origin: "uncaught",
      error: {
        name: "RangeError",
        stack: `    at open (file:///C:/dohc/resources/app.asar/dist/renderer/index.js:1:2)`,
      },
    });
    expect(JSON.stringify(reportRendererErrorCall.mock.calls)).not.toContain(SECRET);
  });
});
