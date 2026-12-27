import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { openLiveDaemonWorkspace } from "../../e2e/helpers/daemonSeed";
import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";
import { probeShareViewLog } from "./shareViewInfo";
import { createTestScratch } from "./testTemp";
import {
  compiledRelayMain,
  engine,
  openLiveDaemonCapture,
  pushUntilDrained,
  writeAndCapture,
} from "./twoDaemonSync.fixture";
import { moveWorkspacePathByHand } from "./workspaceFileMoves";

type Computer = Pick<
  Awaited<ReturnType<typeof openLiveDaemonWorkspace>>,
  "workspace" | "sessions" | "chats"
>;

const filesOf = ({ sessions, workspace }: Computer) =>
  sessions.run(workspace, async ({ client, workspace: handle }) => {
    const { workspaceId } = workspace;
    const files = await new VersionedLiveAdapter(client, handle, {
      workspaceId,
    }).listTextFileMetadata({ workspaceId, versionId: "main" });
    return Object.fromEntries(files.map(({ path, objectId }) => [path, objectId]));
  });

/** Every comment this computer holds, by the file it is on. */
async function commentsOf(computer: Computer) {
  const { workspaceId } = computer.workspace;
  const found: Record<string, string[]> = {};
  for (const [path, objectId] of Object.entries(await filesOf(computer))) {
    const threads = await computer.chats.listThreadsForFile({ workspaceId, objectId });
    const bodies = await Promise.all(
      threads.map(({ id }) => computer.chats.listMessages({ workspaceId, threadId: id })),
    );
    found[path] = bodies
      .flat()
      .map((message) => message.body)
      .sort();
  }
  return found;
}

// A real server, the owner's engine and the engines of the people it is shared with, two of them by a link.
it.skipIf(engine.missing)(
  "sharing a folder brings its files' comments, and a file moved in later leaves its own behind",
  async () => {
    const workspaceId = `shared-comments-${randomUUID()}`;
    const root = await createTestScratch("dohc-shared-comments-");
    const keys = {
      linkKey: "shared-comments-link-key-of-32-bytes",
      relayExchangeKey: "shared-comments-exchange-key-32-bytes",
      publicViewerOrigin: "http://127.0.0.1:9",
    };
    const server = await spawnSyncRelay({
      dbPath: join(root, "relay", "relay.sqlite"),
      compiledMain: compiledRelayMain,
      // As every deployed server has. Its keys give each person's copy its own file ids.
      linkBoundary: keys,
    });
    const token = `test:${workspaceId}`;
    const close: (() => Promise<void>)[] = [];
    try {
      const home = await createTestScratch("dohc-shared-comments-home-");
      const relay = { baseUrl: server.baseUrl, token };
      const owner = await openLiveDaemonCapture({ workspaceId, rootPath: home, relay });
      close.push(() => owner.close());
      await owner.relay.claim();

      const save = (path: string, text: string) => writeAndCapture(owner, home, path, text);
      const move = (fromPath: string, toPath: string) =>
        moveWorkspacePathByHand(
          {
            workspace: {
              ...owner.workspace,
              rootPath: home,
              readOnly: false,
              shareView: undefined,
            },
            assertCurrent() {},
          },
          { fromPath, toPath },
          { kind: "human", humanId: "owner" },
          {
            capture: owner.capture,
            requestId: randomUUID(),
            trashItem: async () => {},
            markDeleted: () => undefined,
          },
        );
      const say = (threadId: string, body: string) =>
        owner.chats.sendMessage({
          workspaceId,
          threadId,
          author: { kind: "human", displayName: "Owner" },
          authorUserId: workspaceId,
          authorActorKey: null,
          body,
        });
      const comment = async (path: string, body: string) => {
        const objectId = (await filesOf(owner))[path]!;
        const linkedFile = { objectId, pathHint: path };
        const { id } = await owner.chats.createThread({ workspaceId, linkedFile });
        await say(id, body);
        return id;
      };
      const post = async (path: string, body: object | null, headers: Record<string, string>) => {
        const response = await fetch(server.baseUrl + path, {
          method: "POST",
          headers: body ? { "content-type": "application/json", ...headers } : headers,
          body: body && JSON.stringify(body),
        });
        const answer = await response.text();
        expect(response.status, answer).toBe(200);
        return JSON.parse(answer) as Record<string, string>;
      };
      const as = (user: string) => ({ authorization: `Bearer test:${user}` });
      const byOwner = as(workspaceId);
      interface Copy {
        shareId: string;
        another(): Promise<Copy>;
        /** One refresh. `meanwhile` runs once a page has brought files. */
        pull(meanwhile?: () => Promise<unknown>): ReturnType<typeof commentsOf>;
      }
      const copyOf = async (
        person: string,
        shareId: string,
        access: ShareAccess,
      ): Promise<Copy> => {
        const copy = await openLiveDaemonWorkspace({
          workspaceId: `copy-${person}`,
          rootPath: await createTestScratch(`dohc-shared-comments-${person}-`),
        });
        close.push(() => copy.close());
        const relay = { baseUrl: server.baseUrl, token: `test:${person}` };
        const view = copy.relay.bind({ ...copy.workspace, relay });
        return {
          shareId,
          another: () => copyOf(person, shareId, access),
          async pull(meanwhile) {
            await pushUntilDrained(owner.relay);
            const { refusals, commitCursor, nextCursor } = await view.pullShareView({
              shareId,
              grantedSelector: { paths: ["Team"], versionId: null, access },
              async recordChangedPaths() {
                const now = meanwhile;
                meanwhile = undefined;
                await now?.();
              },
            });
            expect(refusals).toEqual([]);
            await commitCursor();
            // The desktop has no reason to refresh again.
            const probe = await probeShareViewLog({ relay, shareId, since: nextCursor });
            expect(probe.unchanged).toBe(true);
            return commentsOf(copy);
          },
        };
      };
      const share = async (person: string, access: ShareAccess) => {
        await pushUntilDrained(owner.relay);
        const body = { recipientEmail: `${person}@dohc.test`, paths: ["Team"], access };
        const { shareId } = await post(`/sync/${workspaceId}/shares`, body, byOwner);
        return copyOf(person, shareId!, access);
      };
      /** The copy a person opens from the owner's share link, and how the owner then names them. */
      const link = async (person: string, shareId: string, access: ShareAccess) => {
        const links = `/sync/${workspaceId}/shares/${shareId}/links`;
        const made = await post(links, { access }, byOwner);
        const secret = made.url!.slice(made.url!.lastIndexOf("#") + 1);
        const exchange = { "x-dohc-relay-exchange-key": keys.relayExchangeKey };
        const { capabilityToken } = await post("/sync/link-exchange", { secret }, exchange);
        const { code } = await post("/sync/link-handoff", null, {
          ...exchange,
          authorization: `LinkCapability ${capabilityToken}`,
        });
        const { grantId } = await post("/sync/link-redeem", { code }, as(person));
        const promote = `/sync/shares/${shareId}/grants/${grantId}/promote`;
        const parent = { expectedParentGrantId: made.grantId, expectedParentGeneration: 1 };
        return {
          ...(await copyOf(person, shareId, access)),
          name: () => post(promote, { workspaceId, ...parent }, byOwner),
        };
      };

      await save("Drafts/plan.md", "The plan.\n");
      const plan = await comment("Drafts/plan.md", "from the draft");
      await move("Drafts/plan.md", "Team/plan.md");
      await say(plan, "in the folder");
      await save("Team/plan.md", "The plan, saved after its comments.\n");
      await save("Private/budget.md", "The budget.\n");
      const budget = await comment("Private/budget.md", "only for me");

      const people = [await share("ben", "view"), await share("cara", "edit")];
      for (const person of people)
        expect(await person.pull()).toEqual({
          "Team/plan.md": ["from the draft", "in the folder"],
        });

      await move("Private/budget.md", "Team/budget.md");
      await say(budget, "still only for me");
      const shared = await comment("Team/budget.md", "for the team");
      for (const person of people)
        expect(await person.pull()).toEqual({
          "Team/budget.md": ["for the team"],
          "Team/plan.md": ["from the draft", "in the folder"],
        });
      expect(await commentsOf(owner)).toEqual({
        "Team/budget.md": ["for the team", "only for me", "still only for me"],
        "Team/plan.md": ["from the draft", "in the folder"],
      });

      // The plan leaves and returns. Its thread goes on, and what began meanwhile stays behind.
      await move("Team/plan.md", "Private/plan.md");
      await say(plan, "while it was away");
      await comment("Private/plan.md", "began away");
      await say(shared, "meanwhile");
      for (const person of people)
        expect(await person.pull()).toEqual({ "Team/budget.md": ["for the team", "meanwhile"] });
      await move("Private/plan.md", "Team/plan.md");
      const back = ["from the draft", "in the folder", "while it was away"];
      for (const person of people)
        expect(await person.pull()).toEqual({
          "Team/budget.md": ["for the team", "meanwhile"],
          "Team/plan.md": back,
        });

      // Renamed, answered and saved before anyone pulls. Then a reply that nobody pulled before the
      // file left. Each copy ends with what a new one reads.
      await move("Team/plan.md", "Team/renamed.md");
      await say(plan, "after the rename");
      await comment("Team/renamed.md", "on the new name");
      await save("Team/renamed.md", "The plan, saved under its new name.\n");
      for (const person of people)
        expect(await person.pull()).toEqual({
          "Team/budget.md": ["for the team", "meanwhile"],
          "Team/renamed.md": ["after the rename", ...back, "on the new name"].sort(),
        });
      await say(plan, "back again");
      await move("Team/renamed.md", "Private/plan.md");
      for (const person of people)
        expect(await person.pull()).toEqual({ "Team/budget.md": ["for the team", "meanwhile"] });
      await move("Private/plan.md", "Team/plan.md");
      for (const person of people) {
        const comments = await person.pull();
        expect(comments).toEqual({
          "Team/budget.md": ["for the team", "meanwhile"],
          "Team/plan.md": ["after the rename", "back again", ...back, "on the new name"].sort(),
        });
        expect(comments).toEqual(await (await person.another()).pull());
      }

      // It leaves again while its comments are read, and one more reply follows.
      for (const person of people) {
        await move("Team/plan.md", "Private/plan.md");
        await say(plan, "away twice");
        await person.pull();
        await move("Private/plan.md", "Team/plan.md");
        const left = await person.pull(async () => {
          await move("Team/plan.md", "Private/plan.md");
          await say(plan, "away a third time");
          await pushUntilDrained(owner.relay);
        });
        expect(left).toEqual({ "Team/budget.md": ["for the team", "meanwhile"] });
        await move("Private/plan.md", "Team/plan.md");
        const comments = await person.pull();
        expect(comments["Team/plan.md"]).toEqual(
          expect.arrayContaining(["away twice", "away a third time"]),
        );
        expect(comments).toEqual(await (await person.another()).pull());
      }

      // A link brings files alone. Once the owner names its person, the same copy gets the threads
      // that start from then on.
      for (const [person, access] of [
        ["dan", "view"],
        ["eve", "comment"],
      ] as const) {
        const copy = await link(person, people[0]!.shareId, access);
        expect(await copy.pull()).toEqual({ "Team/budget.md": [], "Team/plan.md": [] });
        await save("Team/plan.md", `The plan, saved while ${person} had the link.\n`);
        await pushUntilDrained(owner.relay);
        await copy.name();
        await say(plan, `not for ${person}`);
        const hello = await comment("Team/plan.md", `hello ${person}`);
        expect(await copy.pull()).toEqual({
          "Team/budget.md": [],
          "Team/plan.md": [`hello ${person}`],
        });
        await say(hello, `bye ${person}`);
        expect(await copy.pull()).toEqual({
          "Team/budget.md": [],
          "Team/plan.md": [`bye ${person}`, `hello ${person}`],
        });
        expect(await (await copy.another()).pull()).toEqual(await copy.pull());
      }
    } finally {
      for (const each of close.reverse()) await each();
      await server.stop();
    }
  },
  180_000,
);
