import { describe, expect, it } from "vitest";
import {
  CHAT_FILE_LINK_WITHHELD,
  activeMentionQuery,
  applyMentionCompletion,
  codeRanges,
  extractChatFileReferences,
  extractChatWorkReferenceTokens,
  findMentions,
  formatChatWorkReferenceToken,
  matchMentionCandidates,
  projectChatFileLinks,
  scanMentionTokens,
  type MentionCandidate,
} from "./chatMentions";

const you: MentionCandidate = {
  id: "user:you",
  kind: "user",
  handle: "you",
  label: "You",
};
const agent: MentionCandidate = {
  id: "agent:default",
  kind: "agent",
  handle: "agent.ops_v2",
  label: "Your agent",
};
const candidates = [you, agent];

describe("shared mention scanning", () => {
  it("uses the renderer boundary and handle charset", () => {
    const body = "@YOU (@agent.ops_v2) [@you] ice@you.dev @unknown @K @ſ";
    expect(scanMentionTokens(body).map((mention) => mention.handle)).toEqual([
      "YOU",
      "agent.ops_v2",
      "you",
      "unknown",
      "K",
      "ſ",
    ]);
    expect(findMentions(body, candidates).map((mention) => mention.candidate.id)).toEqual([
      "user:you",
      "agent:default",
      "user:you",
    ]);
    // Of two candidates with one handle, the first is named, also once an unknown name has read the whole list.
    const twins = [you, { ...agent, handle: "You" }];
    expect(findMentions("@nobody @you", twins).map((mention) => mention.candidate.id)).toEqual([
      "user:you",
    ]);
  });

  it("makes inline code and both fence styles inert", () => {
    const body = [
      "@you outside",
      "`@you inline`",
      "```ts",
      "@you backtick fence",
      "```",
      "~~~~",
      "@agent.ops_v2 tilde fence",
      "~~~~",
    ].join("\n");
    expect(scanMentionTokens(body, { ignoreCode: true }).map((mention) => mention.handle)).toEqual([
      "you",
    ]);
    expect(
      findMentions(body, candidates, { ignoreCode: true }).map((mention) => mention.handle),
    ).toEqual(["you"]);
    expect(codeRanges(body)).toHaveLength(3);
  });

  it("trims sentence punctuation from handles while preserving interior dots", () => {
    const punctuationCandidates: MentionCandidate[] = [
      { id: "agent", kind: "agent", handle: "agent", label: "Agent" },
      { id: "dotted", kind: "agent", handle: "a.b", label: "Dotted" },
    ];
    const body = "@agent. @agent, @agent... @a.b";

    const tokens = scanMentionTokens(body);
    expect(tokens.map((mention) => mention.handle)).toEqual(["agent", "agent", "agent", "a.b"]);
    expect(tokens.map((mention) => body.slice(mention.start, mention.end))).toEqual([
      "@agent",
      "@agent",
      "@agent",
      "@a.b",
    ]);
    expect(
      findMentions(body, punctuationCandidates).map((mention) => mention.candidate.handle),
    ).toEqual(["agent", "agent", "agent", "a.b"]);
  });
});

describe("shared mention composer helpers", () => {
  it("finds, ranks, and applies an active completion", () => {
    const value = "ask @agent.o next";
    const active = activeMentionQuery(value, 12);
    expect(active).toEqual({ start: 4, query: "agent.o" });
    expect(matchMentionCandidates("agent.o", candidates)).toEqual([agent]);
    expect(applyMentionCompletion(value, active!, agent)).toEqual({
      value: "ask @agent.ops_v2  next",
      caret: 18,
    });
  });
});

describe("work links", () => {
  const ref = "A".repeat(42) + "_";
  it("reads a work link as a work reference, never as a file", () => {
    const body = `See ${formatChatWorkReferenceToken(ref)} and @[notes/plan.md]`;
    expect(extractChatWorkReferenceTokens(body)).toEqual([
      { reference: ref, start: 4, end: 4 + 51, text: `@[work:${ref}]` },
    ]);
    expect(extractChatFileReferences(body)).toEqual([{ path: "notes/plan.md" }]);
  });
});

describe("withholding file links", () => {
  const ref = "A".repeat(42) + "_";
  const out = CHAT_FILE_LINK_WITHHELD;

  it("names a kept file link by the path its reader knows, with its heading", () => {
    const fromTeam = (path: string) =>
      path.startsWith("acme/team/") ? path.slice("acme/".length) : null;
    expect(
      projectChatFileLinks(`@[acme/team/a.md#Goals] @[work:${ref}] @[acme/b.md]`, fromTeam),
    ).toBe(`@[team/a.md#Goals] @[work:${ref}] ${out}`);
  });
});
