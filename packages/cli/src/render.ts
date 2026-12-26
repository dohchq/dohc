import {
  AGENT_RUN_SCAN_MAX_PAGES,
  isReversibleRestoreBatchCorrelationId,
} from "@dohc/workspace-contracts/agent-run-undo";
import {
  keptPageLines,
  type CliGrepContextMessage,
  type CliGrepMatch,
  type CliResultByVerb,
} from "./protocol";
import type { PrivateCopyLastMerge } from "@dohc/workspace-contracts/private-copy";
import { renderAuthorDisplayName } from "./chatIdentity";
import {
  formatStreamPosition,
  messageMetadata,
  renderDecisionOptions,
  renderThreadMarkdown,
} from "./threadMarkdown";
import { DohcCliError } from "./errors";
import { formatStoredBytes } from "./account";

type GroupsResult = CliResultByVerb["groups"];
type ThreadsResult = CliResultByVerb["threads"];
type InboxResult = CliResultByVerb["inbox"];
type NoticesResult = CliResultByVerb["notices"];
type ShowResult = CliResultByVerb["show"];
type PostResult = CliResultByVerb["post"];
type ReplyResult = CliResultByVerb["reply"];
type ReactResult = CliResultByVerb["react"];
type ExportResult = CliResultByVerb["export"];

function lineSafe(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function conflictLines(
  page: Pick<
    Extract<CliResultByVerb["versionConflicts"], { ok: true }>,
    "conflicts" | "nextAfterConflictId"
  >,
): string[] {
  return [
    ...page.conflicts.flatMap((conflict) => [
      `${conflict.conflictId} · ${conflict.origin} · ${lineSafe(conflict.path)}${conflict.contentKind === "binary" ? " · binary" : ""}`,
      ...(conflict.incomingPath
        ? [`  The incoming side is at ${lineSafe(conflict.incomingPath)}`]
        : []),
      ...(conflict.waiting
        ? [
            "  A newer version from another computer is waiting. It comes in after you resolve this conflict.",
          ]
        : []),
      ...(conflict.origin === "sync" &&
      conflict.currentText !== null &&
      conflict.incomingText !== null &&
      !conflict.incomingPath &&
      conflict.path.endsWith(".md")
        ? [
            `  Your own text from before is in History: dohc history list '${lineSafe(conflict.path).replaceAll("'", "'\\''")}'`,
          ]
        : []),
    ]),
    ...(page.nextAfterConflictId
      ? [`More conflicts; use --after ${page.nextAfterConflictId}`]
      : []),
  ];
}

function renderAccountDeletionPreview(preview: CliResultByVerb["accountDeletePreview"]): string {
  const local = preview.workspaces.map((workspace) => lineSafe(workspace.name));
  return [
    `Deleting ${preview.email} on ${preview.server} removes it from the server, with:`,
    `  ${counted(local.length, "workspace", "workspaces")} on this computer${local.length ? `: ${local.join(", ")}` : ""}`,
    `  ${counted(preview.workspacesElsewhere, "workspace", "workspaces")} not on this computer`,
    `  ${formatStoredBytes(preview.storedBytes)} of stored files, data, apps, chats, and history`,
    `  ${counted(preview.ownedShareCount, "share", "shares")} you own. People you shared with lose access and keep their copies.`,
    "  your access to shares others gave you",
    "Copies on this computer stay. This cannot be undone.",
    "If you create an account again later, this server will not accept your old copies of these workspaces.",
    "The server's backups keep the data until they expire.",
    "",
    ...(preview.hasPassword === false
      ? [
          "This account signs in without a password. Set one first to confirm deletion:",
          `  ${preview.server.replace(/\/+$/u, "")}/account/forgot-password`,
          "Setting a password signs this computer out. Sign in again, then run dohc account deletePreview for a new preview.",
        ]
      : [
          "To delete, run this within five minutes. dohc asks for the account password:",
          `  dohc account delete --server ${preview.server} --preview-token ${preview.previewToken}`,
        ]),
  ].join("\n");
}

function renderEndedCopyPreview(
  preview: Extract<CliResultByVerb["endedCopyPreview"], { ok: true }>,
): string {
  const more = preview.unsentTotal - preview.unsent.length;
  const ended = preview.membership ? "Your membership ended" : "The share ended";
  return [
    `${lineSafe(preview.name)} in ${lineSafe(preview.folder)}`,
    `${ended}.`,
    ...(preview.unsentTotal > 0
      ? [
          `${counted(preview.unsentTotal, "file", "files")} may exist only here:`,
          ...preview.unsent.map((path) => `  ${lineSafe(path)}`),
          ...(more > 0 ? [`  and ${more} more`] : []),
        ]
      : []),
    ...(preview.recoveryCopies > 0
      ? [
          `${counted(preview.recoveryCopies, "recovery copy", "recovery copies")} may hold edits the owner never got. Both commands move them to the trash. Look first in:`,
          ...preview.recoveryFolders.map((folder) => `  ${lineSafe(folder)}`),
        ]
      : []),
    ...(preview.unsentComplete
      ? preview.unsentTotal === 0 && preview.recoveryCopies === 0
        ? ["Every file here matches what the share last sent."]
        : []
      : ["dohc couldn't check every file. Others may exist only here too."]),
    ...(preview.typing ? ["Typing waiting to recover stays in Notices."] : []),
    ...(preview.secrets
      ? ["The secrets saved for it on this computer are deleted. That can't be undone."]
      : []),
    "",
    "Within ten minutes, run one of these:",
    `  dohc ended-copy trash ${preview.copyId} --preview-token ${preview.previewToken}`,
    "    moves the whole folder to the trash",
    `  dohc ended-copy keep ${preview.copyId} --preview-token ${preview.previewToken}`,
    "    keeps the files as yours, and moves the copy's History, chats and recovery copies to the trash",
  ].join("\n");
}

type CopyAnswer<
  Verb extends
    | "privateCopyCreate"
    | "privateCopyList"
    | "privateCopyUpdate"
    | "privateCopyReview"
    | "privateCopyResolve"
    | "privateCopyMerge"
    | "privateCopyFinish",
> = Extract<CliResultByVerb[Verb], { ok: true }>;

function listOf(paths: readonly string[], total = paths.length): string[] {
  return [
    ...paths.map((path) => `  ${lineSafe(path)}`),
    ...(total > paths.length ? [`  and ${total - paths.length} more`] : []),
  ];
}

function copyChanges({
  changes,
  changesTotal,
}: Pick<CopyAnswer<"privateCopyReview">, "changes" | "changesTotal">): string[] {
  return listOf(
    changes.map(({ change, path, from, edited }) =>
      from === undefined
        ? `${change} ${path}`
        : `${change}${edited ? " and edited" : ""} ${from} to ${path}`,
    ),
    changesTotal,
  );
}

const copyConflicts = (conflicts: readonly string[]): string[] =>
  conflicts.length === 0
    ? []
    : [
        `${counted(conflicts.length, "file", "files")} changed in both. The copy keeps its own until you choose:`,
        ...listOf(conflicts),
        "  Settle each with dohc copy resolve <path> --keep copy or --keep workspace.",
      ];

// What a person said to the last merge, or that they still can.
function lastMergeLine({ lastMerge }: { lastMerge?: PrivateCopyLastMerge }): string[] {
  if (!lastMerge) return [];
  const { askedAtMs, state, files = 0, leftOut = 0, reason } = lastMerge;
  const asked = `Last asked to merge ${dateTime(askedAtMs)}:`;
  switch (state) {
    case "waiting":
      return [`${asked} waiting for a person in dohc.`];
    case "unknown":
      return [`${asked} the question ended, and dohc kept no answer.`];
    case "merged":
      return [
        `${asked} merged ${counted(files, "file", "files")}${leftOut > 0 ? `, left ${leftOut} out` : ""}.`,
      ];
    case "declined":
    case "changed":
    case "stopped":
    case "failed":
      return [`${asked} ${lineSafe(reason ?? "not merged.")}`];
  }
}

const notMerged = (paths: readonly string[], intro: string, total?: number): string[] =>
  paths.length === 0 ? [] : [intro, ...listOf(paths, total)];

// Each database's path, which any SQLite tool opens.
const copyRecords = ({
  records,
  recordsLeftOut,
}: Pick<CopyAnswer<"privateCopyCreate">, "records" | "recordsLeftOut">): string[] => [
  ...(records.length === 0
    ? []
    : [
        "Records in the copy, each a SQLite database:",
        ...listOf(
          records.map(
            ({ name, file, savedAtMs }) =>
              `${name}, as of ${new Date(savedAtMs).toISOString()}: ${file}`,
          ),
        ),
      ]),
  ...(recordsLeftOut.length === 0
    ? []
    : [
        "Records that didn't come:",
        ...listOf(recordsLeftOut.map(({ name, reason }) => `${name}: ${reason}`)),
      ]),
];

function renderCopyCreate(made: CopyAnswer<"privateCopyCreate">): string {
  return [
    `Copied ${counted(made.files, "file", "files")} from ${lineSafe(made.workspace)} to:`,
    `  ${lineSafe(made.folder)}`,
    ...copyRecords(made),
    ...(made.leftOutTotal > 0
      ? ["These stay out of the copy and its merges:", ...listOf(made.leftOut, made.leftOutTotal)]
      : []),
    "Work in that folder. Then run dohc copy merge there to ask for approval.",
  ].join("\n");
}

const COPY_STATES = {
  ready: "",
  incomplete: ". dohc stopped while making it. Finish it with --discard, then create it again",
  missing: ". Its folder is gone. Finish it to take it off this list",
} as const;

function renderCopyList({ copies }: CopyAnswer<"privateCopyList">): string {
  if (copies.length === 0) return "No private copies. Make one with dohc copy create <name>.";
  return copies
    .flatMap((copy) => [
      `${lineSafe(copy.name)}, from ${lineSafe(copy.workspace)}, made ${dateTime(copy.createdAtMs)}${COPY_STATES[copy.state]}`,
      `  ${lineSafe(copy.folder)}`,
      ...(copy.mergeStopped ? ["  A merge stopped partway. Merge again to finish it."] : []),
      ...lastMergeLine(copy).map((line) => `  ${line}`),
    ])
    .join("\n");
}

function renderCopyReview(review: CopyAnswer<"privateCopyReview">): string {
  return [
    ...(review.mergeStopped ? ["A merge stopped partway. Merge again to finish it."] : []),
    ...lastMergeLine(review),
    ...(review.changesTotal === 0
      ? [`${lineSafe(review.name)} changed nothing since its last update.`]
      : [
          `${lineSafe(review.name)} changed ${counted(review.changesTotal, "file", "files")} since its last update:`,
          ...copyChanges(review),
        ]),
    ...copyConflicts(review.conflicts),
    ...notMerged(review.notMerged, "A merge leaves these behind:"),
    `The copy:      ${lineSafe(review.folder)}`,
    `The workspace: ${lineSafe(review.workspaceFolder)}`,
  ].join("\n");
}

function dateTime(atMs: number): string {
  return new Date(atMs).toISOString();
}

function dateOnly(atMs: number): string {
  return dateTime(atMs).slice(0, 10);
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function decisionCount(count: number): string {
  return count === 0 ? "none" : String(count);
}

function renderShowMarkdown(result: ShowResult): string {
  return "stream" in result ? renderStream(result.stream) : renderThreadMarkdown(result);
}

type StreamResult = Extract<ShowResult, { stream: unknown }>["stream"];

// A group's stream, oldest first: each post with what its thread holds, and
// each conversation message. The person's read position is marked.
function renderStream(stream: StreamResult): string {
  const lines = [`# #${stream.group.slug}`];
  if (stream.nextBefore) lines.push(`older: --before ${formatStreamPosition(stream.nextBefore)}`);
  const read = stream.readPosition && formatStreamPosition(stream.readPosition);
  for (const item of stream.items) {
    const metadata = messageMetadata(item.message, item.post ? item.threadId : item.message.id);
    if (item.message.decisionState) metadata.push(`needs-decision(${item.message.decisionState})`);
    const { post } = item;
    if (post) {
      metadata.push(countLabel(post.replyCount, "reply", "replies"));
      if (post.repliers.length > 0) {
        metadata.push(
          `from ${post.repliers.map((replier) => renderAuthorDisplayName(replier.author)).join(", ")}`,
        );
      }
      if (post.lastReplyAtMs !== undefined)
        metadata.push(`last reply ${dateTime(post.lastReplyAtMs)}`);
      if (post.openDecisionCount > 0) metadata.push(`open decisions: ${post.openDecisionCount}`);
    }
    lines.push("", metadata.join(" · "), item.message.body);
    lines.push(...renderDecisionOptions(item.message));
    if (post?.latestAgentReply) {
      const reply = post.latestAgentReply;
      lines.push(
        `> **${renderAuthorDisplayName(reply.author)}** · ${dateTime(reply.createdAtMs)} · ${reply.id}: ${lineSafe(reply.bodyExcerpt)}`,
      );
    }
    if (read === formatStreamPosition(item.position)) lines.push("", "--- read up to here ---");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderGroups(result: GroupsResult): string {
  return result.groups
    .map((group) => {
      const name = group.kind === "agent" ? lineSafe(group.slug) : lineSafe(group.name);
      return `${name} · #${group.slug} · ${group.kind} · ${group.id}`;
    })
    .join("\n");
}

function renderThreads(result: ThreadsResult): string {
  const lines = [`#${result.group.slug} · ${result.group.id}`];
  for (const thread of result.threads) {
    lines.push(
      `${thread.unread ? "[unread] · " : ""}${thread.id} · ${lineSafe(thread.title)} · ${countLabel(thread.commentCount, "comment")} · open decisions: ${decisionCount(thread.openDecisionCount)}`,
    );
  }
  return lines.join("\n");
}

// One row per notice, then its text and where it opens: a path, the message
// or thread to show, or an automation. A row with nowhere to go says why.
function renderNotices(result: NoticesResult): string {
  return result.notices
    .map((notice) => {
      const sender = notice.sender?.label ? ` · ${lineSafe(notice.sender.label)}` : "";
      const lines = [
        `${notice.read ? "[read]" : "[unread]"} · ${dateOnly(notice.createdAtMs)}${sender} · ${lineSafe(notice.title)}`,
      ];
      if (notice.body) lines.push(`  ${lineSafe(notice.body)}`);
      if (notice.opens) lines.push(`  opens: ${noticeOpensLabel(notice.opens)}`);
      else if (notice.note) lines.push(`  ${lineSafe(notice.note)}`);
      return lines.join("\n");
    })
    .join("\n");
}

function noticeOpensLabel(opens: NonNullable<NoticesResult["notices"][number]["opens"]>): string {
  switch (opens.to) {
    case "file":
    case "folder":
      return lineSafe(opens.path);
    case "chat":
      return opens.message ?? opens.thread;
    case "automation":
    case "automation-controls":
      return `automation ${lineSafe(opens.automation)}`;
  }
}

function renderInbox(result: InboxResult): string {
  const lines: string[] = [];
  for (const thread of result.threads) {
    lines.push(
      `[unread] · ${thread.id} · #${thread.group.slug} · ${lineSafe(thread.title)} · ${countLabel(thread.commentCount, "comment")} · open decisions: ${decisionCount(thread.openDecisionCount)}`,
    );
  }
  for (const mention of result.mentions) {
    lines.push(
      `@mention · #${mention.group.slug} · ${mention.threadId} · ${mention.messageId} · ${lineSafe(renderAuthorDisplayName(mention.author))} · ${dateOnly(mention.createdAtMs)}  ${lineSafe(mention.text)}`,
    );
  }
  return lines.join("\n");
}

function renderPost(result: PostResult): string {
  const posted = `posted ${result.threadId} ${result.messageId} in #${result.group.slug}`;
  return result.warning ? `${posted}\nwarning: ${result.warning}` : posted;
}

function renderReply(result: ReplyResult): string {
  const details = [`replied ${result.threadId} ${result.messageId}`];
  if (result.parentMessageId) details.push(`to ${result.parentMessageId}`);
  if (result.resolvedMessageId) details.push(`resolved ${result.resolvedMessageId}`);
  const replied = details.join(" · ");
  return result.warning ? `${replied}\nwarning: ${result.warning}` : replied;
}

function renderReact(result: ReactResult): string {
  return `${result.state} ${result.emoji} on ${result.messageId} in ${result.threadId}`;
}

function renderGrepLine(
  match: Pick<CliGrepMatch, "group" | "threadId">,
  message:
    | CliGrepContextMessage
    | Pick<CliGrepMatch, "messageId" | "author" | "createdAtMs" | "text">,
  context: boolean,
): string {
  const contextMarker = context ? "- " : "";
  return `#${match.group.slug} ${match.threadId} ${message.messageId} ${lineSafe(renderAuthorDisplayName(message.author))} ${dateOnly(message.createdAtMs)}  ${contextMarker}${lineSafe(message.text)}`;
}

function renderGrep(
  result: CliResultByVerb["grep"],
  options: { filesWithMatches: boolean; context: number },
): string {
  if ("threadIds" in result) return result.threadIds.join("\n");
  if (options.filesWithMatches) {
    return [...new Set(result.matches.map((match) => match.threadId))].join("\n");
  }
  const groups = result.matches.map((match) => {
    if (options.context === 0) return renderGrepLine(match, match, false);
    return [
      ...match.contextBefore.map((message) => renderGrepLine(match, message, true)),
      renderGrepLine(match, match, false),
      ...match.contextAfter.map((message) => renderGrepLine(match, message, true)),
    ].join("\n");
  });
  return groups.join(options.context > 0 ? "\n--\n" : "\n");
}

function renderExport(result: ExportResult): string {
  return result.files.map((file) => `${file.threadId}  ${file.path}`).join("\n");
}

function renderMoments(result: CliResultByVerb["moments"]): string {
  // A refusal exits with its reason before anything renders.
  if (!("changes" in result)) return "";
  const lines = result.changes.map((change) => {
    const agents = (change.authors ?? [])
      .map((author) => (author.kind === "agent" ? ` · agent ${author.agentId}` : ""))
      .join("");
    return `${change.id} · ${dateTime(change.recordedAtMs)} · ${change.operation} · ${change.path}${agents}${change.operationId ? ` · operation ${change.operationId}` : ""}`;
  });
  const last = result.changes.at(-1);
  if (result.hasMore && last)
    lines.push(`There are older changes. Add --before ${last.id} to list them.`);
  return lines.join("\n");
}

function renderMoment(result: CliResultByVerb["moment"], side: "before" | "after"): string {
  if (!result.ok) throw new DohcCliError(result.reason);
  const { change } = result;
  const snapshot = side === "before" ? change.before : change.after;
  if (side === "before" && snapshot === null) {
    throw new DohcCliError(`${change.id} created ${change.path}; it has no text before it`);
  }
  if (side === "after" && change.operation === "delete") {
    throw new DohcCliError(`${change.id} deleted ${change.path}; use --before for its last text`);
  }
  if (!snapshot || snapshot.contentKind === "binary") {
    throw new DohcCliError(
      `${change.path} is binary at ${change.id}; history show prints text only`,
    );
  }
  return snapshot.text;
}

type AutomationRunsResult = Extract<CliResultByVerb["automationRuns"], { ok: true }>;
type AutomationRunResult = Extract<CliResultByVerb["automationRun"], { ok: true }>;
type AutomationRunLine = AutomationRunsResult["runs"][number];
type AutomationRunChange = Extract<AutomationRunResult["run"], { server: true }>["changes"][number];

const TRIGGER_KINDS = {
  added: "record added",
  changed: "record changed",
  removed: "record removed",
  message: "Group message",
  button: "button pressed",
  schedule: "schedule",
} as const;

function triggerText(trigger: AutomationRunLine["trigger"]): string {
  return [
    trigger.kind === null ? "unknown change" : TRIGGER_KINDS[trigger.kind],
    ...(trigger.recordId === null ? [] : [`record ${trigger.recordId}`]),
    ...(trigger.by === null ? [] : [`by ${trigger.by}`]),
    ...(trigger.sharedAuthor === null
      ? []
      : trigger.sharedAuthor.kind === "link"
        ? [`through Edit link ${trigger.sharedAuthor.grantId}`]
        : [`by shared user ${trigger.sharedAuthor.userId}`]),
    ...(trigger.depth > 0 ? [`depth ${trigger.depth}`] : []),
  ].join(" · ");
}

function runStateText(run: Omit<AutomationRunLine, "changes">): string {
  return [
    run.chainStopped ? "chain stopped" : run.neverStarted ? "never started" : run.state,
    ...(run.undone ? ["undone"] : []),
    ...(run.definitionChanged ? ["automation changed since"] : []),
  ].join(", ");
}

function renderAutomationRuns(result: AutomationRunsResult): string {
  const lines = result.runs.map((run) =>
    [
      run.run,
      dateTime(run.createdAtMs),
      runStateText(run),
      triggerText(run.trigger),
      countLabel(run.changes, "change"),
      ...(run.error === null ? [] : [lineSafe(run.error)]),
    ].join(" · "),
  );
  return [
    ...lines,
    ...(result.next === null ? [] : [`Older runs: --page ${lineSafe(result.next)}`]),
  ].join("\n");
}

function json(value: unknown): string {
  return lineSafe(JSON.stringify(value) ?? "null");
}

function changeText(change: AutomationRunChange): string {
  switch (change.kind) {
    case "field":
      return [
        `set ${change.field} on ${change.path}: ${json(change.before)} -> ${json(change.after)}`,
        ...(change.applied === "settled"
          ? ["applied again"]
          : change.applied === "pending" || (!change.applied && change.state === "pending")
            ? ["waiting for the shared host"]
            : (change.applied ?? change.state) === "not-accepted"
              ? ["the shared file did not accept it"]
              : []),
      ].join(" · ");
    case "created":
      return `added ${change.path}`;
    case "kept":
      return `kept ${change.field} on ${change.path} as someone changed it: ${json(change.current)}, not ${json(change.planned)}`;
    case "skipped":
      return `skipped ${change.path}: ${lineSafe(change.reason)}`;
    case "dataset-edit":
      return `set ${change.fields.map((field) => `${field.field} ${json(field.before)} -> ${json(field.after)}`).join(", ")} on record ${change.recordId} in table ${change.tableId}`;
    case "dataset-created":
      return `added record ${change.recordId} in table ${change.tableId}`;
    case "dataset-action":
      return `ran ${lineSafe(change.name)} in table ${change.tableId}`;
    case "dataset-kept":
      return `kept ${change.field} on record ${change.recordId} as someone changed it: ${json(change.current)}, not ${json(change.planned)}`;
    case "dataset-skipped":
      return `skipped record ${change.recordId}: ${lineSafe(change.reason)}`;
    case "wake-skipped":
      return "Skipped your agent because dohc couldn’t verify that you or your schedule started this run.";
    case "message":
      return `posted to ${lineSafe(change.name)} · ${change.messageId}`;
    case "notice":
      return `sent a notice to ${lineSafe(change.name)} · ${change.noticeId}`;
    case "http-sent":
      return `${change.fetched ? "fetched data from" : change.method === "GET" ? "sent a GET request to" : "sent webhook to"} ${lineSafe(change.target)} (HTTP ${change.status}) · ${change.deliveryId}`;
  }
}

function renderAutomationRun({ run }: AutomationRunResult): string {
  const head = [
    `${run.run} · ${dateTime(run.createdAtMs)} · ${runStateText(run)}`,
    `trigger: ${triggerText(run.trigger)}`,
    ...(run.error === null ? [] : [`error: ${lineSafe(run.error)}`]),
  ];
  if ("server" in run) {
    const pair = (change: AutomationRunChange) =>
      change.kind === "field" ? JSON.stringify([change.recordId, change.field]) : null;
    const last = new Map(run.changes.map((change, index) => [pair(change), index]));
    return [
      ...head,
      ...run.changes.map((change, index) =>
        change.kind === "field" &&
        (change.applied ?? change.state) === "not-accepted" &&
        last.get(pair(change)) === index
          ? `${changeText(change)} · record ${change.recordId}`
          : changeText(change),
      ),
    ].join("\n");
  }
  return [
    ...head,
    ...(run.failedStep === null ? [] : [`step ${run.failedStep} failed`]),
    ...(run.startsOver
      ? ["Try again starts over from step 1 and needs --start-over."]
      : run.failedStep === null
        ? []
        : [`Try again resumes at step ${run.failedStep}.`]),
    ...run.steps.flatMap((step) => [
      `step ${step.step}:`,
      ...step.changes.map((change) => `  ${changeText(change)}`),
    ]),
  ].join("\n");
}

function renderAutomationPress(
  result: Extract<CliResultByVerb["automationPress"], { ok: true }>,
): string {
  if ("relayed" in result) return "sent to the owner's computer, which runs it";
  const ran =
    result.outcome === null ? `started run ${result.run}` : `run ${result.run} ${result.outcome}`;
  return [
    result.error === null ? ran : `${ran}: ${lineSafe(result.error)}`,
    ...(result.waiting === null ? [] : [result.waiting]),
  ].join("\n");
}

// An agent reports its own name. Print it quoted, as reported, with each
// character that could move, recolor, or reorder the terminal as its code point.
function reportedText(name: string): string {
  return `"${name.replace(/[\\"\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, (char) =>
    char === "\\" || char === '"' ? `\\${char}` : `\\u{${char.codePointAt(0)!.toString(16)}}`,
  )}"`;
}

function renderLinkAgents(page: CliResultByVerb["shareAgents"]): string {
  if (page.agents.length === 0 && page.nextCursor === null)
    return "No agent is connected through this link.";
  return [
    ...page.agents.map((agent) =>
      [
        agent.connectionId,
        agent.reportedName === null
          ? "no reported name"
          : `reported name ${reportedText(agent.reportedName)}`,
        `signed in ${dateTime(agent.connectedAtMs)}`,
        agent.lastActionAtMs === null
          ? "no action yet"
          : `last action ${dateTime(agent.lastActionAtMs)}`,
      ].join(" · "),
    ),
    ...(page.nextCursor === null ? [] : [`More agents; use --cursor ${page.nextCursor}`]),
  ].join("\n");
}

const LIVE_REASON_WORDS = {
  "document-unavailable": "file moved or removed",
  "workspace-changed": "workspace changed",
  "session-host-refused": "stopped by the server",
  "session-host-diverged": "server copy doesn't match",
  "live-document-without-lineage": "not started",
  "live-seed-fidelity-refused": "Markdown needs changes",
  "live-document-too-large": "too large",
  "live-edit-unadmitted": "server copy is missing an edit",
  "conflict-parent-withheld": "can't resume",
  "live-history-over-budget": "history too long",
  "live-start-failing": "can't start",
  "note-format-old": "old note format",
} as const;
const LIVE_STATUS_WORDS = {
  ready: "live",
  preparing: "starting",
  paused: "paused",
  unavailable: "unavailable",
  retired: "stopped",
} as const;

function renderLiveDocuments(
  page: Extract<CliResultByVerb["liveDocuments"], { ok: true }>,
): string {
  if (page.documents.length === 0 && page.nextCursor === null)
    return "No document has live editing.";
  return [
    ...page.documents.map((row) =>
      [
        lineSafe(row.path),
        row.movedTo
          ? `moved to ${lineSafe(row.movedTo)}`
          : row.reason === "session-host-refused" && row.record?.reason === "start-failed"
            ? "can't start"
            : row.reason
              ? LIVE_REASON_WORDS[row.reason]
              : row.status === "retired" && row.stopped === false
                ? "not live"
                : LIVE_STATUS_WORDS[row.status],
        ...(row.failure ? [`server's reason ${row.failure.word} since ${row.failure.since}`] : []),
        ...(row.historyHeld ? [`History behind since ${row.historyHeld.since}`] : []),
        ...(row.canResume && !row.saveOnly ? ["can resume"] : []),
        ...(row.stopping ? ["stopping on this computer"] : []),
        ...(row.quarantine ? [`kept edits ${row.quarantine}`] : []),
      ].join(" · "),
    ),
    ...(page.nextCursor === null
      ? []
      : [`More documents; use --cursor ${lineSafe(page.nextCursor)}`]),
  ].join("\n");
}

export function renderCliResult<Verb extends keyof CliResultByVerb>(
  verb: Verb,
  result: CliResultByVerb[Verb],
  options: {
    grepFilesWithMatches?: boolean;
    grepContext?: number;
    momentSide?: "before" | "after";
  } = {},
): string {
  switch (verb) {
    case "accountDeletePreview":
      return renderAccountDeletionPreview(result as CliResultByVerb["accountDeletePreview"]);
    case "accountDelete": {
      const deleted = result as CliResultByVerb["accountDelete"];
      if (!deleted.ok) throw new DohcCliError(deleted.reason);
      const outcome = deleted.finished
        ? `Deleted ${deleted.email} on ${deleted.server}.`
        : `${deleted.email} on ${deleted.server} is blocked. The server will finish removing its data.`;
      if (deleted.disconnectError === null) {
        return `${outcome} The dohc app disconnected from this server. Workspaces on this computer stay.`;
      }
      return [
        `${outcome} Workspaces on this computer stay.`,
        `The dohc app could not disconnect from this server: ${lineSafe(deleted.disconnectError)}`,
        `Quit and reopen the dohc app. If Settings > Sync and sharing still shows ${deleted.email}, choose Disconnect.`,
      ].join("\n");
    }
    case "shareCopy":
    case "accessRefresh":
    case "accessObject":
    case "accessSharing":
      return JSON.stringify(result, null, 2);
    case "shareAgents":
      return renderLinkAgents(result as CliResultByVerb["shareAgents"]);
    case "shareDisconnect":
      return `Disconnected ${(result as CliResultByVerb["shareDisconnect"]).connectionId}`;
    case "shareCanvas":
      return renderSharedCanvas(result as CliResultByVerb["shareCanvas"]);
    case "shareLevel":
    case "shareEnd": {
      const grant = result as CliResultByVerb["shareLevel"];
      return grant.status === "revoked"
        ? `Ended grant ${grant.grantId}. To give access back, share again.`
        : `Grant ${grant.grantId} is now ${grant.access}.`;
    }
    case "automationList":
    case "automationSwitch":
    case "automationHost":
    case "webhookList":
    case "secretList":
      return JSON.stringify(result, null, 2);
    case "automationUseServer": {
      const moved = result as Extract<CliResultByVerb["automationUseServer"], { ok: true }>;
      if (moved.outcome === "handover-pending")
        return `The server runs automations once ${lineSafe(moved.handoverFrom ?? "the other computer")} hands them over. If it stays offline, use Take over in Settings › Advanced.`;
      return moved.outcome === "moved"
        ? "The server runs this workspace's automations now."
        : "The server already runs this workspace's automations.";
    }
    case "endedCopyPreview":
      return renderEndedCopyPreview(
        result as Extract<CliResultByVerb["endedCopyPreview"], { ok: true }>,
      );
    case "endedCopyTrash":
    case "endedCopyKeep": {
      const done = result as Extract<CliResultByVerb["endedCopyTrash"], { ok: true }>;
      return [
        verb === "endedCopyTrash"
          ? `Moved ${lineSafe(done.name)} to the trash. To undo it, restore ${lineSafe(done.folder)} from the trash and open it with Open folder.`
          : `The files in ${lineSafe(done.folder)} are yours now. To use them in dohc, choose that folder in Open folder.`,
        ...(done.warning ? [lineSafe(done.warning)] : []),
      ].join("\n");
    }
    case "privateCopyCreate":
      return renderCopyCreate(result as CopyAnswer<"privateCopyCreate">);
    case "privateCopyList":
      return renderCopyList(result as CopyAnswer<"privateCopyList">);
    case "privateCopyUpdate": {
      const done = result as CopyAnswer<"privateCopyUpdate">;
      return [
        done.updated === 0
          ? `${lineSafe(done.name)} already has the workspace's ${done.conflicts.length + done.notUpdated.length > 0 ? "other " : ""}changes.`
          : `Brought ${counted(done.updated, "changed file", "changed files")} into ${lineSafe(done.name)}.`,
        ...copyConflicts(done.conflicts),
        ...(done.notUpdated.length > 0
          ? [
              "These changed into files a copy can't hold, so it keeps the ones it has:",
              ...listOf(done.notUpdated),
            ]
          : []),
        ...copyRecords(done),
      ].join("\n");
    }
    case "privateCopyReview":
      return renderCopyReview(result as CopyAnswer<"privateCopyReview">);
    case "privateCopyResolve": {
      const done = result as CopyAnswer<"privateCopyResolve">;
      return [
        `Settled ${lineSafe(done.path)}.`,
        ...(done.conflicts.length > 0 ? copyConflicts(done.conflicts) : ["No conflicts left."]),
      ].join("\n");
    }
    case "privateCopyMerge": {
      const done = result as CopyAnswer<"privateCopyMerge">;
      if (done.outcome === "asked")
        return [
          lineSafe(done.message),
          ...copyChanges({ changes: done.asked, changesTotal: done.askedTotal }),
          ...notMerged(done.notMerged, "A merge leaves these behind:"),
        ].join("\n");
      if (done.outcome === "nothing")
        return [
          `${lineSafe(done.workspace)} already has every${done.notMerged.length > 0 ? " other" : ""} change in ${lineSafe(done.name)}.`,
          ...notMerged(done.notMerged, "A merge leaves these behind:"),
        ].join("\n");
      return [
        `Merged ${counted(done.changesTotal, "file", "files")} into ${lineSafe(done.workspace)}:`,
        ...copyChanges(done),
        ...notMerged(
          done.notApproved,
          "The person left these out, so they stay in the copy:",
          done.notApprovedTotal,
        ),
        ...notMerged(done.notMerged, "The merge left these behind:"),
      ].join("\n");
    }
    case "privateCopyFinish": {
      const done = result as CopyAnswer<"privateCopyFinish">;
      return done.trashed
        ? `Finished ${lineSafe(done.name)}. Its folder is in the trash: ${lineSafe(done.folder)}`
        : `Took ${lineSafe(done.name)} off the list. dohc left ${lineSafe(done.folder)} alone.`;
    }
    case "updateCheck":
    case "updateDownload":
    case "updateRestart": {
      const { state } = result as Extract<CliResultByVerb["updateCheck"], { ok: true }>;
      const channel = state.channel ? ` on the ${state.channel} channel` : "";
      return [
        ...(state.currentVersion
          ? [`This is dohc ${lineSafe(state.currentVersion)}${channel}.`]
          : []),
        verb === "updateRestart"
          ? `dohc is restarting into ${lineSafe(state.version ?? "the update")}.`
          : lineSafe(state.message),
        ...(state.installCommand ? [lineSafe(state.installCommand)] : []),
      ].join("\n");
    }
    case "webhookCreate": {
      const created = result as Extract<CliResultByVerb["webhookCreate"], { ok: true }>;
      const keep = created.webhook.form
        ? `It is a website form address: anyone who loads your page can post to it, and dohc keeps only ${created.webhook.form.fields.map(lineSafe).join(", ")}. dohc shows it once:`
        : "Keep this address secret; dohc shows it once:";
      return `Created ${lineSafe(created.webhook.name)} (${created.webhook.webhookId}) for ${lineSafe(created.webhook.collectionPath)}. ${keep}
${created.endpointUrl}`;
    }
    case "webhookUpdate": {
      const { webhook } = result as Extract<CliResultByVerb["webhookUpdate"], { ok: true }>;
      return `${lineSafe(webhook.name)} (${webhook.webhookId}) is ${webhook.paused ? "paused" : "taking posts"}.`;
    }
    case "webhookRotate": {
      const rotated = result as Extract<CliResultByVerb["webhookRotate"], { ok: true }>;
      const keep = rotated.webhook.form
        ? "Put the new one in your page"
        : "Keep the new one secret";
      return `The old address of ${lineSafe(rotated.webhook.name)} no longer works. ${keep}; dohc shows it once:
${rotated.endpointUrl}`;
    }
    case "webhookDelete":
      return `Deleted ${(result as Extract<CliResultByVerb["webhookDelete"], { ok: true }>).webhookId}.`;
    case "documentRead": {
      const document = result as CliResultByVerb["documentRead"];
      if (!document.ok) throw new DohcCliError(document.reason);
      return document.markdown;
    }
    case "documentHeld": {
      const held = result as CliResultByVerb["documentHeld"];
      if (!held.ok) throw new DohcCliError(held.reason);
      return JSON.stringify(held.change, null, 2);
    }
    case "collectionSetFields":
      return `Updated ${lineSafe((result as Extract<CliResultByVerb["collectionSetFields"], { ok: true }>).recordPath)}`;
    case "heldNoteChange":
      return JSON.stringify(result, null, 2);
    case "documentEdit":
    case "documentCreate": {
      const document = result as CliResultByVerb["documentEdit" | "documentCreate"];
      if (!document.ok) throw new DohcCliError(document.reason);
      const action =
        "changed" in document ? (document.changed ? "Updated" : "Unchanged") : "Created";
      return `${action} ${document.path}${"warning" in document && document.warning ? `\n${document.warning}` : ""}`;
    }
    case "fileChatStart": {
      const comment = result as CliResultByVerb["fileChatStart"];
      if (!comment.ok) throw new DohcCliError(comment.reason);
      const commented = `Commented on ${lineSafe(comment.path)} in ${lineSafe(comment.threadId)}`;
      return comment.warning ? `${commented}\nwarning: ${lineSafe(comment.warning)}` : commented;
    }
    case "liveKeptEdits": {
      const { keptEdits, pendingShare, pendingShareWhileOpen } = result as Extract<
        CliResultByVerb["liveKeptEdits"],
        { ok: true }
      >;
      const pending = [
        ...pendingShare.map(
          (path) => `${lineSafe(path)} · pending share: the file holds older text`,
        ),
        ...pendingShareWhileOpen.map(
          (path) => `${lineSafe(path)} · pending share: sent once its editor is left`,
        ),
      ];
      if (keptEdits.length === 0 && pending.length === 0) return "No document has kept edits.";
      return [
        ...keptEdits.map((row) =>
          [
            lineSafe(row.path),
            row.storedOn,
            row.recovery,
            ...(row.saveOnly ? ["saveOnly"] : []),
            ...(row.earlier ? ["earlier"] : []),
            lineSafe(row.incident),
          ].join(" · "),
        ),
        ...pending,
      ].join("\n");
    }
    case "saveRecoveryCopy": {
      const saved = result as Extract<CliResultByVerb["saveRecoveryCopy"], { ok: true }>;
      return [
        ...(saved.copyPath === null ? [] : [`Saved ${lineSafe(saved.copyPath)}`]),
        ...(saved.notInNote === 0
          ? []
          : [
              saved.notInNote === 1
                ? "1 kept edit isn't in the note. It's listed at the end of the copy."
                : `${saved.notInNote} kept edits aren't in the note. They're listed at the end of the copy.`,
            ]),
        `Saved ${lineSafe(saved.packagePath)} on this computer`,
        ...(saved.copyPath === null ? ["dohc could not make a readable copy."] : []),
      ].join("\n");
    }
    case "keepOutsideChange": {
      const kept = result as Extract<CliResultByVerb["keepOutsideChange"], { ok: true }>;
      return kept.kept
        ? `Kept the outside change to ${lineSafe(kept.path)} as a copy`
        : `${lineSafe(kept.path)} holds no outside change`;
    }
    case "retryKeptEdits":
      return `Trying again for ${lineSafe((result as Extract<CliResultByVerb["retryKeptEdits"], { ok: true }>).path)}`;
    case "liveDocuments":
      return renderLiveDocuments(result as Extract<CliResultByVerb["liveDocuments"], { ok: true }>);
    case "liveResume": {
      const resumed = result as Extract<CliResultByVerb["liveResume"], { ok: true }>;
      return resumed.already
        ? `${lineSafe(resumed.path)} was already live.`
        : resumed.ended
          ? `${lineSafe(resumed.path)} was moved, deleted or replaced, so live editing stays off. Its pause has ended.`
          : `Resuming live editing for ${lineSafe(resumed.path)}`;
    }
    case "liveStop": {
      const stopped = result as Extract<CliResultByVerb["liveStop"], { ok: true }>;
      const path = lineSafe(stopped.path);
      if (stopped.already)
        return `Live editing for ${path} was already stopped.${stopped.keptEdits === "kept" ? " dohc still keeps edits the server refused. Run kept-edits to check them." : ""}`;
      return stopped.keptEdits === "recovered"
        ? `Stopped live editing for ${path}. dohc wrote your kept edits into the file.`
        : stopped.keptEdits === "kept"
          ? `Stopped live editing for ${path}. dohc still keeps edits the server refused. Run kept-edits to check them.`
          : `Stopped live editing for ${path}`;
    }
    case "stopAgain": {
      const stopped = result as Extract<CliResultByVerb["stopAgain"], { ok: true }>;
      return stopped.keptEdits === "recovered"
        ? `Stopped live editing for ${lineSafe(stopped.path)}. dohc wrote your kept edits into the file.`
        : stopped.keptEdits === "kept"
          ? `dohc still keeps the edits for ${lineSafe(stopped.path)}. Run kept-edits to check them.`
          : `Stopped live editing for ${lineSafe(stopped.path)}`;
    }
    case "canvasPlace":
    case "browser":
      return JSON.stringify(result, null, 2);
    case "link":
      return (result as CliResultByVerb["link"]).link;
    case "groups":
      return renderGroups(result as CliResultByVerb["groups"]);
    case "groupCreate":
      return renderGroups({ groups: [(result as CliResultByVerb["groupCreate"]).group] });
    case "threads":
      return renderThreads(result as CliResultByVerb["threads"]);
    case "watch": {
      const batch = result as CliResultByVerb["watch"];
      return [
        ...batch.messages.map(
          (message) =>
            `${message.threadId}/${message.messageId} ${lineSafe(message.author.displayName)}: ${lineSafe(message.text)}`,
        ),
        `cursor: ${batch.cursor}`,
      ].join("\n");
    }
    case "inbox":
      return renderInbox(result as CliResultByVerb["inbox"]);
    case "notices":
      return renderNotices(result as NoticesResult);
    case "show":
      return renderShowMarkdown(result as CliResultByVerb["show"]);
    case "post":
      return renderPost(result as CliResultByVerb["post"]);
    case "reply":
      return renderReply(result as CliResultByVerb["reply"]);
    case "react":
      return renderReact(result as CliResultByVerb["react"]);
    case "chatDelete": {
      const deleted = result as CliResultByVerb["chatDelete"];
      return `deleted ${deleted.messageId} in ${deleted.threadId}`;
    }
    case "grep":
      return renderGrep(result as CliResultByVerb["grep"], {
        filesWithMatches: options.grepFilesWithMatches ?? false,
        context: options.grepContext ?? 0,
      });
    case "export":
      return renderExport(result as CliResultByVerb["export"]);
    case "historyOperation": {
      const operation = result as CliResultByVerb["historyOperation"];
      if (!operation.ok) return operation.reason;
      const links = operation.links;
      return [
        ...(links
          ? links.state === "updating"
            ? ["Updating links…"]
            : [
                `Link updates committed in History: ${links.documents} documents. Disk writes follow.`,
                ...(links.uncheckedCount
                  ? [
                      `${links.uncheckedCount} linking documents not checked.`,
                      ...links.unchecked.map((path) => `Not checked: ${lineSafe(path)}`),
                    ]
                  : []),
              ]
          : []),
        ...operation.members.map(
          (member) =>
            `${member.momentId} · ${member.operation} · ${member.beforePath ? `${member.beforePath} → ` : ""}${member.path}`,
        ),
        ...(operation.withoutHistory ?? []).map((path) => `${path} · without History`),
        ...(operation.nextCursor ? [`More paths; use --cursor ${operation.nextCursor}`] : []),
      ].join("\n");
    }
    case "historyUndo": {
      const undo = result as CliResultByVerb["historyUndo"];
      if (!undo.ok) return undo.reason;
      return [
        `History: ${undo.tracked.state}`,
        ...undo.restored.map((path) => `Restored ${path}`),
        ...undo.remaining.map(
          (item) =>
            `${item.reason}${item.retry && !item.reason.includes("Undo again to retry") ? " Undo again to retry." : ""}`,
        ),
      ].join("\n");
    }
    case "versionList": {
      const list = result as CliResultByVerb["versionList"];
      if (!list.ok) return list.reason;
      // A parent that isn't in the list shows by its id.
      const names = new Map(list.versions.map((version) => [version.id, version.name]));
      return list.versions
        .map((version) => {
          const parent = version.madeFromVersionId;
          const madeFrom =
            parent === undefined ? "" : ` · made from ${lineSafe(names.get(parent) ?? parent)}`;
          const archived = version.archivedAtMs !== undefined ? " · archived" : "";
          return `${version.id === list.activeVersionId ? "* " : "  "}${lineSafe(version.name)} · ${version.id}${madeFrom}${archived}`;
        })
        .join("\n");
    }
    case "versionCompare": {
      const compare = result as CliResultByVerb["versionCompare"];
      if (!compare.ok) return compare.reason;
      return [
        ...compare.files.map(
          (file) => `${file.status} · ${lineSafe(file.path)}${file.binary ? " · binary" : ""}`,
        ),
        ...(compare.nextAfterPath ? [`More files; use --after ${compare.nextAfterPath}`] : []),
      ].join("\n");
    }
    case "versionConflicts":
    case "versionResolve": {
      const page = result as CliResultByVerb["versionResolve"];
      if (!page.ok) return page.reason;
      return [...conflictLines(page), ...keptPageLines(page.keptPages)].join("\n");
    }
    case "versionSwitch": {
      const switched = result as CliResultByVerb["versionSwitch"];
      return switched.ok
        ? [
            `Switched to ${lineSafe(switched.version.name)} · ${counted(switched.changedFileCount, "file", "files")} changed`,
            ...keptPageLines(switched.keptPages),
          ].join("\n")
        : switched.reason;
    }
    case "versionMerge":
    case "versionUpdate": {
      const outcome = result as CliResultByVerb["versionMerge"] | CliResultByVerb["versionUpdate"];
      if (!outcome.ok) return outcome.reason;
      const head =
        verb === "versionUpdate"
          ? `Updated ${lineSafe(outcome.version.name)} from Main`
          : `Merged ${lineSafe(outcome.version.name)} into Main`;
      const skipped =
        "skippedProtectedFileCount" in outcome && outcome.skippedProtectedFileCount > 0
          ? [
              `${counted(outcome.skippedProtectedFileCount, "protected file", "protected files")} changed on both sides kept the version's copy`,
            ]
          : [];
      return [
        `${head} · ${counted(outcome.mergedFileCount, "file", "files")} merged · ${counted(outcome.conflictCount, "conflict", "conflicts")}`,
        ...skipped,
        ...conflictLines(outcome),
        ...keptPageLines(outcome.keptPages),
      ].join("\n");
    }
    case "versionArchive": {
      const archive = result as CliResultByVerb["versionArchive"];
      if (!archive.ok) return archive.reason;
      return `${archive.archived ? "Archived" : "Restored"} ${lineSafe(archive.version.name)} · ${archive.version.id}`;
    }
    case "moments":
      return renderMoments(result as CliResultByVerb["moments"]);
    case "moment":
      return renderMoment(result as CliResultByVerb["moment"], options.momentSide ?? "after");
    case "automationRuns":
      return renderAutomationRuns(result as AutomationRunsResult);
    case "automationRun":
      return renderAutomationRun(result as AutomationRunResult);
    case "automationRetry":
    case "chatRetry":
      return "queued";
    case "automationApply": {
      const applied = result as Extract<CliResultByVerb["automationApply"], { ok: true }>;
      return `Applied ${lineSafe(applied.field)} to ${applied.recordPath}.${applied.shared === "pending" ? " The shared host has not accepted it yet." : ""}`;
    }
    case "automationPress":
      return renderAutomationPress(
        result as Extract<CliResultByVerb["automationPress"], { ok: true }>,
      );
    case "workspaceSearch":
      return renderWorkspaceSearch(result as CliResultByVerb["workspaceSearch"]);
    case "workspaceStatus":
      return renderWorkspaceStatus(result as CliResultByVerb["workspaceStatus"]);
    case "planUndoAgentRun":
      return renderPlanUndoAgentRun(result as CliResultByVerb["planUndoAgentRun"]);
    case "undoAgentRun":
      return renderUndoAgentRun(result as Extract<CliResultByVerb["undoAgentRun"], { ok: true }>);
    case "inboxList": {
      const list = result as CliResultByVerb["inboxList"];
      if (list.items.length === 0 && list.hasMore)
        return "No matches in the Incoming files checked. Try again when indexing finishes.";
      if (!list.exists || list.items.length === 0) return "Incoming is empty.";
      const lines = list.items.map((item) => {
        const parts = [
          `[${item.status ?? "New"}]`,
          lineSafe(item.title || item.path),
          item.path,
          ...(item.source ? [item.source] : []),
          ...(item.received ? [item.received] : []),
        ];
        return parts.join(" · ");
      });
      if (list.hasMore)
        lines.push("More Incoming files exist. Raise --limit or try again when indexing finishes.");
      return lines.join("\n");
    }
    case "inboxAdd": {
      const added = result as CliResultByVerb["inboxAdd"];
      return added.ok ? `Added ${lineSafe(added.title)} · ${added.path}` : added.reason;
    }
    case "inboxArchive": {
      const archived = result as CliResultByVerb["inboxArchive"];
      return archived.ok ? `Archived ${archived.path}` : archived.reason;
    }
    case "inboxMove": {
      const moved = result as CliResultByVerb["inboxMove"];
      if (!moved.ok) return moved.reason;
      const lines = [
        `Moved ${moved.fromPath} → ${moved.toPath}${moved.operationId ? ` · operation ${moved.operationId}` : ""}`,
      ];
      for (const attachment of moved.attachments) {
        lines.push(
          `Moved ${attachment.fromPath} → ${attachment.toPath}${attachment.operationId ? ` · operation ${attachment.operationId}` : ""}`,
        );
      }
      return lines.join("\n");
    }
    case "linksConnections": {
      const graph = result as CliResultByVerb["linksConnections"];
      if (graph.scope === "share-omitted")
        return "Connections are kept only in the original workspace. Open it to continue.";
      const names = new Map(graph.nodes.map((node) => [node.id, lineSafe(node.title)]));
      const lines = graph.edges.map(
        (edge) =>
          `${names.get(edge.source) ?? lineSafe(edge.source)} → ${names.get(edge.target) ?? lineSafe(edge.target)} · ${edge.kind}${edge.approval ? ` · ${edge.approval}` : ""}`,
      );
      if (!graph.complete) lines.push("More connections exist than fit in one answer.");
      return lines.join("\n") || "No connections in this workspace.";
    }
    default:
      return JSON.stringify(result, null, 2);
  }
}

function renderPlanUndoAgentRun(result: CliResultByVerb["planUndoAgentRun"]): string {
  if (result.policyUnreadable?.length) {
    return `Could not read workspace rules (${result.policyUnreadable.map(lineSafe).join(", ")}).`;
  }
  const lines: string[] = [];
  if (result.restorable.length === 0 && result.skipped.length === 0) {
    lines.push("No file changes found for this agent run on the active version.");
  } else {
    lines.push(
      `${counted(result.restorable.length, "file", "files")} can be undone · ${counted(result.skipped.length, "file", "files")} skipped`,
    );
    const deleteLabel = isReversibleRestoreBatchCorrelationId(result.agentRunId)
      ? "remove restored file"
      : "remove created file";
    for (const item of result.restorable) {
      lines.push(
        `  undo (${item.action === "delete" ? deleteLabel : "restore"}): ${lineSafe(item.path)}`,
      );
    }
    for (const item of result.skipped) {
      lines.push(`  skip: ${lineSafe(item.path)} (${lineSafe(item.detail)})`);
    }
    if (result.restorable.length > 0) {
      lines.push(`Plan token: ${lineSafe(result.planToken)}`);
    }
  }
  if (result.truncated) {
    lines.push(
      `Note: checked the latest ${AGENT_RUN_SCAN_MAX_PAGES} History pages (${counted(result.scannedChanges, "change", "changes")} on this version). Older history was not checked.`,
    );
  }
  return lines.join("\n");
}

function renderUndoAgentRun(
  result: Extract<CliResultByVerb["undoAgentRun"], { ok: true }>,
): string {
  if (result.policyUnreadable?.length) {
    return `Could not read workspace rules (${result.policyUnreadable.map(lineSafe).join(", ")}).`;
  }
  const lines: string[] = [
    `${counted(result.restored.length, "file", "files")} undone · ${counted(result.skipped.length, "file", "files")} skipped · ${counted(result.failed.length, "file", "files")} failed`,
  ];
  for (const item of result.restored) {
    lines.push(`  ${item.restored === "deleted" ? "removed" : "restored"}: ${lineSafe(item.path)}`);
  }
  for (const item of result.skipped) {
    lines.push(`  skipped: ${lineSafe(item.path)} (${lineSafe(item.detail)})`);
  }
  for (const item of result.failed) {
    lines.push(`  failed: ${lineSafe(item.path)} (${lineSafe(item.detail)})`);
  }
  if (result.correlationId !== null) {
    lines.push(`Restore batch: ${lineSafe(result.correlationId)}`);
  }
  return lines.join("\n");
}

function renderWorkspaceStatus(result: CliResultByVerb["workspaceStatus"]): string {
  if (!result.ok) return result.reason;
  const lines = [
    `${result.workspaceId} · ${result.role} · ${result.scope}${result.serverUrl ? ` · ${result.serverUrl}` : ""}`,
  ];
  if (result.sync) {
    const syncParts = [
      `sync: ${result.sync.state}`,
      result.sync.caughtUp ? "caught up" : "not caught up",
      counted(result.sync.pendingChangeCount, "pending change", "pending changes"),
      ...(result.sync.conflictCount > 0
        ? [counted(result.sync.conflictCount, "conflict", "conflicts")]
        : []),
      ...(result.sync.lastSyncedAtMs !== null
        ? [`last synced ${dateTime(result.sync.lastSyncedAtMs)}`]
        : ["not yet synced in this session"]),
      ...(result.sync.updateRequired ? [`update required: ${result.sync.updateRequired}`] : []),
    ];
    lines.push(syncParts.join(" · "));
  }
  if (result.syncPause) lines.push(`sync paused: ${dateTime(result.syncPause.atMs)}`);
  if (result.syncFailure)
    lines.push(
      `sync failure (${result.syncFailure.code}): ${lineSafe(result.syncFailure.message)}`,
    );
  if (result.collectionsWaiting) lines.push("collections waiting for sync");
  if (result.heldFiles)
    lines.push(`held files (${result.heldFiles.count}): ${lineSafe(result.heldFiles.message)}`);
  return lines.join("\n");
}

function renderWorkspaceSearch(result: CliResultByVerb["workspaceSearch"]): string {
  const lines: string[] = [];
  if (result.results.length === 0) {
    lines.push("No matching pages, Collections, records, or chats.");
  } else {
    for (const hit of result.results) {
      const tag =
        hit.kind === "collection" && hit.collectionKind === "transactional" ? "dataset" : hit.kind;
      const location =
        hit.path ??
        hit.collectionPath ??
        hit.datasetPath ??
        (hit.channelName && hit.threadId
          ? `#${hit.channelName} (${hit.threadId})`
          : (hit.threadId ?? hit.id));
      lines.push(`[${tag}] ${lineSafe(hit.title)} — ${lineSafe(location)}`);
      if (hit.matchedFields && hit.matchedFields.length > 0) {
        const fields = hit.matchedFields
          .map((field) => `${lineSafe(field.name)}=${lineSafe(field.value)}`)
          .join(" · ");
        lines.push(`  fields: ${fields}`);
      }
      if (hit.snippet.trim().length > 0) {
        lines.push(`  ${lineSafe(hit.snippet)}`);
      }
      if (hit.related.length > 0) {
        const links = hit.related
          .map((edge) => {
            const arrow = edge.direction === "out" ? "→" : "←";
            const label = edge.field ? `${edge.edge}:${edge.field}` : edge.edge;
            return `${arrow} [${edge.kind}] ${lineSafe(edge.title)} (${label})`;
          })
          .join(", ");
        lines.push(`  related: ${links}`);
      }
    }
  }
  if (result.neighbors.length > 0) {
    lines.push("");
    lines.push("Connected:");
    for (const neighbor of result.neighbors) {
      const location = neighbor.path ?? neighbor.collectionPath ?? neighbor.threadId ?? neighbor.id;
      const via = neighbor.via
        .map((step) => {
          const label = step.field ? `${step.edge}:${step.field}` : step.edge;
          return `${step.direction === "out" ? "from" : "to"} ${lineSafe(step.fromTitle)} (${label})`;
        })
        .join("; ");
      lines.push(
        `  [${neighbor.kind}] ${lineSafe(neighbor.title)} — ${lineSafe(location)} (via ${via})`,
      );
    }
  }
  const notices: string[] = [];
  if (result.indexBuilding) notices.push("index is still building");
  if (result.policyDegraded) {
    notices.push("visibility policy could not be read; filtered files excluded");
  }
  if (!result.mountsCovered) {
    notices.push("mounted shared folders under shared-with-me/ are not searched");
  }
  if (result.sharedChannelRowsUncovered > 0) {
    notices.push(
      `${counted(result.sharedChannelRowsUncovered, "shared channel", "shared channels")} could not be refreshed`,
    );
  }
  if (result.truncated) notices.push("output truncated to byte budget");
  if (!result.complete && notices.length === 0) notices.push("partial coverage");
  if (notices.length > 0) {
    lines.push("");
    lines.push(`Note: ${notices.join("; ")}.`);
  }
  return lines.join("\n");
}

function renderSharedCanvas(shared: CliResultByVerb["shareCanvas"]): string {
  const code = shared.shareCode;
  const link = shared.browserInvitationUrl;
  const limit = shared.invitationEmailLimit;
  const send = code ? " Send them the share code." : link ? " Send them the browser link." : "";
  const email =
    shared.invitationEmail === "sent"
      ? "Emailed the invitation."
      : shared.invitationEmail === "limit" && limit
        ? `No email sent: ${limit.sent} of ${limit.limit} invitation emails used in the last ${limit.windowHours} ${limit.windowHours === 1 ? "hour" : "hours"}.${send}`
        : shared.invitationEmail === "failed"
          ? `dohc could not send the email.${send}`
          : shared.invitationEmail
            ? `No email sent.${send}`
            : undefined;
  const hooks = shared.pausedWebhooks?.map((hook) => `"${hook.name}" in ${hook.collectionPath}`);
  const webhooks = hooks?.length
    ? `This share pauses ${hooks.length === 1 ? "the incoming webhook" : "the incoming webhooks"} ${new Intl.ListFormat("en", { type: "conjunction" }).format(hooks)} once they accept, because incoming webhooks run only in private Collections.`
    : shared.webhooksUnchecked
      ? "dohc could not check this server's incoming webhooks, so this share may pause ones on lists it shares."
      : undefined;
  return [
    `Shared ${shared.canvas.title || shared.canvas.folder} (${shared.canvas.folder}) at ${shared.access}. Share ${shared.shareId}, grant ${shared.grantId}.`,
    ...(shared.collections ?? []).map(
      ({ path, records }) =>
        `Included ${path}: ${records} ${records === 1 ? "record" : "records"} now, and any added later.`,
    ),
    ...(email ? [email] : []),
    ...(webhooks ? [webhooks] : []),
    ...(code ? [`Share code (opens it in dohc): ${code}`] : []),
    ...(link ? [`Browser link (files only): ${link}`] : []),
  ].join("\n");
}
