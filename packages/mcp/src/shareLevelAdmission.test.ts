// An agent given a share level (--share-access view, comment or edit) is offered the tools that
// toolsList.main.json lists at that level. Each tool asks the desktop's socket for one verb, and
// socketAdmission.audit.expected.txt records what the socket answers that verb in a read-only shared
// view and in a canvas someone shared. This test pairs the two tables so a tool offered at a share
// level whose request the socket always refuses there cannot appear unnoticed. Today's disagreements
// are listed with their reasons.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MCP_RETURNS } from "./reference";
import mainTools from "./toolsList.main.json";

const SHARE_LEVELS = ["view", "comment", "edit"] as const;
const tools = mainTools as { name: string; levels: string[] }[];

// MCP_RETURNS describes these tools' answers in words, so it does not name their verbs.
const DESCRIBED_VERBS: Record<string, string> = {
  dohc_collection_access: "dataset",
  dohc_create_group: "groupCreate",
  dohc_start_group_chat: "post",
  dohc_reply_to_chat: "reply",
  dohc_react_to_chat: "react",
  dohc_workspace_status: "workspaceStatus",
  dohc_write_file: "fileWrite",
};

const RECORD_WRITE =
  "Offered at Edit for joined workspaces, where the write runs. It writes Document Collections, which a received share refuses and ADR 0023 leaves for later (#5688).";
const CHAT_WRITE =
  "Offered at Comment and Edit for joined workspaces. A received share refuses chat writes, and under ADR 0023 its agent still doesn't post in the Room (#5688).";

// Offered at a share level, refused by the socket in every read-only shared view.
const OFFERED_BUT_REFUSED: Record<string, string> = {
  dohc_create_document:
    "Offered at Edit for joined workspaces, where the write runs. A received share edits existing pages at Edit but doesn't create them yet.",
  dohc_create_record: RECORD_WRITE,
  dohc_set_record_fields: RECORD_WRITE,
  dohc_create_group:
    "Offered at Edit for joined workspaces. A received share refuses chat writes, and Groups retire with membership under ADR 0023.",
  dohc_start_group_chat: CHAT_WRITE,
  dohc_reply_to_chat: CHAT_WRITE,
  dohc_start_file_chat: CHAT_WRITE,
  dohc_members:
    "Listed at every level while membership retires; only the original workspace manages its members.",
};

// Offered at a share level, but the audit cannot pair them. Most answer inside the MCP server and
// name no socket verb. dohc_publish_app asks for appPublication, but the audit samples no
// verifyFrontend, the one action a received share runs. Give a new tool a verb or a reason here.
const NOT_PAIRED = [
  "dohc_detect_apps",
  "dohc_list_files",
  "dohc_list_workspaces",
  "dohc_publish_app",
  "dohc_query_database",
  "dohc_read_file",
  "dohc_search_files",
  "dohc_test_app",
];

const audit = readFileSync(
  new URL("../../../apps/desktop/src/cli/socketAdmission.audit.expected.txt", import.meta.url),
  "utf8",
);

// The audit situations that stand for each place. A tool counts if it works in either shared view.
const AUDITED = {
  "shared view": ["read-only view", "received canvas"],
  "joined workspace": ["joined workspace"],
} as const;

/**
 * Whether any audited request of each verb reached its handler in a shared view or a joined
 * workspace. A verb with several actions counts as reached if any sampled action did.
 */
function reachesIn(place: keyof typeof AUDITED): Map<string, boolean> {
  const reaches = new Map<string, boolean>();
  let verb: string | undefined;
  for (const line of audit.split("\n")) {
    const header = /^## (\w+) #\d+ /u.exec(line);
    if (header) verb = header[1];
    else if (verb && AUDITED[place].some((name) => line.startsWith(`${name}: `))) {
      // A request the socket lets through names the first port its handler reached.
      const reached = / reached \w+ → /u.test(line) || line.includes('"dohc: reached:');
      reaches.set(verb, (reaches.get(verb) ?? false) || reached);
    }
  }
  return reaches;
}

it("offers no tool at a share level that the socket always refuses there, except the known ones", () => {
  const reaches = reachesIn("shared view");
  const shared = tools.filter((tool) => SHARE_LEVELS.some((level) => tool.levels.includes(level)));
  const refused: string[] = [];
  const unpaired: string[] = [];
  for (const tool of shared) {
    const returns = MCP_RETURNS[tool.name];
    const verb = typeof returns === "object" ? returns.cli : DESCRIBED_VERBS[tool.name];
    if (verb === undefined) unpaired.push(tool.name);
    else if (!reaches.has(verb)) throw new Error(`The socket audit has no request for ${verb}.`);
    else if (!reaches.get(verb)) refused.push(tool.name);
  }
  expect(unpaired.sort()).toEqual(NOT_PAIRED);
  expect(refused.sort()).toEqual(Object.keys(OFFERED_BUT_REFUSED).sort());
});

it("offers resolving a comment only to the owner while replies reach every commenter", () => {
  // The socket admits a reaction (which resolves a comment) wherever it admits a reply: in a
  // joined workspace, and nowhere in a read-only shared view. MCP offers replies at Comment and
  // Edit but reactions only to the owner, so an agent at Comment can reply to a comment and not
  // resolve it. Offering reactions at share levels is a separate decision that #5803 left open.
  const levels = (name: string) =>
    tools
      .filter((tool) => tool.name === name)
      .flatMap((tool) => tool.levels)
      .sort();
  for (const place of ["shared view", "joined workspace"] as const) {
    const reaches = reachesIn(place);
    expect(reaches.get("react")).toBe(reaches.get("reply"));
  }
  expect(reachesIn("joined workspace").get("react")).toBe(true);
  expect(levels("dohc_reply_to_chat")).toEqual(["comment", "edit", "owner"]);
  expect(levels("dohc_react_to_chat")).toEqual(["owner"]);
});
