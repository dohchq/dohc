#!/usr/bin/env node
// Checks that the packages about to be published are, byte for byte, those the packaged sync check started from.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

/** The packages the sync check runs. The .deb and .rpm hold the same app folder as the AppImage. */
const isSynced = (name) => name.endsWith(".exe") || name.endsWith(".AppImage");

export async function checkSyncedPackages({ upload, tested }) {
  const packages = (await readdir(upload)).filter(isSynced);
  if (!packages.length) throw new Error(`${upload} holds no package that the sync check runs.`);
  const recorded = new Map();
  for (const file of (await readdir(tested)).filter((name) => name.endsWith(".sha256"))) {
    const match = /^([0-9a-f]{64}) {2}(\S+)\r?\n?$/u.exec(
      await readFile(join(tested, file), "utf8"),
    );
    if (!match || recorded.has(match[2])) throw new Error(`${file} is not one package's SHA-256.`);
    recorded.set(match[2], match[1]);
  }
  const missing = [...recorded.keys()].filter((name) => !packages.includes(name));
  if (missing.length)
    throw new Error(`The sync check tested ${missing.join(" and ")}, which ${upload} lacks.`);
  for (const name of packages) {
    const expected = recorded.get(name);
    if (!expected) throw new Error(`The sync check did not test ${name}.`);
    const hash = createHash("sha256");
    await pipeline(createReadStream(join(upload, name)), hash);
    const actual = hash.digest("hex");
    if (actual !== expected)
      throw new Error(`${name} is not the file the sync check tested: ${actual}, not ${expected}.`);
  }
  return packages;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--upload" || args[2] !== "--tested")
    throw new Error("Usage: check-synced-packages.mjs --upload <folder> --tested <folder>");
  const packages = await checkSyncedPackages({ upload: args[1], tested: args[3] });
  console.log(`The sync check tested ${packages.join(" and ")}.`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
