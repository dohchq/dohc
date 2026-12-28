import type { Page } from "@playwright/test";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { MarksSnapshot } from "../../src/performance/desktopMarks";
import { launchDesktopApp, type LaunchedDesktopApp } from "../helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
} from "../helpers/workspace";

type FixtureName = "big-docs" | "drawings";

export interface SeedManifest {
  schemaVersion: number;
  seed: number;
  scale: "full" | "tiny";
  fixtures: Record<string, unknown> & {
    "large-flat": { files: number; markdownFiles: number; flatFolderFiles: number };
    "large-deep": { files: number; markdownFiles: number; levels: number };
    "big-docs": { files: Array<{ path: string; bytes: number }> };
    drawings: { files: Array<{ path: string; elementCount: number }> };
  };
}

export interface ProfileContext {
  desktop: LaunchedDesktopApp;
  page: Page;
  fixtureRoot: string;
  manifest: SeedManifest;
  close(): Promise<void>;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value?.trim())
    throw new Error(`${name} must be set by tools/perf-profiling/run-profiles.mjs.`);
  return resolve(value);
}

export function profileOutputDir(): string {
  return requiredEnv("DOHC_PROFILE_OUTPUT");
}

export async function readSeedManifest(): Promise<SeedManifest> {
  const text = await readFile(
    join(requiredEnv("DOHC_PROFILE_FIXTURES"), "seed-manifest.json"),
    "utf8",
  );
  return JSON.parse(text) as SeedManifest;
}

export function smokeMode(): boolean {
  return process.env.DOHC_PROFILE_SMOKE === "1";
}

export async function launchFixture(
  name: FixtureName,
  workspaceId: string,
): Promise<ProfileContext> {
  const sandbox = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const manifest = await readSeedManifest();
    const source = join(requiredEnv("DOHC_PROFILE_FIXTURES"), name);
    await cp(source, sandbox.rootPath, { recursive: true });
    await seedWorkspaceManifest(sandbox, workspaceId);
    desktop = await launchDesktopApp({ workspace: sandbox });
    await openWorkspaceFromFirstRun(desktop.page, sandbox);
    const launched = desktop;
    return {
      desktop: launched,
      page: launched.page,
      fixtureRoot: sandbox.rootPath,
      manifest,
      close: () => cleanupDesktopWorkspace(launched, sandbox),
    };
  } catch (error) {
    await cleanupDesktopWorkspace(desktop, sandbox);
    throw error;
  }
}

export async function writeProfileArtifact(
  scenario: string,
  value: Record<string, unknown>,
): Promise<void> {
  const output = profileOutputDir();
  await mkdir(output, { recursive: true });
  await writeFile(
    join(output, `${scenario}.json`),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        scenario,
        scale: process.env.DOHC_PROFILE_SCALE ?? "full",
        capturedAt: new Date().toISOString(),
        ...value,
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
}

export async function readRendererMarks(page: Page): Promise<MarksSnapshot> {
  return page.evaluate(() => {
    const marks = window.dohcDesktopMarks;
    if (!marks) throw new Error("The DOHC_DESKTOP_TEST renderer marks seam is unavailable.");
    return marks.snapshot();
  });
}

export function largestDrawing(manifest: SeedManifest): { path: string; elementCount: number } {
  const drawing = [...manifest.fixtures.drawings.files].sort(
    (left, right) => right.elementCount - left.elementCount,
  )[0];
  if (!drawing) throw new Error("The drawings fixture has no scenes.");
  return drawing;
}

export function editableBigDoc(manifest: SeedManifest): { path: string; bytes: number } {
  const doc = manifest.fixtures["big-docs"].files.find(({ path }) => path.endsWith("doc-250kb.md"));
  if (!doc) throw new Error("The big-docs fixture has no doc-250kb.md.");
  return doc;
}

export function oversizedReadDoc(manifest: SeedManifest): { path: string; bytes: number } {
  const doc = manifest.fixtures["big-docs"].files.find(({ path }) => path.endsWith("doc-3mb.md"));
  if (!doc) throw new Error("The big-docs fixture has no doc-3mb.md.");
  return doc;
}
