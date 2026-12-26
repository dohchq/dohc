import { FILE_PARTS_HEADER } from "@dohc/workspace-contracts/relay-values";
import { expect, it } from "vitest";
import { createRelayLogWait } from "./relayLogWait";

it("still hears of changes in a workspace that holds a file over 10 MB", async () => {
  // Such a server refuses the read of a dohc that can't take files in parts.
  const fetch = async (resource: string | URL | Request, init?: RequestInit) => {
    if (String(resource).endsWith("/bootstrap")) {
      return Response.json({
        ok: true,
        hasContent: true,
        replicationEpoch: "epoch-1",
        streamIdentity: "stream-1",
      });
    }
    return new Headers(init?.headers).get(FILE_PARTS_HEADER) === "1"
      ? Response.json({ ok: true, hasMore: true })
      : Response.json({ ok: false }, { status: 400 });
  };
  const wait = createRelayLogWait({
    workspaceId: "workspace",
    relay: { baseUrl: "http://relay.test", token: "token", fetch },
  });
  await expect(wait(4, new AbortController().signal)).resolves.toMatchObject({ hasMore: true });
});
