import { expect, it } from "vitest";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import { parseMemberAppUpload } from "./memberAppRoutes";

const limits = { maxFiles: 10, maxMetadataBytes: 16_384, maxBundleBytes: 4096 };
const candidate = {
  versionId: "main",
  appRoot: "app",
  entryPath: "app/index.ts",
  packageMap: {},
  sourceRevision: "1".repeat(64),
  sourceDigest: "2".repeat(64),
  dependencyLockDigest: "6".repeat(64),
  bundleDigest: "7".repeat(64),
  buildDigest: "8".repeat(64),
  compilerIdentity: { recipe: "closed-esbuild", version: "0.28.1", binarySha256: "3".repeat(64) },
  inputs: [{ path: "app/index.ts", sha256: "4".repeat(64), byteLength: 20 }],
  dependencies: ["app/index.ts"],
  files: [
    {
      path: "bundle.js",
      sha256: "5".repeat(64),
      byteLength: 20,
      contentType: "text/javascript; charset=utf-8",
    },
  ],
  capabilities: [],
};
const upload = (grants: object) => {
  const header = Buffer.from(
    JSON.stringify({ slug: "trip", candidate: { ...candidate, ...grants } }),
  );
  const bytes = Buffer.alloc(4 + header.byteLength);
  bytes.writeUInt32BE(header.byteLength, 0);
  header.copy(bytes, 4);
  return bytes;
};
const external = parseAppExternalDeclaration({
  usage: {
    method: "GET",
    url: "https://api.example.com/usage",
    secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
  },
});

it.each([
  [{ external }, "calls outside services with a workspace secret", "external"],
  [{ workSummary: true }, "reads the daily work summary", "workSummary"],
  [{ agent: true }, "sends messages to an agent", "agent"],
])("refuses a Member app that carries %o, before reading its files", (grants, does, grant) => {
  expect(() => parseMemberAppUpload(upload(grants), limits)).toThrow(
    `This app ${does}, which only the workspace owner's own apps can do. Its author can remove "${grant}" from its app.publish.json.`,
  );
});
