import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import { createSnapshotJob, saveSnapshotJobState } from "./relaySnapshotJob";

const hour = 60 * 60 * 1000;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function job(options: { heartbeatUrl?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dohc-snapshot-job-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const emails: EmailMessage[] = [],
    pings: string[] = [],
    stateAtEmail: string[] = [];
  let clock = Date.parse("2026-10-17T00:00:00Z"),
    failing: string | undefined,
    emailDown = false,
    diskFull = false;
  const statePath = join(root, "notifications.json");
  const start = () =>
    createSnapshotJob(
      { statePath, alertEmail: "operator@team.invalid", serverName: "Team server", ...options },
      {
        snapshot: async () => {
          if (failing) throw new Error(failing);
          return "namespace/snapshot.dohc-snapshot";
        },
        sendEmail: async (message) => {
          if (emailDown) throw new Error("SMTP down");
          emails.push(message);
          try {
            stateAtEmail.push(readFileSync(statePath, "utf8"));
          } catch {
            stateAtEmail.push("");
          }
        },
        ping: async (url) => {
          pings.push(url);
        },
        saveState: async (path, state) => {
          if (diskFull)
            throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
              code: "ENOSPC",
            });
          await saveSnapshotJobState(path, state);
        },
        now: () => new Date(clock),
        log: () => {},
      },
    );
  let running = start();
  // By default every pass starts a new process that reads persisted state, as after a container restart.
  const pass = async (advance = hour, restart = true) => {
    clock += advance;
    if (restart) running = start();
    return running();
  };
  return {
    emails,
    pings,
    statePath,
    stateAtEmail,
    pass,
    fail: (reason?: string) => {
      failing = reason;
    },
    emailDown: (down: boolean) => {
      emailDown = down;
    },
    diskFull: (full: boolean) => {
      diskFull = full;
    },
  };
}

describe("snapshot job notifications", () => {
  it("pings the heartbeat only after a successful snapshot", async () => {
    const j = job({ heartbeatUrl: "https://heartbeat.invalid/ping" });
    // The schedule reads this answer.
    expect(await j.pass()).toBe(true);
    j.fail("broken");
    expect(await j.pass()).toBe(false);
    expect(j.pings).toEqual(["https://heartbeat.invalid/ping"]);
  });

  it("saves the email limit before sending, so a restart after sending does not send again", async () => {
    const j = job();
    j.fail("broken");
    await j.pass();
    expect(JSON.parse(j.stateAtEmail[0]!)).toMatchObject({
      lastFailureEmailAt: "2026-10-17T01:00:00.000Z",
      recoveryEmailOwed: true,
    });
    // The process stops after SMTP accepts the email and before the pass saves again.
    writeFileSync(j.statePath, j.stateAtEmail[0]!);
    await j.pass();
    expect(j.emails).toHaveLength(1);
  });
});
