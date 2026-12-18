import { fileURLToPath } from "node:url";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { expect, it } from "vitest";
import { childStderrLog, serverLogLine, serverLogSite } from "./serverLogWords";

const secret = "notes/secret plan.md";
const refusal = (code: string, message: string, method?: string) =>
  new EngineRequestError(1, { code, message, retry: "no" } as never, method);
const fsError = (code: string) =>
  Object.assign(new Error(`${code}: no such file or directory, open '/srv/dohc/${secret}'`), {
    code,
    errno: -2,
    syscall: "open",
    path: `/srv/dohc/${secret}`,
  });

it.each([
  [
    "a code word before a path",
    "CONFLICT",
    `sync-path-occupied: ${secret}`,
    "sync-path-occupied (code CONFLICT, method live.apply)",
  ],
  [
    "a path before the first separator",
    "CONFLICT",
    "notes/secret-plan.md: occupied",
    "unrecognized-message (code CONFLICT, method live.apply)",
  ],
])(
  "an engine refusal with %s logs only its code word, wire code and method",
  (_, code, message, words) => {
    const logged = serverLogLine(refusal(code, message, "live.apply"));
    expect(logged).toBe(`EngineRequestError: ${words}`);
    expect(logged).not.toContain("secret");
  },
);

it.each([
  ["a file system error", fsError("ENOENT"), "Error: ENOENT"],
  ["an error whose name names a file", Object.assign(new Error(secret), { name: secret }), "Error"],
  ["a thrown string", secret, "thrown string"],
])("%s logs its class and a known code only", (_, error, line) => {
  expect(serverLogLine(error)).toBe(line);
});

it("a failure's site is its first frame in the relay's own files, never a line of its message", () => {
  const root = fileURLToPath(new URL("..", import.meta.url)).replaceAll("\\", "/");
  const thrown = new Error(`open ${secret}\n    at read (${root}notes/secret.ts:1:1)`);
  expect(serverLogSite(thrown)).toMatch(/^src\/serverLogWords\.test\.ts:\d+:\d+$/);
  const elsewhere = Object.assign(new Error("closed"), {
    stack: "Error: closed\n    at next (node:internal/streams:9:9)\n    at /opt/other/x.js:2:2",
  });
  expect(serverLogSite(elsewhere)).toBeUndefined();
  const bundled = Object.assign(new Error("closed"), {
    stack: `Error: closed\n    at next (node:internal/streams:9:9)\n    at async ${new URL("..", import.meta.url).href}dist/chunk-L0G.js:1:28`,
  });
  expect(serverLogSite(bundled)).toBe("dist/chunk-L0G.js:1:28");
  expect(serverLogSite("not an error")).toBeUndefined();
});

it("child stderr forwards only the engine's internal refusal lines and counts the rest", () => {
  const lines: string[] = [];
  const forward = childStderrLog("[service-live-host]", (line) => lines.push(line));
  forward(
    `engine: live document ${secret} history needs attention\nengine: internal refusal: INTERNAL relay-`,
  );
  forward("failed\r\nengine: internal refusal: INTERNAL notes/secret plan.md\n\n");
  forward(`${"x".repeat(5000)}`);
  forward(`${secret}\nengine: internal refusal: CONFLICT capture-not-owned\n`);
  expect(lines).toEqual([
    "[service-live-host] withheld 1 stderr line that can name files.",
    "[service-live-host] engine: internal refusal: INTERNAL relay-failed",
    "[service-live-host] withheld 1 stderr line that can name files.",
    "[service-live-host] withheld 1 stderr line that can name files.",
    "[service-live-host] engine: internal refusal: CONFLICT capture-not-owned",
  ]);
  expect(lines.join("\n")).not.toContain("secret");
});
