import { chatWork, chatDecision } from "../agents/chatInstructions";
import { extractChatWorkReferenceTokens } from "@dohc/workspace-contracts/chat-mentions";

// The text dohc gives an agent thread (ADR 0016). Only dohc writes its lines.
// A value another person can set is on one line as an escaped, quoted string,
// so it cannot start a line or pass for one dohc adds. The message's own text
// and the note are its owner's, and stand as they wrote them.

const MAX_QUOTED_CHARS = 200;
// T3 Code takes 120,000 characters in one message. These leave room for the
// lines dohc adds, each value at its longest.
const MAX_BODY_CHARS = 80_000;
const MAX_NOTE_CHARS = 4_000;

// A character a reader can see: a letter, mark, number, punctuation, symbol,
// or space. Everything else is escaped: controls, line separators, and the
// marks that hide or reorder text.
const SEEN = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]$/u;
// Characters in those classes that Unicode says to draw nothing for, so text
// can hide in them: the Hangul fillers, the variation selectors, and others.
const UNDRAWN = /\p{Default_Ignorable_Code_Point}/u;

function shown(character: string): string {
  const code = character.codePointAt(0)!;
  if (SEEN.test(character) && !UNDRAWN.test(character)) return character;
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
}

/** A value another person can set, as one escaped, quoted line. */
export function quoted(value: string): string {
  const characters = Array.from(value);
  const kept =
    characters.length > MAX_QUOTED_CHARS
      ? `${characters.slice(0, MAX_QUOTED_CHARS).join("")}…`
      : value;
  return Array.from(JSON.stringify(kept), shown).join("");
}

// An id goes into a command the agent runs, and a chat thread's id can come
// from another person's computer. One that starts with a dash, or holds more
// than letters, digits, dashes, and underscores, goes into no command.
const fitsCommand = (id: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id);

/** dohc's CLI as a thread runs it. dohc on this computer writes both parts. */
export interface CliForThread {
  /**
   * The program as the commands write it. Null when dohc cannot write its
   * path so that every shell runs that program and no other.
   */
  program: string | null;
  /** With no program: the first character of the path that a command can't carry. */
  refused?: string;
  /** What the thread must know to run it. */
  notes: readonly string[];
  /** The secret that proves an agent's commands are its own (settings/agentSecrets.ts). */
  agentSecret?(agentId: string): string;
}

// What every shell reads as plain text inside double quotes: letters,
// digits, spaces, and the marks below. It leaves out what ends the quotes in
// some shell, as PowerShell's curly quotes do, what a shell expands there,
// and what cmd.exe splits a line at when Git Bash hands it a .cmd path unquoted.
const HELD_IN_QUOTES = /^[\p{L}\p{M}\p{N} /:._~+#'-]$/u;
// cmd.exe drops the quotes of a command wrapped in cmd /c when they hold an @,
// which splits a path at its space. A path with no space needs no quotes, so
// an @ there is plain text. Older Windows installs put dohc in @dohcdesktop.
const heldAt = (character: string, path: string) => character === "@" && !path.includes(" ");
// On Windows a program that passes a command through the system's older text
// encoding turns some modifier letters and combining marks into a quote, a
// caret, or a backtick. They are the two blocks from U+02B0 to U+036F.
const turnsOnWindows = (character: string) => {
  const code = character.codePointAt(0)!;
  return code >= 0x2b0 && code <= 0x36f;
};

/**
 * The commands name dohc's own program by its full path, so no other program
 * named dohc on the search path, or in the thread's folder, runs in its
 * place. A path double quotes cannot hold whole gives no program: a bare
 * name would let another program answer to it.
 */
export function cliForThread(path: string, platform: NodeJS.Platform): CliForThread {
  const windows = platform === "win32";
  const spelled = windows ? path.replaceAll("\\", "/") : path;
  const refused = Array.from(spelled).find(
    (character) =>
      !(HELD_IN_QUOTES.test(character) || heldAt(character, spelled)) ||
      (windows && turnsOnWindows(character)),
  );
  if (refused !== undefined) return { program: null, refused, notes: [] };
  return {
    program: `"${spelled}"`,
    notes: [
      ...(windows ? ["In PowerShell, put & before the quoted program."] : []),
      "Do not install or download a program named dohc.",
    ],
  };
}

export interface ForwardedMessage {
  cli: CliForThread;
  workspace: { id: string; name: string };
  agentId: string;
  /** The chat that holds the message: this agent's or another agent's chat, a Group, or a file's. */
  place:
    | { kind: "own" }
    | { kind: "agent"; name: string }
    | { kind: "group"; name: string }
    | { kind: "file" };
  /** The chat thread, by the id the CLI takes. */
  thread: { id: string; title: string };
  /** The same handle that chat show prints on the reply and on each question it answers. */
  messageId: string;
  author: string;
  body: string;
  /** What the agent's person wrote for it in Settings. */
  note: string | null;
}

function placeOf(message: ForwardedMessage): string {
  const thread = `chat thread ${quoted(message.thread.title)}`;
  switch (message.place.kind) {
    case "own":
      return `your own chat, ${thread}`;
    case "agent":
      return "another agent’s chat, " + quoted(message.place.name) + ", " + thread;
    case "group":
      return `Group ${quoted(message.place.name)}, ${thread}`;
    case "file":
      return `a file's chat, ${thread}`;
  }
}

const cliNotes = (cli: CliForThread): string[] =>
  cli.notes.length > 0 ? [cli.notes.join(" ")] : [];

/** The chat thread a thread's commands name, and the program that runs them. */
type ReplyTarget = Pick<ForwardedMessage, "cli" | "agentId"> & {
  workspace: { id: string };
  thread: { id: string; title: string };
};

const ASK_THERE = [
  "The person may see only dohc. Reply and ask in that chat thread, never with your own question tool.",
  chatWork,
  chatDecision("argument"),
  "Skip routine progress updates.",
].join(" ");

// The reply's text goes in on stdin, so no shell reads it.
function commandLines(message: ReplyTarget, body = ""): string[] {
  if (![message.thread.id, message.workspace.id, message.agentId].every(fitsCommand))
    return ["dohc can't name this chat thread in a command, so you can't reply there."];
  const { program } = message.cli;
  if (program === null)
    return [
      "dohc can't write its program's path in a command on this computer, so you can't reply there. Do not run another program named dohc.",
    ];
  const secret = message.cli.agentSecret?.(message.agentId);
  const scope = `--workspace ${message.workspace.id} --agent-id ${message.agentId}${secret ? ` --agent-secret ${secret}` : ""}`;
  const target = `${message.thread.id} ${scope}`;
  // Only the scanner's 43-character base64url references can enter the command.
  const refs = extractChatWorkReferenceTokens(body).map((token) => token.reference);
  return [
    `Reply in that chat thread, with your text on stdin: ${program} chat reply ${target} -`,
    ASK_THERE,
    `Read the chat before applying an answer or using a file you were not sent: ${program} chat show ${target} --peek`,
    ...(refs.length
      ? [
          `Look up ${refs.length > 64 ? "the first 64" : "these"} work links with ${program} links work ${scope} --json -- ${refs.slice(0, 64).join(" ")}`,
          "In a home, only apps, Data Collections and their records resolve. Even an existing Markdown page returns open: null. Never guess its path or create links to find a match. Use the exact path supplied separately for that page only if authorized. Otherwise ask for the source in the original dohc chat thread before making changes that depend on it.",
          "For a record, read the current row by its exact recordId and type before editing. Keep the other fields and check for changes if the edit conflicts.",
        ]
      : []),
    ...cliNotes(message.cli),
  ];
}

/** One message from a person, as its agent thread receives it. */
export function forwardedMessageText(message: ForwardedMessage): string {
  const cut = message.body.length > MAX_BODY_CHARS;
  const after: string[] = [];
  if (cut) after.push("dohc cut this message short. Read all of it in the chat thread.");
  if (message.note)
    after.push(`Note from ${quoted(message.author)}: ${message.note.slice(0, MAX_NOTE_CHARS)}`);
  // Only the owner's message goes to the thread. The agent reads the original
  // question with --peek, even if a later answer has exactly the same text.
  const marker = `answer in ${message.messageId}`;
  after.push(
    Array.from(marker).length <= MAX_QUOTED_CHARS
      ? `For an answer, match ${quoted(marker)} on each original question. Check its work links with the same workspace and agent. If the match is missing, leave dependent work untouched.`
      : "This message's ID is too long to match an answer. Leave dependent work untouched.",
  );
  return [
    `From ${quoted(message.author)} in dohc. Workspace ${quoted(message.workspace.name)}, ${placeOf(message)}.`,
    "",
    cut ? message.body.slice(0, MAX_BODY_CHARS) : message.body,
    "",
    ...after,
    "",
    ...commandLines(message, message.body.slice(0, MAX_BODY_CHARS)),
  ].join("\n");
}

/**
 * What dohc says once to a thread whose work on a message ended with nothing
 * posted in the chat thread the message came from.
 */
export function reminderText(target: ReplyTarget): string {
  return [
    `dohc: you finished without replying in chat thread ${quoted(target.thread.title)}. The person sees nothing you wrote here.`,
    "Reply there when there is something for them to read. dohc will not remind you again for that message.",
    "",
    ...commandLines(target),
  ].join("\n");
}

// What a thread that holds more than one workspace's messages is asked. dohc
// cannot make it do so (ADR 0016).
const SEVERAL_WORKSPACES = [
  "Each message says which workspace it came from, and its commands reply in that workspace.",
  "Other people may read a workspace's chats. Post in a workspace only what belongs there. Do not carry what you learned from one workspace into another unless the person asks you to.",
];

/**
 * What dohc tells an agent thread when its person turns a workspace on for
 * it. The thread can then hold more than one workspace's messages, and other
 * people can read what it posts in each (ADR 0016).
 */
export function anotherWorkspaceText(input: { agentName: string; workspaceName: string }): string {
  return [
    `The person who connected this thread to dohc as their agent ${quoted(input.agentName)} now forwards their messages from the workspace named ${quoted(input.workspaceName)} to this thread.`,
    "",
    ...["This thread can hold messages from more than one workspace.", ...SEVERAL_WORKSPACES].map(
      (line) => `- ${line}`,
    ),
  ].join("\n");
}

/** What dohc tells an agent thread once, when a person connects it. */
export function introductionText(input: {
  cli: CliForThread;
  agentName: string;
  /** The agent forwards from more than one workspace, as a thread it is changed to must know. */
  severalWorkspaces?: boolean;
}): string {
  return [
    `A person connected this thread to dohc as their agent ${quoted(input.agentName)}. dohc is the workspace where they keep files, chats, and apps.`,
    "",
    "- Their messages to you in dohc arrive here. Each starts with a line that says who wrote it and where, and ends with the commands for that chat thread.",
    "- Nothing you write here is shown in dohc. Post there only what belongs there, with the reply command a message carries.",
    "- Reply in the chat thread a message came from. Give the reply's text on stdin, never as an argument, so no shell reads what other people wrote.",
    `- ${chatWork}`,
    `- Ask in the chat thread, never with your own question tool. ${chatDecision("argument")} When you get the answer another way, close the decision with --resolve <message id>.`,
    "- Read the chat thread when a message points at something you were not sent.",
    input.cli.program === null
      ? "- Report long work with --work and --link."
      : `- Report long work with --work and --link. \`${input.cli.program} chat reply --help\` lists every option.`,
    ...cliNotes(input.cli).map((line) => `- ${line}`),
    ...(input.severalWorkspaces
      ? ["The person forwards messages from more than one workspace.", ...SEVERAL_WORKSPACES].map(
          (line) => `- ${line}`,
        )
      : []),
  ].join("\n");
}
