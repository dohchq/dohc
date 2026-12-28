import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";
import { createRelaySyncEngine } from "./relaySyncEngine";
import { syncFailureWords } from "./syncFailureWords";
import { createTestScratch } from "./testTemp";
import {
  compiledRelayMain,
  engine,
  openJoinedDaemonCapture,
  openLiveDaemonCapture,
  pullCaptured,
  pushUntilDrained,
  writeAndCapture,
} from "./twoDaemonSync.fixture";
import { loadSecretDataKey } from "./workspaceDataKey";
import { holdWithoutShareDelete } from "./workspaceEngineCaptureRust.fixture";
import { enrollWorkspaceKeyEnvelope } from "./workspaceKeyEnvelopeEnrollment";

const picture = (last: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, last]);

// Only Windows lets a program keep others from replacing a file.
it.skipIf(engine.missing || process.platform !== "win32")(
  "names the files another program has open, then writes them once they close",
  async () => {
    const workspaceId = `held-files-${randomUUID()}`;
    const passphrase = "held protected files passphrase";
    const relayRoot = await createTestScratch("dohc-held-files-relay-");
    const hereRoot = await createTestScratch("dohc-held-files-here-");
    const thereRoot = await createTestScratch("dohc-held-files-there-");
    const server = await spawnSyncRelay({
      dbPath: join(relayRoot, "relay", "relay.sqlite"),
      compiledMain: compiledRelayMain,
    });
    const relay = { baseUrl: server.baseUrl, token: `test:${workspaceId}` };
    const here = await openLiveDaemonCapture({ workspaceId, rootPath: hereRoot, relay });
    const write = (path: string, contents: string | Buffer) =>
      writeAndCapture(here, hereRoot, path, contents);
    let there: Awaited<ReturnType<typeof openLiveDaemonCapture>> | undefined;
    try {
      await here.relay.claim();
      await enrollWorkspaceKeyEnvelope({
        workspaceId,
        dataKey: await loadSecretDataKey(hereRoot, { createIfMissing: true }),
        passphrase,
        transport: here.relay,
        installDataKey: () => Promise.reject(new Error("This device has the key.")),
      });
      await here.chats.ensureGeneralChannel({ workspaceId });
      for (const path of ["a.md", "b.md", "gone.md", "locked.md"]) await write(path, "one\n");
      await write("photo.png", picture(1));
      await write(".env", "KEY=one\n");
      await pushUntilDrained(here.relay);
      there = await openJoinedDaemonCapture({
        workspaceId,
        rootPath: thereRoot,
        relay,
        passphrase,
      });
      await pullCaptured(there.relay, there.capture);

      const sync = createRelaySyncEngine({
        rootDir: thereRoot,
        operations: there.relay,
        capture: there.capture,
        onChange: () => undefined,
      });
      const syncNow = async () => {
        await sync.retryNow({ countsAsAttempt: true });
        const failure = sync.snapshot().syncFailure;
        return failure && syncFailureWords(failure);
      };
      const open = (files: string, close: string) => ({
        code: "files-blocked",
        message: `dohc could not sync this workspace because another program has ${files} open. Close the ${close} there. dohc will keep trying to sync.`,
      });
      const thereHas = (path: string) => readFile(join(thereRoot, path));
      try {
        await sync.start();
        expect(sync.snapshot().syncFailure).toBeNull();

        for (const { held, share, change, words, landed } of [
          {
            held: ["a.md", "b.md"],
            change: async () => {
              for (const path of ["a.md", "b.md", "later.md"]) await write(path, "two\n");
            },
            words: open("a.md and b.md", "files"),
            landed: async () => {
              for (const path of ["a.md", "b.md", "later.md"])
                expect(String(await thereHas(path))).toBe("two\n");
            },
          },
          {
            held: ["photo.png"],
            change: () => write("photo.png", picture(2)),
            words: open("photo.png", "file"),
            landed: async () => expect(await thereHas("photo.png")).toEqual(picture(2)),
          },
          {
            held: ["gone.md"],
            change: async () => {
              await rm(join(hereRoot, "gone.md"));
              await here.reconcileCapture();
              await here.capture.flush();
            },
            words: open("gone.md", "file"),
            landed: async () => expect(existsSync(join(thereRoot, "gone.md"))).toBe(false),
          },
          {
            // Nobody else can even read it.
            held: ["locked.md"],
            share: "None" as const,
            change: () => write("locked.md", "two\n"),
            words: open("locked.md", "file"),
            landed: async () => expect(String(await thereHas("locked.md"))).toBe("two\n"),
          },
          {
            held: [".env"],
            share: "None" as const,
            change: () => write(".env", "KEY=two\n"),
            words: open(".env", "file"),
            landed: async () => expect(String(await thereHas(".env"))).toBe("KEY=two\n"),
          },
        ]) {
          await change();
          await pushUntilDrained(here.relay);
          const releases = await Promise.all(
            held.map((path) => holdWithoutShareDelete(join(thereRoot, path), share)),
          );
          try {
            // The change stays due, so each try meets the file again.
            expect(await syncNow()).toEqual(words);
            expect(await syncNow()).toEqual(words);
          } finally {
            await Promise.all(releases.map((release) => release()));
          }
          expect(await syncNow()).toBeNull();
          await landed();
          expect((await there.capture.listKeptCopies()).keptCopies).toEqual([]);
        }
      } finally {
        await sync.stop();
      }

      // Nothing the wait left on disk goes back as an edit or a deletion.
      const history = async ({ capture }: typeof here) =>
        (await capture.listMoments({ limit: 1_000 })).moments
          // Each device gives a protected moment an id of its own.
          .map((moment) => [moment.path, moment.operation, moment.protected ? "" : moment.id])
          .sort();
      const written = await history(here);
      await there.reconcileCapture();
      await pushUntilDrained(there.relay);
      expect(await history(there)).toEqual(written);
      await pullCaptured(here.relay, here.capture);
      expect(await history(here)).toEqual(written);
      for (const path of ["a.md", "b.md", "later.md", "locked.md"])
        expect(await readFile(join(hereRoot, path), "utf8")).toBe("two\n");
      expect(await readFile(join(hereRoot, "photo.png"))).toEqual(picture(2));
      expect(existsSync(join(hereRoot, "gone.md"))).toBe(false);
    } finally {
      await Promise.allSettled([here.close(), there?.close()]);
      await server.stop();
    }
  },
  180_000,
);
