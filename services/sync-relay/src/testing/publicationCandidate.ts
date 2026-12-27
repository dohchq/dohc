import { createHash } from "node:crypto";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
  type AppPublicationLimits,
} from "@dohc/security-contract/app-publication";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const record = (domain: string, value: unknown) => sha(JSON.stringify([domain, value]));

// Keep the fixture's digest recipe independent of the relay's publication checks.
export function publicationCandidate({
  script,
  style,
  limits,
  appRoot = "app",
  sourceRevision = "1".repeat(64),
  binarySha256 = "6".repeat(64),
  inputs = [{ path: `${appRoot}/index.ts`, sha256: "7".repeat(64), byteLength: 10 }],
  capabilities = [],
}: {
  script: Uint8Array;
  style?: Uint8Array;
  limits?: AppPublicationLimits;
  appRoot?: string;
  sourceRevision?: string;
  binarySha256?: string;
  inputs?: AppPublicationCandidate["inputs"];
  capabilities?: AppPublicationCandidate["capabilities"];
}): AppPublicationCandidate {
  const files = [
    {
      path: "bundle.js",
      sha256: sha(script),
      byteLength: script.byteLength,
      contentType: "text/javascript; charset=utf-8",
    },
  ];
  if (style)
    files.push({
      path: "bundle.css",
      sha256: sha(style),
      byteLength: style.byteLength,
      contentType: "text/css; charset=utf-8",
    });
  const candidate: AppPublicationCandidate = {
    versionId: "main",
    appRoot,
    entryPath: `${appRoot}/index.ts`,
    packageMap: {},
    sourceRevision,
    sourceDigest: "2".repeat(64),
    dependencyLockDigest: "3".repeat(64),
    bundleDigest: "4".repeat(64),
    buildDigest: "5".repeat(64),
    compilerIdentity: { recipe: "closed-esbuild", version: "0.28.1", binarySha256 },
    inputs,
    dependencies: inputs.map((input) => input.path),
    files,
    capabilities,
  };
  const value = limits ? parseAppPublicationCandidate(candidate, limits) : candidate;
  value.sourceDigest = record("dohc-app-source-v2", {
    entry: value.entryPath,
    files: value.inputs,
    packages: Object.entries(value.packageMap),
  });
  value.dependencyLockDigest = record("dohc-app-dependencies-v1", value.inputs);
  value.bundleDigest = record("dohc-app-bundle-v1", value.files);
  value.buildDigest = record("dohc-app-build-v1", {
    sourceDigest: value.sourceDigest,
    dependencyLockDigest: value.dependencyLockDigest,
    compiler: value.compilerIdentity,
    bundleDigest: value.bundleDigest,
  });
  return value;
}
