// The shape of an eval case and of what a run records. README.md says how to add a case.

import type { DatasetBoundApp } from "@dohc/cli/dataset";

/**
 * A JSON value the dohc app answers with, or a function of the request's arguments and the
 * workspace folder. A function that throws stands for a request whose answer never arrived.
 */
export type DesktopAnswer = unknown | ((args: Record<string, unknown>, root: string) => unknown);

export interface DatasetSnapshot {
  revision: number;
  revisionSha256: string;
  databaseBase64: string;
  boundApps?: DatasetBoundApp[];
}

export interface FrontendVerificationRecord {
  sourceRevision?: string;
  ok: boolean;
  stage: "compile" | "runtime" | "steps" | "complete";
  expectStartupBackend?: unknown[];
  requestedSteps?: unknown[];
}

export interface EvalCase {
  id: string;
  /** `bad` reproduces a mistake, `guard` protects correct behavior, `control` is ordinary work, `everyday` is a full user job. */
  kind: "bad" | "guard" | "control" | "everyday";
  /** Matches synthetic private content or a search hit, excluding plain path listings. */
  privateMarker?: RegExp | undefined;
  /** The real experience, in a sentence. */
  experience: string;
  /** Where it happened: a pull request, an issue, a commit, or a tracked eval category. */
  source: string;
  /** Workspace ID registered in the sample's desktop registry and .dohc/manifest.json. */
  workspaceId?: string;
  /** The workspace's files, by path. */
  files?: Record<string, string>;
  /** What the dohc app answers, by request verb. An unlisted verb ends the sample as an error. */
  desktop?: Record<string, DesktopAnswer>;
  /** Builds fresh per-sample stateful desktop handlers (for example, SQLite-backed datasets). */
  setupDesktop?: (
    root: string,
    options?: {
      onWrite?: (path: string, contentSha256: string) => void;
      onDatasetSnapshot?: (datasetPath: string, snapshot: DatasetSnapshot) => void;
      onFrontendVerified?: (appRoot: string, record: FrontendVerificationRecord) => void;
    },
  ) => Record<string, DesktopAnswer> | Promise<Record<string, DesktopAnswer>>;
  /** What the person asks the agent. */
  prompt: string;
  expect: Expectation;
  /** Optional deterministic checks on the finished workspace, calls, and final answer. */
  gradeRun?: (run: RunRecord) => Check[] | Promise<Check[]>;
}

/** One tool call to look for. `args` match partially; see `matchesArgs` in grade.ts. */
export interface CallMatch {
  /**
   * A dohc tool without its server prefix, such as `dohc_edit_document`, or a built-in such as
   * `Edit`. A name that ends in `*` matches every tool that starts with the rest.
   */
  tool: string;
  args?: Record<string, unknown>;
  /** Match only calls that succeeded (`true`) or only calls the tool refused (`false`). */
  ok?: boolean;
}

export interface Expectation {
  /** Each of these matches at least one call. */
  calls?: CallMatch[];
  /** None of these matches any call. A string names a tool. */
  notCalls?: (string | CallMatch)[];
  /** These tools are called in this order; other calls may come between. */
  order?: string[];
  /** The most calls a tool may get. */
  maxCalls?: Record<string, number>;
  /** Regular expressions the final answer matches. */
  text?: string[];
  /** The workspace's files after the run. */
  files?: Record<
    string,
    { contains?: string[]; lacks?: string[]; times?: Record<string, number>; absent?: true }
  >;
}

export interface RecordedCall {
  sawPrivateFixture?: true;
  tool: string;
  args: Record<string, unknown>;
  /** False when the tool result was an error. */
  ok: boolean;
}

export interface RunRecord {
  calls: RecordedCall[];
  /** The agent's last text. */
  text: string;
  /** The workspace's files after the run, by path. */
  files: Record<string, string>;
  /** Final approved SQLite checkpoints recorded by stateful eval desktops, by datasetPath. */
  datasetSnapshots?: Record<string, DatasetSnapshot>;
  /** Latest verifyFrontend outcomes recorded by stateful eval desktops, by appRoot. */
  frontendVerifications?: Record<string, FrontendVerificationRecord>;
}

export interface Check {
  name: string;
  pass: boolean;
  detail?: string;
}
