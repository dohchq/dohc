import { Console } from "node:console";
import { Writable } from "node:stream";
import { expect, it } from "vitest";
import { makeStreamWriteNonFatal } from "./stdioResilience";

// AUDIT-KILLREC. The dogfood journey's first hard daemon kill produced
// "A JavaScript error occurred in the main process / Error: EPIPE: broken
// pipe, write ... at Socket._write ... at console.error", and the editor was
// dead afterwards. Node writes a pipe stdio stream synchronously, so a reader
// that has gone away makes `console.error` itself throw — inside whichever
// catch handler happened to be reporting the daemon's death. This models that
// exact shape: a Writable whose _write throws synchronously.
class BrokenPipeStream extends Writable {
  writeAttempts = 0;

  override _write(): void {
    this.writeAttempts += 1;
    throw Object.assign(new Error("EPIPE: broken pipe, write"), {
      code: "EPIPE",
      syscall: "write",
    });
  }
}

// ignoreErrors:false is the console shape the journey actually hit — its stack
// showed the EPIPE propagating through console.error's write into the caller,
// so a console that swallows write errors itself would prove nothing here.
function brokenPipeConsole(stream: BrokenPipeStream): Console {
  return new Console({ stdout: stream, stderr: stream, ignoreErrors: false });
}

it("console.error over a guarded broken pipe cannot crash its caller", () => {
  const stream = new BrokenPipeStream();
  const restore = makeStreamWriteNonFatal(stream);
  const console = brokenPipeConsole(stream);
  try {
    expect(() => {
      console.error("[desktop] Rust engine daemon:", new Error("exited"));
    }).not.toThrow();
    expect(stream.writeAttempts).toBeGreaterThan(0);
  } finally {
    restore();
  }
});
