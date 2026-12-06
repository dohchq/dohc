import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UPDATE_RESTART_ANSWER_MS } from "@dohc/workspace-contracts/desktop-update";
import { parseCliArguments, type ParsedCliCommand } from "./args";
import { sendCliRequest, VERSION_CHANGE_VERBS, type CliClientOptions } from "./client";
import { cliErrorLine, DohcCliError } from "./errors";
import { renderCliHelp } from "./help";
import {
  CLI_JSON_SCHEMA_VERSION,
  CLI_PROTOCOL_VERSION,
  directBodySchema,
  documentEditTextSchema,
  versionResolutionSchema,
  parseCliResult,
  isDeclaredVerb,
  DECLARED_WRITES,
  isDeclaredWriteVerb,
  type CliRequestWithoutToken,
  type CliResultByVerb,
  type DeclaredVerb,
  type DeclaredWriteVerb,
} from "./protocol";
import { renderCliResult } from "./render";
import { renderLocalResult, runLocalCommand, type LocalCommand } from "./local";
import { MEMBERS_REFUSED, membersWordsForCli } from "./members";
import { readPassword, readStdinText } from "./stdin";
import {
  CHAT_MESSAGE_TOO_LONG,
  MAX_CHAT_MESSAGE_BODY_BYTES,
  normalizeChatMessageBody,
} from "@dohc/workspace-contracts/chat-message-body";
import { DIRECT_MESSAGE_BODY_MAX_BYTES } from "@dohc/security-contract/direct-messages";

export const DEFAULT_RESPONSE_TIMEOUT_MS = 30_000;

interface CliExecutionResult {
  exitCode: 0 | 1;
  stdout: string;
  stderr: string;
}

interface CliExecutionOptions {
  argv: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  readStdin?: () => Promise<string>;
  readPassword?: () => Promise<string>;
  request?: (request: CliRequestWithoutToken) => Promise<unknown>;
  client?: CliClientOptions;
  signal?: AbortSignal;
  writeStdout?: (text: string) => void;
}

type ResolvedCliCommand = Exclude<
  ParsedCliCommand,
  { stdinJson: unknown } | { verb: LocalCommand["verb"] }
>;

async function bodyForCommand(
  command: ResolvedCliCommand,
  readStdin: () => Promise<string>,
): Promise<string | undefined> {
  if (command.verb === "documentEdit" || command.verb === "documentCreate") {
    const text = command.stdin ? await readStdin() : command.text;
    if (!documentEditTextSchema.safeParse(text).success)
      throw new DohcCliError("document text is at most 256 KiB as UTF-8");
    return text;
  }
  if (command.verb === "versionResolve") {
    if (command.keep !== "combined") return undefined;
    const text = command.stdin ? await readStdin() : command.text;
    if (!versionResolutionSchema.safeParse({ keep: "combined", text }).success)
      throw new DohcCliError("combined text is at most 10 MiB as UTF-8");
    return text;
  }
  if (command.verb === "fileChatStart") {
    const body = command.stdin ? await readStdin() : command.body;
    // The desktop applies the same check; refusing here saves the request.
    try {
      normalizeChatMessageBody(body);
    } catch (error) {
      throw new DohcCliError(error instanceof Error ? error.message : String(error));
    }
    return body;
  }
  if (command.verb === "directSend") {
    const body = command.stdin ? await readStdin() : command.body;
    if (!directBodySchema.safeParse(body).success)
      throw new DohcCliError(
        `direct message body must be non-empty and at most ${DIRECT_MESSAGE_BODY_MAX_BYTES} bytes`,
      );
    return body;
  }
  if (command.verb !== "post" && command.verb !== "reply") return undefined;
  if (command.body !== "-") return command.body;
  const body = await readStdin();
  if (!body.trim()) throw new DohcCliError("stdin body is empty");
  return body;
}

function isDeclaredCommand(
  command: ResolvedCliCommand,
): command is Extract<ResolvedCliCommand, { verb: DeclaredVerb }> {
  return isDeclaredVerb(command.verb);
}

function isDeclaredWriteCommand(
  command: ResolvedCliCommand,
): command is Extract<ResolvedCliCommand, { verb: DeclaredWriteVerb }> {
  return isDeclaredWriteVerb(command.verb);
}

function buildCliRequest(
  command: ResolvedCliCommand,
  cwdInput: string,
  stdinBody?: string,
  runId?: string,
  password?: string,
): CliRequestWithoutToken {
  const common = {
    protocolVersion: CLI_PROTOCOL_VERSION,
    cwd: resolve(cwdInput),
    actor: command.actor,
  } as const;
  if (isDeclaredCommand(command)) {
    // A declared verb sends its parsed fields as they are. The cast pairs each
    // verb with its fields, which TypeScript does not do across a union.
    const {
      verb,
      actor: _actor,
      agentId: _agentId,
      workspaceId: _workspaceId,
      json: _json,
      ...fields
    } = command;
    return {
      protocolVersion: common.protocolVersion,
      verb,
      args: { cwd: common.cwd, actor: common.actor, ...fields },
    } as CliRequestWithoutToken;
  }
  if (isDeclaredWriteCommand(command)) {
    // A declared write sends its parsed fields as they are, and the run's id
    // when its declaration lets a request name its run.
    const {
      verb,
      actor: _actor,
      agentId: _agentId,
      workspaceId: _workspaceId,
      json: _json,
      ...fields
    } = command;
    const namesRun = DECLARED_WRITES[verb].socket.admission.run === "may-name-its-run";
    return {
      protocolVersion: common.protocolVersion,
      verb,
      args: {
        cwd: common.cwd,
        actor: common.actor,
        ...(namesRun && runId ? { runId } : {}),
        ...fields,
      },
    } as CliRequestWithoutToken;
  }
  switch (command.verb) {
    case "historyOperation":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          operationId: command.operationId,
          ...(command.cursor ? { cursor: command.cursor } : {}),
        },
      };
    case "versionList":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(command.includeArchived ? { includeArchived: true } : {}),
        },
      };
    case "versionCompare":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          version: command.version,
          ...(command.afterPath ? { afterPath: command.afterPath } : {}),
        },
      };
    case "versionConflicts":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(command.afterConflictId ? { afterConflictId: command.afterConflictId } : {}),
        },
      };
    case "versionCreate":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor, name: command.name },
      };
    case "versionSwitch":
    case "versionMerge":
    case "versionUpdate":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor, version: command.version },
      };
    case "versionArchive":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          version: command.version,
          restore: command.restore,
        },
      };
    case "versionResolve":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          conflictId: command.conflictId,
          resolution:
            command.keep === "combined"
              ? { keep: "combined", text: stdinBody ?? command.text }
              : { keep: command.keep },
        },
      };
    case "fileDuplicate":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          path: command.path,
          requestId: command.requestId ?? randomUUID(),
          agent: command.agent,
        },
      };
    case "historyUndo":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor, operationId: command.operationId },
      };
    case "stopSync":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(command.agent ? { agent: command.agent } : {}),
        },
      };
    case "shareCopy":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          shareId: command.shareId,
          grantId: command.grantId,
        },
      };
    case "automationHost":
    case "webhookList":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor },
      };
    case "shareAgents":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          shareId: command.shareId,
          grantId: command.grantId,
          ...(command.cursor ? { cursor: command.cursor } : {}),
        },
      };
    case "shareDisconnect":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          shareId: command.shareId,
          grantId: command.grantId,
          connectionId: command.connectionId,
        },
      };
    case "members":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor, request: command.request },
      };
    case "accountDeletePreview":
    case "workspaceStatus":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor },
      };
    case "accountDelete":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          server: command.server,
          previewToken: command.previewToken,
          password: password ?? "",
        },
      };
    case "directList":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, ...(runId ? { runId } : {}) },
      };
    case "directRead":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(runId ? { runId } : {}),
          conversationId: command.conversationId,
          ...(command.before !== undefined ? { before: command.before } : {}),
          ...(command.limit !== undefined ? { limit: command.limit } : {}),
        },
      };
    case "directSend":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(runId ? { runId } : {}),
          conversationId: command.conversationId,
          body: stdinBody ?? command.body,
          ...(command.messageId ? { messageId: command.messageId } : {}),
        },
      };
    case "directMarkRead":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(runId ? { runId } : {}),
          conversationId: command.conversationId,
          seq: command.seq,
        },
      };
    case "directBlock":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(runId ? { runId } : {}),
          conversationId: command.conversationId,
          blocked: command.blocked,
        },
      };
    case "accessRefresh":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor },
      };
    case "accessObject":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor, ref: command.ref, cursor: command.cursor },
      };
    case "accessSharing":
      return {
        protocolVersion: common.protocolVersion,
        verb: command.verb,
        args: { cwd: common.cwd, actor: common.actor, lane: command.lane, cursor: command.cursor },
      };
    case "collectionQuery":
    case "collectionRecord":
    case "collectionCreateRecord":
    case "collectionSetFields":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, ...command.args },
      } as CliRequestWithoutToken;
    case "fileChats":
    case "documentRead":
    case "documentHeld":
    case "keepOutsideChange":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, path: command.path },
      };
    case "saveRecoveryCopy":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          path: command.path,
          ...(command.incident === undefined ? {} : { incident: command.incident }),
        },
      };
    case "liveKeptEdits":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor },
      };
    case "retryKeptEdits":
    case "stopAgain":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          path: command.path,
          incident: command.incident,
        },
      };
    case "heldNoteChange":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args:
          command.action === "review"
            ? { cwd: common.cwd, actor: common.actor, path: command.path, action: command.action }
            : {
                cwd: common.cwd,
                actor: common.actor,
                path: command.path,
                action: command.action,
                token: command.token!,
              },
      };
    case "liveDocuments":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
        },
      };
    case "liveStop":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          path: command.path,
          ...(command.objectId === undefined ? {} : { objectId: command.objectId }),
        },
      };
    case "documentEdit":
    case "documentCreate": {
      const args = {
        cwd: common.cwd,
        actor: common.actor,
        path: command.path,
        ...(command.agent === undefined ? {} : { agent: command.agent }),
      };
      return command.verb === "documentCreate"
        ? {
            verb: command.verb,
            protocolVersion: common.protocolVersion,
            args: { ...args, markdown: stdinBody ?? command.text },
          }
        : {
            verb: command.verb,
            protocolVersion: common.protocolVersion,
            args: {
              ...args,
              replacement: stdinBody ?? command.text,
              ...(command.find === undefined ? {} : { find: command.find }),
              ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
            },
          };
    }
    case "fileChatStart":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          path: command.path,
          title: command.title,
          body: stdinBody ?? command.body,
          ...(command.agent === undefined ? {} : { agent: command.agent }),
          ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
          ...((command.runId ?? runId) ? { runId: command.runId ?? runId } : {}),
        },
      };
    case "dataset":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, request: command.request },
      };
    case "appPublication":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, request: command.request },
      };
    case "ownerAppResponses":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, request: command.request },
      };
    case "groupCreate":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          name: command.name,
          ...(command.purpose !== undefined ? { purpose: command.purpose } : {}),
          ...(command.type ? { type: command.type } : {}),
          ...(command.level ? { level: command.level } : {}),
        },
      };
    case "groups":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor },
      };
    case "link":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, target: command.target },
      };
    case "threads":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, group: command.group },
      };
    case "watch":
      return {
        verb: "watch",
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          cursor: command.cursor,
          group: command.group,
          thread: command.thread,
          timeoutMs: command.timeoutMs,
        },
      };
    case "inbox":
    case "notices":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor },
      };
    case "show":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          target: command.target,
          peek: command.peek,
          ...(command.before ? { before: command.before } : {}),
          ...(command.limit ? { limit: command.limit } : {}),
        },
      };
    case "post":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(runId ? { runId } : {}),
          group: command.group,
          ...(command.title ? { title: command.title } : {}),
          attachments: command.attachments,
          needsDecision: command.needsDecision,
          ...(command.options ? { options: command.options } : {}),
          ...(command.work ? { work: command.work } : {}),
          body: stdinBody ?? command.body,
          ...(command.agent ? { agent: command.agent } : {}),
        },
      };
    case "reply":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(runId ? { runId } : {}),
          thread: command.thread,
          ...(command.to ? { to: command.to } : {}),
          attachments: command.attachments,
          needsDecision: command.needsDecision,
          ...(command.options ? { options: command.options } : {}),
          ...(command.work ? { work: command.work } : {}),
          ...(command.resolve ? { resolve: command.resolve } : {}),
          ...(command.choose ? { choose: command.choose } : {}),
          body: stdinBody ?? command.body,
          ...(command.agent ? { agent: command.agent } : {}),
        },
      };
    case "react":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          ...(runId ? { runId } : {}),
          message: command.message,
          emoji: command.emoji,
        },
      };
    case "chatDelete":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, message: command.message },
      };
    case "grep":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          pattern: command.pattern,
          ...(command.group ? { group: command.group } : {}),
          ...(command.thread ? { thread: command.thread } : {}),
          ...(command.from ? { from: command.from } : {}),
          ...(command.since ? { since: command.since } : {}),
          ignoreCase: command.ignoreCase,
          filesWithMatches: command.filesWithMatches,
          context: command.context,
          limit: command.limit,
          regex: command.regex,
        },
      };
    case "export":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          scope: command.scope,
          outDir: command.outDir,
        },
      };
    case "moments":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          limit: command.limit,
          ...(command.path ? { path: command.path } : {}),
        },
      };
    case "moment":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, id: command.id },
      };
    case "automationRuns":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          collectionPath: command.collectionPath,
          automation: command.automation,
          ...(command.page === undefined ? {} : { page: command.page }),
          ...(command.server ? { server: true } : {}),
        },
      };
    case "automationList":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: { cwd: common.cwd, actor: common.actor, collectionPath: command.collectionPath },
      };
    case "automationSwitch":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          collectionPath: command.collectionPath,
          automation: command.automation,
          enabled: command.enabled,
          expectedContentHash: command.expectedContentHash,
          reformat: command.reformat,
          submitId: command.submitId,
        },
      };
    case "automationRun":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          collectionPath: command.collectionPath,
          automation: command.automation,
          run: command.run,
          ...(command.server ? { server: true } : {}),
        },
      };
    case "automationRetry":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          collectionPath: command.collectionPath,
          automation: command.automation,
          run: command.run,
          startOver: command.startOver,
        },
      };
    case "automationButtons":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          collectionPath: command.collectionPath,
          ...(command.table ? { table: command.table } : {}),
        },
      };
    case "automationPress":
      return {
        verb: command.verb,
        protocolVersion: common.protocolVersion,
        args: {
          cwd: common.cwd,
          actor: common.actor,
          collectionPath: command.collectionPath,
          field: command.field,
          record: command.record,
          ...(command.table ? { table: command.table } : {}),
          confirm: command.confirm,
          ...(command.requestId ? { requestId: command.requestId } : {}),
        },
      };
  }
}

// A verb that could not do what was asked exits 1. Without --json its reason
// goes to stderr; with --json the reply prints whole, so its fields survive.
// A refused Try again for another computer's run adds the notice that names it.
function refusal(verb: string, result: CliResultByVerb[keyof CliResultByVerb]): string | null {
  if (verb === "members")
    return (result as CliResultByVerb["members"]).status === "refused" ? MEMBERS_REFUSED : null;
  if (result !== null && "kind" in result && result.kind === "collections-refused") {
    return result.refusal.words;
  }
  if (result !== null && "kind" in result && result.kind === "refused")
    return result.message || result.code;
  if (result === null || !("ok" in result) || result.ok !== false || !("reason" in result))
    return null;
  return "notice" in result && result.notice
    ? `${result.reason} ${result.notice.title}: ${result.notice.body}`
    : result.reason;
}

function jsonOutput(result: object | null): string {
  return JSON.stringify({ schemaVersion: CLI_JSON_SCHEMA_VERSION, ...result }, null, 2);
}

export async function executeCli(options: CliExecutionOptions): Promise<CliExecutionResult> {
  try {
    const env = options.env ?? process.env;
    const parsedCommand = parseCliArguments(options.argv, env);
    if ("help" in parsedCommand)
      return { exitCode: 0, stdout: renderCliHelp(parsedCommand), stderr: "" };
    if (
      parsedCommand.verb === "collectionValidate" ||
      parsedCommand.verb === "automationValidate" ||
      parsedCommand.verb === "workspaceInfo"
    ) {
      const result = await runLocalCommand(parsedCommand, options.cwd ?? process.cwd(), {
        ...options.client,
        env,
      });
      const output = parsedCommand.json ? jsonOutput(result) : renderLocalResult(result);
      return { exitCode: "ok" in result && !result.ok ? 1 : 0, stdout: `${output}\n`, stderr: "" };
    }
    const readStdin =
      options.readStdin ??
      (() =>
        readStdinText(
          process.stdin,
          parsedCommand.verb === "fileChatStart"
            ? { bytes: MAX_CHAT_MESSAGE_BODY_BYTES, message: CHAT_MESSAGE_TOO_LONG }
            : parsedCommand.verb === "directSend"
              ? {
                  bytes: DIRECT_MESSAGE_BODY_MAX_BYTES,
                  message: `direct message body is at most ${DIRECT_MESSAGE_BODY_MAX_BYTES} bytes`,
                }
              : undefined,
        ));
    const command: ResolvedCliCommand =
      "stdinJson" in parsedCommand
        ? {
            actor: parsedCommand.actor,
            ...(parsedCommand.agentId === undefined ? {} : { agentId: parsedCommand.agentId }),
            ...(parsedCommand.workspaceId === undefined
              ? {}
              : { workspaceId: parsedCommand.workspaceId }),
            json: parsedCommand.json,
            ...parsedCommand.stdinJson((await readStdin()).replace(/^\uFEFF/u, "")),
          }
        : parsedCommand;
    const stdinBody = await bodyForCommand(command, readStdin);
    const password =
      command.verb === "accountDelete"
        ? await (options.readPassword ?? (() => readPassword(process.stdin, process.stderr)))()
        : undefined;
    if (password === "")
      throw new DohcCliError("account delete requires the server account password");
    const request = buildCliRequest(
      command,
      options.cwd ?? process.cwd(),
      stdinBody,
      env.DOHC_RUN_ID,
      password,
    );
    // Every verb names the agent you run, so each reads and writes as it.
    if (command.agentId !== undefined) Object.assign(request.args, { agentId: command.agentId });
    // The desktop runs the request from this workspace's folder in place of the caller's.
    if (command.workspaceId !== undefined)
      Object.assign(request, { workspaceId: command.workspaceId });
    while (true) {
      if (options.signal?.aborted) return { exitCode: 0, stdout: "", stderr: "" };
      let result: CliResultByVerb[keyof CliResultByVerb];
      if (options.request) {
        const rawResult = await options.request(request);
        try {
          result = parseCliResult(command.verb, rawResult);
        } catch {
          throw new DohcCliError("desktop app returned an invalid response");
        }
      } else {
        result = await sendCliRequest<typeof command.verb>(request, {
          ...options.client,
          signal: options.signal ?? options.client?.signal,
          timeoutMs:
            options.client?.timeoutMs ??
            (command.verb === "accountDelete"
              ? 120_000
              : command.verb === "updateRestart"
                ? UPDATE_RESTART_ANSWER_MS + 30_000
                : // The server may take 5 minutes to prepare an earlier store, and dohc waits up to 6.
                  command.verb === "saveRecoveryCopy"
                  ? 420_000
                  : // A paced Access refresh waits up to a minute for the next roster check.
                    command.verb === "historyUndo" ||
                      command.verb === "accessRefresh" ||
                      command.verb === "undoAgentRun" ||
                      command.verb === "automationUseServer" ||
                      command.verb === "automationApply" ||
                      command.verb === "updateCheck" ||
                      command.verb === "dataset" ||
                      command.verb === "appPublication" ||
                      command.verb === "ownerAppResponses" ||
                      command.verb === "memberAppShare" ||
                      command.verb === "memberAppFork" ||
                      command.verb === "memberAppPromote" ||
                      VERSION_CHANGE_VERBS.has(command.verb)
                    ? 90_000
                    : DEFAULT_RESPONSE_TIMEOUT_MS),
          env,
        });
      }
      if (options.signal?.aborted) return { exitCode: 0, stdout: "", stderr: "" };
      const refused = refusal(command.verb, result);
      if (refused !== null && !command.json) throw new DohcCliError(refused);
      const output = command.json
        ? result === null
          ? "null"
          : jsonOutput(result)
        : renderCliResult(command.verb, result, {
            grepFilesWithMatches: command.verb === "grep" ? command.filesWithMatches : false,
            grepContext: command.verb === "grep" ? command.context : 0,
            momentSide: command.verb === "moment" ? command.side : "after",
          });
      if (command.verb === "watch" && !command.once && request.verb === "watch") {
        const batch = result as CliResultByVerb["watch"];
        if (batch.messages.length > 0)
          (
            options.writeStdout ??
            ((text) => {
              process.stdout.write(text);
            })
          )(`${output}\n`);
        request.args.cursor = batch.cursor;
        continue;
      }
      return {
        exitCode:
          refused !== null ||
          (result !== null &&
            (("ok" in result && result.ok === false) ||
              ("remaining" in result && result.remaining.length > 0) ||
              ("kind" in result && result.kind === "partial") ||
              ("disconnectError" in result && result.disconnectError !== null)))
            ? 1
            : 0,
        // Markdown prints byte for byte so redirection preserves it.
        stdout:
          (command.verb === "moment" || command.verb === "documentRead") && !command.json
            ? output
            : output
              ? `${output.replace(/\n$/, "")}\n`
              : "",
        stderr: "",
      };
    }
  } catch (error) {
    if (options.signal?.aborted) return { exitCode: 0, stdout: "", stderr: "" };
    return {
      exitCode: 1,
      stdout: "",
      stderr: cliErrorLine(options.argv[0] === "members" ? membersWordsForCli(error) : error),
    };
  }
}

async function runCliProcess(argv = process.argv.slice(2)): Promise<void> {
  const cancellation = new AbortController();
  const stop = () => cancellation.abort();
  const watching = argv[0] === "chat" && argv[1] === "watch";
  if (watching) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  const result = await executeCli({ argv, ...(watching ? { signal: cancellation.signal } : {}) });
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  await runCliProcess();
}
