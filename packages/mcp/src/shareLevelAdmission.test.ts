// An agent given a share level (--share-access view, comment or edit) is offered the tools that
// toolsList.main.json lists at that level. Each tool asks the desktop's socket for one verb, and
// socketAdmission.audit.expected.txt records what the socket answers that verb in a read-only shared
// view. This test pairs the two tables so a tool offered at a share level whose request the socket
// always refuses there cannot appear unnoticed. Today's disagreements are listed with their reasons.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MCP_RETURNS } from "./reference";
import mainTools from "./toolsList.main.json";

const SHARE_LEVELS = ["view", "comment", "edit"] as const;

// MCP_RETURNS describes these chat tools' answers in words, so it does not name their verbs.
const CHAT_VERBS: Record<string, string> = {
  dohc_create_group: "groupCreate",
  dohc_start_group_chat: "post",
  dohc_reply_to_chat: "reply",
  dohc_react_to_chat: "react",
};

// Offered at a share level, refused by the socket in every read-only shared view.
const OFFERED_BUT_REFUSED: Record<string, string> = {
  dohc_create_document:
    "Offered at Edit for joined workspaces, where the write runs. A received share refuses page writes until the recipient's agent step of ADR 0023.",
  dohc_edit_document:
    "Offered at Edit for joined workspaces, where the write runs. A received share refuses page writes until the recipient's agent step of ADR 0023.",
  dohc_create_record:
    "Offered at Edit for joined workspaces, where the write runs. A received share refuses Collection writes until the recipient's agent step of ADR 0023.",
  dohc_set_record_fields:
    "Offered at Edit for joined workspaces, where the write runs. A received share refuses Collection writes until the recipient's agent step of ADR 0023.",
  dohc_create_group:
    "Offered at Edit for joined workspaces. A received share's agent cannot post to chats, and ADR 0023 keeps it so.",
  dohc_start_group_chat:
    "Offered at Comment and Edit for joined workspaces. A received share's agent cannot post to chats, and ADR 0023 keeps it so.",
  dohc_reply_to_chat:
    "Offered at Comment and Edit for joined workspaces. A received share's agent cannot post to chats, and ADR 0023 keeps it so.",
  dohc_start_file_chat:
    "Offered at Comment and Edit for joined workspaces. A received share's agent cannot post to chats, and ADR 0023 keeps it so.",
  dohc_members:
    "Listed at every level while membership retires; only the original workspace manages its members.",
};

// Offered at a share level, but MCP_RETURNS names no socket verb for them, so the audit cannot
// pair them. Some answer inside the MCP server; give a new one a verb or a reason here.
const NOT_PAIRED = [
  "dohc_collection_access",
  "dohc_detect_apps",
  "dohc_list_files",
  "dohc_list_workspaces",
  "dohc_publish_app",
  "dohc_query_database",
  "dohc_read_file",
  "dohc_search_files",
  "dohc_test_app",
  "dohc_workspace_status",
];

const audit = readFileSync(
  new URL("../../../apps/desktop/src/cli/socketAdmission.audit.expected.txt", import.meta.url),
  "utf8",
);

/** Whether any audited request of each verb reached its handler in one situation. */
function reachesIn(situation: "read-only view" | "joined workspace"): Map<string, boolean> {
  const reaches = new Map<string, boolean>();
  let verb: string | undefined;
  for (const line of audit.split("\n")) {
    const header = /^## (\w+) #\d+ /u.exec(line);
    if (header) verb = header[1];
    else if (verb && line.startsWith(`${situation}: `)) {
      // A request the socket lets through names the first port its handler reached.
      const reached = / reached \w+ → /u.test(line) || line.includes('"dohc: reached:');
      reaches.set(verb, (reaches.get(verb) ?? false) || reached);
    }
  }
  return reaches;
}

it("offers no tool at a share level that the socket always refuses there, except the known ones", () => {
  const reaches = reachesIn("read-only view");
  const shared = (mainTools as { name: string; levels: string[] }[]).filter((tool) =>
    SHARE_LEVELS.some((level) => tool.levels.includes(level)),
  );
  const refused: string[] = [];
  const unpaired: string[] = [];
  for (const tool of shared) {
    const returns = MCP_RETURNS[tool.name];
    const verb = typeof returns === "object" ? returns.cli : CHAT_VERBS[tool.name];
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
    (mainTools as { name: string; levels: string[] }[])
      .filter((tool) => tool.name === name)
      .flatMap((tool) => tool.levels)
      .sort();
  for (const situation of ["read-only view", "joined workspace"] as const) {
    const reaches = reachesIn(situation);
    expect(reaches.get("react")).toBe(reaches.get("reply"));
  }
  expect(reachesIn("joined workspace").get("react")).toBe(true);
  expect(levels("dohc_reply_to_chat")).toEqual(["comment", "edit", "owner"]);
  expect(levels("dohc_react_to_chat")).toEqual(["owner"]);
});
