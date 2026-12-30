import {
  LinksConnectionsInput,
  LinksConnectionsResult,
  LinksEdgesInput,
  LinksEdgesResult,
  LinksInInput,
  LinksInResult,
  LinksResolveInput,
  LinksResolveResult,
  LinksWorkInput,
  LinksWorkResult,
} from "./links";
import { CURSOR_FLAG, EVERY_MCP_LEVEL, type OperationFamily } from "./operationDeclaration";

const unavailable = "Workspace links are unavailable.";
const workLinkScope =
  "Work links are opaque. In a home, only apps (folder in open.path), Data Collections and their records (open.datasetPath) resolve. On a received canvas, lookup covers only available file widgets and granted list widgets.";
const pageLinks =
  "Unavailable links return open: null. In a home this includes existing Markdown pages because lookup hides their paths. Never guess a path or create links to find a match. For authorized work, use the exact path supplied separately or returned for that widget by an owner's canvas read. Otherwise ask for the source in the original thread before dependent edits.";

export const LINKS_DECLARATIONS = {
  linksEdges: {
    access: "read",
    admission: { receivedShare: "anywhere", readOnlyWorkspace: "handler-decides" },
    capabilityId: "links.edges",
    input: LinksEdgesInput,
    result: LinksEdgesResult,
    ipc: {
      channel: "desktop:links-edges",
      inactiveMessage: "Graph read stopped because this window changed workspaces.",
    },
    cli: {
      verb: "linksEdges",
      command: ["links", "edges"],
      summary: "Read a bounded page of file links.",
      operands: "",
      flags: [CURSOR_FLAG],
      unavailable,
      example: [],
    },
    mcp: {
      tool: "dohc_links_edges",
      levels: EVERY_MCP_LEVEL,
      group: "files-and-links",
      description:
        "Read a bounded page of file links and isolated Markdown files and drawings. Continue nextCursor until null. indexBuilding reports active indexing; unchecked names uncertified sources; mountsCovered reports mount coverage.",
    },
  },
  linksConnections: {
    access: "read",
    admission: { receivedShare: "own-answer", readOnlyWorkspace: "handler-decides" },
    capabilityId: "links.connections",
    input: LinksConnectionsInput,
    result: LinksConnectionsResult,
    ipc: {
      channel: "desktop:links-connections",
      inactiveMessage: "Graph read stopped because this window changed workspaces.",
    },
    cli: {
      verb: "linksConnections",
      command: ["links", "connections"],
      summary: "Read how Collections, apps, and automations connect.",
      operands: "",
      unavailable,
      example: [],
    },
    mcp: {
      tool: "dohc_links_connections",
      levels: EVERY_MCP_LEVEL,
      group: "files-and-links",
      description:
        "Read how the workspace's Collections, apps, automations, and Groups connect, from files on this computer. A Document Collection is a node of kind document-collection, and a Data Collection one of kind dataset. approval says whether an app's data access is approved on this computer or only requested in app.publish.json. records lists each Collection's record files. complete is false when the answer was cut to fit 64 KiB. A received share lists only its shared Collections, their records, and Relations between them. An ended share, a joined workspace, or a call from inside shared-with-me returns scope share-omitted with nothing listed.",
    },
  },
  linksIn: {
    access: "read",
    admission: { receivedShare: "anywhere", readOnlyWorkspace: "handler-decides" },
    capabilityId: "links.in",
    input: LinksInInput,
    result: LinksInResult,
    ipc: {
      channel: "desktop:links-in",
      inactiveMessage: "Linked mentions stopped because this window changed workspaces.",
    },
    cli: {
      verb: "linksIn",
      command: ["links", "in"],
      summary: "Read documents that link to a file.",
      operands: "<subject-json>",
      flags: [CURSOR_FLAG],
      unavailable,
      example: ['{"path":"a.md"}'],
    },
    mcp: {
      tool: "dohc_links_in",
      levels: EVERY_MCP_LEVEL,
      group: "files-and-links",
      description:
        "Read a bounded page of documents linking to a file. indexBuilding reports active indexing; unchecked names omitted sources. complete excludes mount coverage, reported by mountsCovered. Cursors carry index state across pages.",
    },
  },
  linksResolve: {
    access: "read",
    admission: { receivedShare: "anywhere", readOnlyWorkspace: "handler-decides" },
    capabilityId: "links.resolve",
    input: LinksResolveInput,
    result: LinksResolveResult,
    ipc: {
      channel: "desktop:links-resolve",
      inactiveMessage: "Link navigation stopped because this window changed workspaces.",
    },
    cli: {
      verb: "linksResolve",
      command: ["links", "resolve"],
      summary: "Resolve links from one document.",
      operands: "<source> <literals-json>",
      unavailable,
      example: ["a.md", '[{"kind":"wikilink","literal":"b"}]'],
    },
    mcp: {
      tool: "dohc_links_resolve",
      levels: EVERY_MCP_LEVEL,
      group: "files-and-links",
      description:
        "Resolve wikilink or Markdown literals from one source document using the engine's link rules.",
    },
  },
  describeWorkReferences: {
    access: "read",
    admission: { receivedShare: "standalone", readOnlyWorkspace: "handler-decides" },
    capabilityId: "work.reference.describe",
    input: LinksWorkInput,
    result: LinksWorkResult,
    ipc: {
      channel: "desktop:describe-work-references",
      inactiveMessage: "This window changed workspaces.",
    },
    cli: {
      verb: "linksWork",
      command: ["links", "work"],
      summary: "Look up app, list and record links or shared canvas widgets.",
      operands: "<reference>...",
      notes: [
        "Pass up to 64 bare REF strings from @[work:REF] after --. Read links in request order.",
        workLinkScope,
        pageLinks,
      ],
      unavailable,
      example: ["A".repeat(43)],
    },
    mcp: {
      tool: "dohc_links_work",
      levels: ["owner", "view", "comment", "edit"],
      group: "files-and-links",
      description: `Pass only the REF strings from @[work:REF] in references. Read links in request order. ${workLinkScope} ${pageLinks} For a home Data Collection, pass open.datasetPath to dohc_dataset to describe its schema or to dohc_call to run an approved operation by name. For a record, filter by primary key using open.recordId exactly as returned. The row may be gone. For a received list, use dohc_collection_access with open.datasetId to describe then invoke a granted operation.`,
    },
  },
} as const satisfies OperationFamily;
