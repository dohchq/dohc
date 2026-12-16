import { chmod, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { requireEngineReader } from "./stage-engine-reader.mjs";

/** afterPack owns only the app copy, including unsigned development packages. */
export default async function prepareEngineReader(context, { chmod: setMode = chmod } = {}) {
  const platform = context.electronPlatformName;
  if (platform !== "darwin" && platform !== "linux") return;
  const ancestors =
    platform === "darwin"
      ? [
          join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`),
          join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents"),
          join(
            context.appOutDir,
            `${context.packager.appInfo.productFilename}.app`,
            "Contents/Resources",
          ),
        ]
      : [context.appOutDir, join(context.appOutDir, "resources")];
  const resources = ancestors.at(-1);
  const arch =
    context.arch === undefined
      ? process.arch
      : context.arch === 1
        ? "x64"
        : context.arch === 3
          ? "arm64"
          : "unsupported";
  const config = await requireEngineReader(resources, platform, arch);
  if (!config) {
    if (platform === "darwin")
      throw new Error("No reader runtime for the macOS packaging architecture.");
    return;
  }
  const root = dirname(config.bundle),
    base = dirname(root),
    compilerDir = dirname(config.node);
  const { generation } = JSON.parse(await readFile(join(base, "selection.json"), "utf8"));
  await setMode(base, 0o755);
  for (const entry of await readdir(base)) {
    if (![generation, "selection.json", "node-LICENSE.txt"].includes(entry))
      await rm(join(base, entry), { recursive: true, force: true });
  }
  for (const ancestor of ancestors) await setMode(ancestor, 0o755);
  await setMode(join(base, "selection.json"), 0o644);
  await setMode(config.manifest, 0o644);
  await setMode(config.bundle, 0o644);
  await setMode(compilerDir, 0o755);
  await setMode(config.node, 0o755);
  await setMode(root, 0o755);
  await setMode(base, 0o755);
}
