import { describe, expect, it } from "vitest";
import {
  activeMentionQuery,
  applyMentionCompletion,
  findMentions,
  matchMentionCandidates,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";

const you: MentionCandidate = {
  id: "user:you",
  kind: "user",
  handle: "you",
  label: "You",
  description: "you",
};
const agent: MentionCandidate = {
  id: "agent:default",
  kind: "agent",
  handle: "agent",
  label: "Your agent",
  description: "your agent",
};
const candidates = [you, agent];

describe("findMentions", () => {
  it("resolves known handles and reports their offsets", () => {
    const body = "Hey @agent can you loop in @you here?";
    const found = findMentions(body, candidates);
    expect(found.map((m) => m.candidate.id)).toEqual(["agent:default", "user:you"]);
    const first = found[0]!;
    expect(body.slice(first.start, first.end)).toBe("@agent");
  });

  it("ignores unknown handles so stray @tokens stay plain text", () => {
    expect(findMentions("filed under @todo and @backlog", candidates)).toEqual([]);
  });

  it("does not treat an email address as a mention", () => {
    expect(findMentions("ping ice@you.dev when done", candidates)).toEqual([]);
  });
});

describe("findMentions code-awareness (ignoreCode)", () => {
  it("ignores an @handle inside an inline-code span", () => {
    const body = "run `npm install @agent/pkg` first";
    expect(findMentions(body, candidates).map((m) => m.candidate.id)).toEqual(["agent:default"]);
    expect(findMentions(body, candidates, { ignoreCode: true })).toEqual([]);
  });

  it("ignores an @handle inside a fenced code block", () => {
    const body = "Setup:\n```\ndeps: @agent\n```\nthanks";
    expect(findMentions(body, candidates, { ignoreCode: true })).toEqual([]);
  });
});

describe("activeMentionQuery", () => {
  it("detects the token the caret is editing", () => {
    const value = "hi @age";
    expect(activeMentionQuery(value, value.length)).toEqual({ start: 3, query: "age" });
  });

  it("returns null after a space closes the token", () => {
    const value = "hi @agent ";
    expect(activeMentionQuery(value, value.length)).toBeNull();
  });
});

describe("matchMentionCandidates", () => {
  it("lists all candidates for an empty query, agent first", () => {
    expect(matchMentionCandidates("", candidates).map((c) => c.id)).toEqual([
      "agent:default",
      "user:you",
    ]);
  });
});

describe("applyMentionCompletion", () => {
  it("replaces the active token with the handle and a trailing space", () => {
    const value = "hi @ag";
    const active = activeMentionQuery(value, value.length)!;
    const result = applyMentionCompletion(value, active, agent);
    expect(result.value).toBe("hi @agent ");
    expect(result.caret).toBe(result.value.length);
  });
});
