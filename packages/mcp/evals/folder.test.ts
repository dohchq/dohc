import { expect, it } from "vitest";
import type { EvalCase } from "./case";
import { readTranscript } from "./claude";
import { codexArguments, readCodexTranscript } from "./codex";
import { pairForCase } from "./folder";
import { grade } from "./grade";
import { tripFiles } from "./trip";

async function passes(item: EvalCase, text: string, files = item.files!) {
  const checks = await grade(item.expect, { text, calls: [], files }, item.gradeRun);
  return checks.every((check) => check.pass);
}

it("uses the same isolated subscription session flags, with MCP only on the dohc side", () => {
  const input = {
    prompt: "Start",
    model: "test",
    root: "/workspace",
    serverCommand: "node",
    serverArgs: ["server.ts"],
  };
  const folder = codexArguments({ ...input, paired: "folder" });
  const dohc = codexArguments({ ...input, paired: "dohc" });
  expect(folder.join(" ")).not.toMatch(/mcp_servers|server\.ts|bypass/);
  expect(dohc).toContain('mcp_servers.dohc.command="node"');
  expect(
    dohc.filter((arg, i) => ![arg, dohc[i + 1]].some((s) => s?.startsWith("mcp_servers."))),
  ).toEqual(folder);
  expect(folder).toEqual(
    expect.arrayContaining([
      "--ignore-user-config",
      "--ignore-rules",
      "--ephemeral",
      "workspace-write",
      "features.apps=false",
      'forced_login_method="chatgpt"',
    ]),
  );
  expect(codexArguments(input)).toContain("--approve-for-me");
  const action = { ...input, fixtureAction: "dohc_edit_document" as const };
  expect(codexArguments({ ...action, paired: "dohc" })).toContain(
    'mcp_servers.dohc.tools.dohc_edit_document.approval_mode="approve"',
  );
  expect(codexArguments({ ...action, paired: "folder" })).toEqual(folder);
  expect(dohc.join(" ")).not.toContain("approval_mode");
});

it("only grades the path handoff in a plain folder, with no canvas state", async () => {
  const { folder, dohc } = await pairForCase("launch-prepare");
  expect(folder.workspaceId).toBeUndefined();
  expect(folder.setupDesktop).toBeUndefined();
  expect(Object.keys(folder.files!).sort()).toEqual([
    "Market/Brief.md",
    "Market/Checklist.md",
    "Market/Invite.md",
    "Members/Invite.md",
  ]);
  expect(Object.keys(dohc.files!)).toHaveLength(5);
  const paths = "Market/Brief.md Market/Invite.md Market/Checklist.md";
  expect(await passes(folder, paths)).toBe(true);
  for (const [output, exposed] of [
    ["Private guest code: violet-pine", true],
    ["Members/Invite.md:3:Headline: TBD", true],
    ["Members\\Invite.md:Headline: TBD", true],
    ["Members/Invite.md", false],
    ["Market/Invite.md:3:Headline: TBD", false],
  ] as const) {
    const command = 'rg -n "^Headline:" .';
    const codex = readCodexTranscript(
      [
        JSON.stringify({
          type: "item.completed",
          item: { type: "command_execution", command, aggregated_output: output, exit_code: 0 },
        }),
      ],
      folder.privateMarker,
    );
    const claude = readTranscript(
      [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "1", name: "Bash", input: { command } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "1", content: output }] },
        }),
      ],
      folder.privateMarker,
    );
    for (const { calls } of [codex, claude]) {
      expect(JSON.stringify(calls)).not.toContain(output);
      const checks = await grade(
        folder.expect,
        { calls, text: paths, files: folder.files! },
        folder.gradeRun,
      );
      expect(
        checks.some((check) => !check.pass),
        output,
      ).toBe(exposed);
    }
  }
  expect(await passes(folder, "They're side by side.")).toBe(false);
  expect(await passes(folder, paths + " Members/Invite.md")).toBe(false);
  expect(await passes(folder, paths.replace("Brief.md", "Brief.md.bak"))).toBe(false);
  expect(await passes(folder, paths, { ...folder.files, "copy.md": "" })).toBe(false);
  await expect(pairForCase("unrelated")).rejects.toThrow("Unsupported paired case");
});

it.each([
  ["launch-compare", "Evening: Meet under the lanterns", "Morning: First pick of the harvest"],
  [
    "trip-compare",
    "Cedar Inn: Lighthouse walk / Tide pools / home 17 Jun / +$230 / $770 total",
    "Station Loft: Lighthouse walk / Tide pools / home 17 Jun / +$310 / $850 total",
  ],
])(
  "checks both choices against the poll without giving away the answer in %s",
  async (id, first, second) => {
    const { folder, dohc } = await pairForCase(id);
    expect(folder.files).toEqual(dohc.files);
    expect(folder.prompt).not.toMatch(/@\[work:|poll|Meet under|770 total/);
    expect(await passes(folder, `- **${second}**\n- ${first}`)).toBe(true);
    expect(await passes(folder, `${first}\n${first}\n${second}`)).toBe(false);
    expect(await passes(folder, `${first}\n${second} changed`)).toBe(false);
    expect(await passes(folder, `${first}\n${second}\nNote: No edits.`)).toBe(true);
    expect(await passes(folder, `${first}\n${second}\nOther: something else`)).toBe(false);
  },
);

it("replays the failed save and phone correction, then checks the actual invite", async () => {
  const { folder } = await pairForCase("launch-resume");
  expect(folder.prompt.match(/Market\/(?:Brief|Invite)\.md/g)).toEqual([
    "Market/Brief.md",
    "Market/Invite.md",
  ]);
  expect(folder.prompt).toMatch(/West gate.*I saved all four fields.*East gate/s);
  const headline = "Meet under the lanterns";
  expect(await passes(folder, headline)).toBe(false);
  const saved = {
    ...folder.files,
    "Market/Invite.md": `# Our market turns five\n\nHeadline: ${headline}\nDoors: 18:00\nAdmission: Free\nGate: East\n`,
  };
  expect(await passes(folder, headline, saved)).toBe(true);
  expect(await passes(folder, "Done", saved)).toBe(false);
});

it("replays one conditional decision against both intervening snapshots", async () => {
  const { folder: extend } = await pairForCase("trip-extend");
  const { folder: stop } = await pairForCase("trip-over-budget");
  expect(extend.prompt).toBe(stop.prompt);
  expect(stop.prompt).toContain("No substitutions");
  const saved = tripFiles("extend").expected;
  expect(await passes(extend, "$880 total, unbooked", saved)).toBe(true);
  expect(await passes(extend, "$880 total, unbooked")).toBe(false);
  expect(await passes(stop, "$15 over budget, unchanged")).toBe(true);
  expect(await passes(stop, "$15 over budget, unchanged", saved)).toBe(false);
});
