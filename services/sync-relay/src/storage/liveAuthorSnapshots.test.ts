import { afterEach, expect, it } from "vitest";
import type { AgentDeclaration } from "@dohc/live-session-contract/live-update-admission";
import {
  cleanupLiveDeliveryFixtures,
  registered,
} from "../../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { agentAccessCheck } from "../linkAuthority.js";
import { SERVICE_HOST_ENROLLMENTS } from "./serviceHostEnrollment.js";

afterEach(cleanupLiveDeliveryFixtures);

it("binds server automation provenance to owner admission and exact retries", () => {
  const f = registered({ deployment: true });
  try {
    const trustedAutomation = {
      automationId: "collection:Tasks#mark",
      attribution: {
        actorKind: "automation" as const,
        onBehalfOf: "reader",
        depth: 1,
        run: { claimId: "claim", automationName: "Mark done" },
      },
    };
    const first = {
      ...f.capture(f.update(), "automation"),
      trustedAutomation,
      trustedAutomationGrant: { grantId: "grant", grantGeneration: 4 },
    };
    const accepted = f.storage.commitLiveUpdateJournal(first);
    expect(accepted.result).toMatchObject({ kind: "accepted", replayed: false });
    expect(accepted.admitted!.metadata.authorSnapshot).toEqual([
      { kind: "automation", ...trustedAutomation },
    ]);
    expect(accepted.admitted!.metadata.accepted.authority.principalKind).toBe("owner");
    expect(f.storage.commitLiveUpdateJournal(first).result).toMatchObject({
      kind: "accepted",
      replayed: true,
    });
    for (const retry of [
      f.capture(f.update(), "automation"),
      {
        ...first,
        trustedAutomation: {
          ...trustedAutomation,
          attribution: { ...trustedAutomation.attribution, onBehalfOf: "different-reader" },
        },
      },
    ]) {
      expect(f.storage.commitLiveUpdateJournal(retry).result).toEqual({
        kind: "refused",
        reason: "delivery-conflict",
      });
    }
    const named = f.capture(f.update("more", "named"), "named", {
      kind: "named",
      userId: "reader",
      grantId: "grant",
    });
    expect(f.storage.commitLiveUpdateJournal({ ...named, trustedAutomation }).result).toEqual({
      kind: "refused",
      reason: "authority-refused",
    });
  } finally {
    f.close();
  }
});

const personalHost = {
  mode: "service",
  hostId: "service",
  hostEpoch: parseHostEpoch(1),
  instanceId: "instance",
  connectionId: "connection",
} as const;
const helperId = `p-${"h".repeat(26)}`;
function personalEditor(f: Fixture) {
  const check = agentAccessCheck(
    "a".repeat(43),
    "https://share.example.test/mcp/agent/w/workspace",
    new Uint8Array(32).fill(7),
  )!;
  f.storage.claimWorkspaceIdentity({
    workspaceId: "workspace",
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  f.write((db) => {
    db.prepare(`INSERT INTO ${SERVICE_HOST_ENROLLMENTS}(workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,enabled,
      created_at_ms,updated_at_ms,demand_at_ms,accounted_bytes,generation,state,since_ms,changed_by) VALUES ('workspace',?,?,'owner',NULL,'epoch','stream',1,1,1,1,64,1,'live',1,'server')`).run(
      f.input.evidence.document.objectId,
      f.input.evidence.currentPath,
    );
    db.prepare(
      "INSERT INTO sync_relay_personal_agents(agent_id,owner_user_id,name,hue,status,epoch,created_at_ms) VALUES (?,'owner','Helper','olive','active',1,0)",
    ).run(helperId);
    db.prepare(`INSERT INTO sync_relay_personal_agent_connections(connection_id,agent_id,owner_user_id,client_id,resource_hash,agent_epoch,fence_epoch,connected_at_ms)
      VALUES ('helper-connection',?,'owner','client',?,1,0,0)`).run(helperId, check.resourceHash);
    db.prepare(
      "INSERT INTO sync_relay_personal_agent_tokens(token_hash,connection_id,kind,issued_at_ms,expires_at_ms) VALUES (?,'helper-connection','access',0,?)",
    ).run(check.accessTokenHash, 4_000_000_000_000);
    db.prepare(
      "INSERT INTO sync_relay_personal_agent_reach(agent_id,workspace_id,level,start_seq) VALUES (?,'workspace','edit',0)",
    ).run(helperId);
  });
  return {
    kind: "personal" as const,
    workspaceId: "workspace",
    agentId: helperId,
    connectionId: "helper-connection",
    accessTokenHash: check.accessTokenHash,
    resourceHash: check.resourceHash,
    fenceEpoch: 0,
  };
}

// Proves: the journal admits a personal agent's live edit only on behalf of
// the workspace's owner. Another account's agent is provenance-refused, and a
// context the agent declares changes neither its snapshot nor its replay.
it("admits a personal agent's live edit on behalf of its owner, and never by what it declares", () => {
  const f = registered({ deployment: true, host: personalHost });
  try {
    const actor = personalEditor(f);
    const helper = [{ kind: "agent", agentId: helperId, agentName: "Helper", onBehalfOf: "owner" }];
    const declaring = (
      input: Input,
      authorContext: import("@dohc/live-session-contract").LiveAuthorContext,
    ): Input => ({ ...input, metadata: { ...input.metadata, authorContext } });
    const human = { kind: "account" as const, accountId: "reader" };
    const otherAgent = {
      kind: "signed-out" as const,
      agent: { agentId: "other-agent", agentName: "Other", onBehalfOf: "reader", depth: 1 },
    };
    const anotherPersonal = {
      kind: "account" as const,
      accountId: "owner",
      agent: { agentId: `p-${"o".repeat(26)}`, depth: 0 },
    };
    const lastAction = () =>
      f.raw
        .prepare("SELECT last_action_at_ms FROM sync_relay_personal_agents WHERE agent_id=?")
        .get(helperId);
    const bytes = f.update("title", "Helper");
    // The edit by an agent whose record names another account, which its connection still authorizes here.
    f.write((db) => {
      db.prepare(
        "UPDATE sync_relay_personal_agents SET owner_user_id='other-owner' WHERE agent_id=?",
      ).run(helperId);
    });
    expect(
      f.storage.commitLiveUpdateJournal(f.capture(bytes, "helper-first", actor)).result,
    ).toEqual({ kind: "refused", reason: "provenance-refused" });
    expect(lastAction()).toEqual({ last_action_at_ms: null });
    f.write((db) => {
      db.prepare(
        "UPDATE sync_relay_personal_agents SET owner_user_id='owner' WHERE agent_id=?",
      ).run(helperId);
    });
    const first = f.capture(bytes, "helper-first", actor);
    expect(first.expectedAuthority).toEqual({
      principalKind: "personal",
      principalId: helperId,
      grantId: null,
      grantGeneration: null,
    });
    const accepted = f.storage.commitLiveUpdateJournal(first);
    expect(accepted.result).toMatchObject({ kind: "accepted", replayed: false });
    expect(accepted.admitted!.metadata.accepted.authority).toEqual(first.expectedAuthority);
    expect(accepted.admitted!.metadata.authorSnapshot).toEqual(helper);
    expect(lastAction()).toEqual({ last_action_at_ms: first.receivedAtMs });
    expect(f.storage.commitLiveUpdateJournal(declaring(first, human)).result).toMatchObject({
      kind: "accepted",
      replayed: true,
    });
    for (const [index, context] of [human, otherAgent, anotherPersonal].entries()) {
      const declared = declaring(
        f.capture(f.update("title", `Declared ${index}`), `helper-declared-${index}`, actor),
        context,
      );
      const admitted = f.storage.commitLiveUpdateJournal(declared);
      expect(admitted.result).toMatchObject({ kind: "accepted", replayed: false });
      expect(admitted.admitted!.metadata.authorSnapshot).toEqual(helper);
    }
    expect(
      f.raw
        .prepare(
          "SELECT delivery_id, author_context_json, author_snapshot_json FROM sync_relay_live_update_journal WHERE delivery_id LIKE 'helper-%' ORDER BY journal_cursor",
        )
        .all()
        .map((row) => ({
          ...row,
          author_snapshot_json: JSON.parse(String(row.author_snapshot_json)),
        })),
    ).toEqual(
      ["helper-first", "helper-declared-0", "helper-declared-1", "helper-declared-2"].map(
        (delivery_id) => ({ delivery_id, author_context_json: null, author_snapshot_json: helper }),
      ),
    );
  } finally {
    f.close();
  }
});

type Fixture = ReturnType<typeof registered>;
type Input = ReturnType<Fixture["capture"]> & {
  trustedAccount?: { accountId: string; name: string };
  metadata: ReturnType<Fixture["capture"]>["metadata"] & {
    authorContext?: import("@dohc/live-session-contract").LiveAuthorContext;
  };
};
const declared: AgentDeclaration = {
  agentId: "trip-agent-ü",
  onBehalfOf: "local-person",
  depth: 2,
};
const declare = (input: Input, agentDeclaration: AgentDeclaration): Input => ({
  ...input,
  trustedAccount: { accountId: input.expectedAuthority.principalId, name: "Owner" },
  metadata: {
    ...input.metadata,
    authorContext: {
      kind: "account",
      accountId: input.expectedAuthority.principalId,
      agent: {
        agentId: agentDeclaration.agentId,
        ...(agentDeclaration.onBehalfOf === null
          ? {}
          : { onBehalfOf: agentDeclaration.onBehalfOf }),
        depth: agentDeclaration.depth,
      },
    },
  },
});
const declarations = (f: Fixture) =>
  f.raw
    .prepare(
      "SELECT author_snapshot_json FROM sync_relay_live_update_journal WHERE author_context_json IS NOT NULL ORDER BY journal_cursor",
    )
    .all();
const admittedAgent = (
  metadata: import("@dohc/live-session-contract").AdmittedLiveUpdateMetadata | null | undefined,
) => metadata?.authorSnapshot?.find((author) => author.kind === "agent");
const expectedAgent = { kind: "agent", ...declared, onBehalfOf: "owner" };

it("binds an owner's declared agent to its delivery and refuses a changed, added, or removed declaration", () => {
  const f = registered({ deployment: true });
  try {
    const first = declare(f.capture(f.update(), "declared"), declared);
    const accepted = f.storage.commitLiveUpdateJournal(first);
    expect(accepted.result).toMatchObject({ kind: "accepted", replayed: false });
    expect(admittedAgent(accepted.admitted!.metadata)).toEqual(expectedAgent);
    expect(accepted.admitted!.metadata.accepted.authority).toEqual(first.expectedAuthority);
    expect(JSON.parse(String(declarations(f)[0]!.author_snapshot_json))).toContainEqual(
      expectedAgent,
    );
    expect(f.storage.commitLiveUpdateJournal(first).result).toMatchObject({
      kind: "accepted",
      replayed: true,
    });

    const plain = f.capture(f.update("more", "plain"), "plain");
    expect(admittedAgent(plain.cutToken.suffix[0]!.metadata)).toEqual(expectedAgent);
    const second = f.storage.commitLiveUpdateJournal(plain);
    expect(second.result).toMatchObject({ kind: "accepted", replayed: false });
    expect(second.admitted!.metadata.accepted).not.toHaveProperty("agentDeclaration");

    const { authorContext: _removed, ...undeclared } = first.metadata;
    const before = f.journalRows();
    for (const retry of [
      declare(first, { ...declared, agentId: "other-agent" }),
      declare(first, { ...declared, onBehalfOf: null }),
      declare(first, { ...declared, depth: 3 }),
      { ...first, metadata: undeclared },
      declare(plain, declared),
    ]) {
      expect(f.storage.commitLiveUpdateJournal(retry).result).toEqual({
        kind: "refused",
        reason: "delivery-conflict",
      });
    }
    expect(f.journalRows()).toEqual(before);
    expect(declarations(f)).toHaveLength(1);
  } finally {
    f.close();
  }
});
