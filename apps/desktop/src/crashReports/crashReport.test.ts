import { join, resolve } from "node:path";
import { EngineDaemonUnavailableError } from "@dohc/workspace-engine-client/daemon";
import { describe, expect, it } from "vitest";
import {
  crashReportText,
  createCodeFrames,
  formatCrashEvent,
  type CrashFacts,
} from "./crashReport";

const INSTALL = resolve("dohc-install", "Programs", "dohc");
const codeFrame = createCodeFrames([INSTALL], process.platform);
const BUNDLE = join(INSTALL, "resources", "app.asar", "out", "main", "index.js");
// Windows folds dohc's own paths to lower case; elsewhere they keep theirs.

const FACTS: CrashFacts = {
  atMs: Date.UTC(2026, 8, 25, 10, 0, 0),
  version: "0.9.0",
  channel: "latest",
  packaged: true,
  system: "Windows_NT 10.0.22631",
  arch: "x64",
  electron: "43.3.0",
  uptimeSeconds: 125,
};

function mainError(error: unknown): string {
  return formatCrashEvent(
    { kind: "main-exception", error, origin: "uncaughtException" },
    FACTS,
    codeFrame,
  );
}

describe("crash report stack frames", () => {
  it("withholds every other frame", () => {
    for (const frame of [
      "at C:\\Users\\sam\\Plans (Acquisition)\\draft.js:1:1",
      "at run (C:\\Users\\sam\\Plans (Acquisition)\\draft.js:1:1)",
      "at run (/Private Work/计划.md:3:1)",
      "at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
      `at x (${join(resolve("dohc-install", "Programs"), "dohc-notes", "secret.js")}:1:1)`,
      `at x (${join(INSTALL, "..", "elsewhere.js")}:1:1)`,
      `at x (${join(INSTALL, "notes", "Trip plans.js")}:1:1)`,
      "at new Promise (<anonymous>)",
      `at eval (eval at run (${BUNDLE}:1:2), <anonymous>:3:4)`,
    ]) {
      expect(codeFrame(frame), frame).toBe("<frame>");
    }
  });
});

describe("crash report messages", () => {
  it("withholds a message dohc did not write from a known template, and keeps the class", () => {
    for (const message of [
      "Cookie: theme=light; sid=abc123",
      "open /Private Work/计划.md",
      "Workspace Acquisition Planning failed",
      "Cannot read properties of undefined (reading 'title')",
    ]) {
      const text = mainError(new TypeError(message));
      expect(text).toContain("Error: TypeError: <message withheld>");
      expect(text).not.toContain(message);
    }
  });

  it("keeps Node's code and system call, and withholds the message that names the path", () => {
    const error = Object.assign(
      new Error("ENOENT: no such file or directory, open 'C:\\Users\\sam\\plan.md'"),
      {
        code: "ENOENT",
        syscall: "open",
        errno: -4058,
      },
    );
    expect(mainError(error)).toContain(
      "Error: Error: <message withheld> (code ENOENT, syscall open)",
    );
  });

  it("withholds unknown RPCs, method-shaped filenames, paths, and forged templates in nested causes", () => {
    const templates = [
      (method: string) => `Rust engine ${method} returned an invalid result.`,
      (method: string) => `Rust engine ${method} timed out after 120000ms.`,
      (method: string) => `Rust engine ${method} did not start within its 10000ms budget.`,
      (method: string) => `Rust engine ${method} ran out of its 10000ms budget before the read.`,
      (method: string) =>
        `Rust engine ${method} got no answer: a probe expired after 45000ms with no frame of any kind from the engine.`,
    ];
    const sensitiveMethods = [
      "acme.merger.plans",
      "files.drain",
      "liveApplication.resumeRestore",
      "engine.ping.md",
      "workspace.open.backup",
      "ENGINE.PING",
      "C:\\Users\\sam\\engine.ping",
      "/Private/engine.ping",
      "engine.ping/secret",
      "engine.ping\u0000secret",
    ];
    for (const method of sensitiveMethods) {
      for (const template of templates) {
        const error = new EngineDaemonUnavailableError(
          "Rust engine failed its startup handshake.",
          {
            cause: new EngineDaemonUnavailableError(template(method)),
          },
        );
        const text = crashReportText(
          [formatCrashEvent({ kind: "engine", error, stage: "startup" }, FACTS, codeFrame)],
          0,
        );
        expect(text).toContain(
          `Caused by: EngineDaemonUnavailableError: ${template("<withheld>")}`,
        );
        expect(text).not.toContain(method);
      }
    }
    const sensitiveMessages = [
      ...templates.flatMap((template) => [
        `secret ${template("engine.ping")}`,
        `${template("engine.ping")} /Private/secret.md`,
        `${template("engine.ping")}\nsecret`,
      ]),
      ...[
        "0",
        "-1",
        "1.5",
        "0120000",
        "120001",
        "15551234567",
        "9".repeat(400),
        "/Private/secret.md",
      ].map((cap) => `Rust engine workspace.open timed out after ${cap}ms.`),
      "Rust engine engine.ping got no answer: a probe expired after 15551234567ms with no frame of any kind from the engine.",
      "Rust engine workspace.open did not start within its 15551234567ms budget.",
      "Rust engine workspace.open ran out of its 15551234567ms budget before the read.",
    ];
    for (const message of sensitiveMessages) {
      const error = new EngineDaemonUnavailableError("Rust engine failed its startup handshake.", {
        cause: new EngineDaemonUnavailableError(
          "Rust engine workspace.open returned an invalid result.",
          {
            cause: new EngineDaemonUnavailableError(message),
          },
        ),
      });
      const text = crashReportText(
        [formatCrashEvent({ kind: "engine", error, stage: "startup" }, FACTS, codeFrame)],
        0,
      );
      expect(text, message).toContain(
        "Caused by: EngineDaemonUnavailableError: <message withheld>",
      );
      expect(text, message).not.toContain(message);
      for (const sensitive of [...sensitiveMethods, "secret", "15551234567"])
        expect(text).not.toContain(sensitive);
    }
    for (const message of templates.map((template) => template("engine.ping"))) {
      const spoof = Object.assign(new Error(message), { name: "EngineDaemonUnavailableError" });
      for (const error of [
        new Error(message),
        spoof,
        new EngineDaemonUnavailableError("unknown", { cause: spoof }),
      ]) {
        expect(mainError(error)).not.toContain(message);
      }
    }
  });

  it("never spells out a thrown value, and keeps only a known class name", () => {
    expect(mainError("lost C:\\Users\\sam\\notes.md")).toContain("Error: a value of type string");
    expect(mainError({ secret: "x" })).toContain("Error: a value of type object");
    const named = Object.assign(new Error("x"), { name: "Plans for Acme" });
    expect(mainError(named)).toContain("Error: <withheld>: <message withheld>");
  });
});
