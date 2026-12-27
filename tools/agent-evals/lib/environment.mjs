// An environment is one folder with everything an agent reads, as plain files:
//
//   environment.json   the model and effort
//   system-prompt.md   text added to Claude Code's own system prompt
//   tools.json         the stand-in tool server's tool names, descriptions and inputs
//   home/              copied to the sample's home, so home/.claude/CLAUDE.md is the user's
//   project/           copied over the made-up project, so project/AGENTS.md is the repository's
//   cases/             more cases, for mistakes that need this environment
//
// `snapshot` fills the folder from the live files a sources file names. Edit the copy, run it,
// and move the edits that help back to the live files.

import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const fromHome = (path) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

async function readSources(path) {
  const sources = JSON.parse(await readFile(path, "utf8"));
  const files = (sources.files ?? []).map(({ from, to }) => ({
    from: resolve(dirname(path), fromHome(from)),
    to,
  }));
  return { ...sources, files };
}

/** Copies the live files into `out`. Later sources win, so a person's own file can add to or replace this repository's. */
export async function snapshot(sourcesPaths, out) {
  const all = await Promise.all(sourcesPaths.map((path) => readSources(resolve(path))));
  const { files, ...settings } = {
    ...Object.assign({}, ...all),
    files: all.flatMap((sources) => sources.files),
    provides: all.flatMap((sources) => sources.provides ?? []),
  };
  await mkdir(out, { recursive: true });
  for (const { from, to } of files) {
    const target = join(out, to);
    if (relative(out, target).startsWith("..") || isAbsolute(to))
      throw new Error(`${to} is outside the environment folder`);
    if (!existsSync(from)) throw new Error(`${from} is missing; it is listed in the sources file`);
    await mkdir(dirname(target), { recursive: true });
    await cp(from, target, {
      recursive: true,
      dereference: true,
      filter: (path) => basename(path) !== "node_modules",
    });
  }
  await writeFile(join(out, "environment.json"), `${JSON.stringify(settings, null, 2)}\n`);
  return out;
}

export async function readEnvironment(root) {
  const settings = JSON.parse(await readFile(join(root, "environment.json"), "utf8"));
  const optional = async (name) =>
    existsSync(join(root, name)) ? await readFile(join(root, name), "utf8") : undefined;
  const tools = await optional("tools.json");
  const claudeSettings = JSON.parse((await optional("home/.claude/settings.json")) ?? "{}");
  return {
    root: resolve(root),
    model: settings.model ?? "claude-opus-5-6",
    effort: settings.effort ?? "medium",
    provides: settings.provides ?? [],
    systemPrompt: await optional("system-prompt.md"),
    tools: tools ? JSON.parse(tools) : [],
    env: claudeSettings.env ?? {},
    hooks: claudeSettings.hooks ?? {},
  };
}

/** How much text the environment puts in front of the model, so a fix that only adds words shows its cost. */
export async function readingSize(root) {
  const names = ["system-prompt.md", "home/.claude/CLAUDE.md", "project/AGENTS.md", "tools.json"];
  const sizes = {};
  for (const name of names) {
    const file = await stat(join(root, name)).catch(() => undefined);
    if (file) sizes[name] = file.size;
  }
  return sizes;
}
