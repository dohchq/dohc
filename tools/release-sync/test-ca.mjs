// A certificate authority for one release check, and a copy of the packaged engine that trusts it.
//
// The packaged engine trusts only the public roots compiled into it, and no build may gain a switch
// that changes them. So the check edits a throwaway copy: it finds one compiled-in root's public key
// and writes this run's test key over it. Every other byte stays as shipped. The CA is made on the
// runner, lives for a day and never leaves it.
import { createHash, createPublicKey, X509Certificate } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { rootCertificates } from "node:tls";

const require = createRequire(new URL("../../services/share-web/package.json", import.meta.url));
require("reflect-metadata");
const x509 = require("@peculiar/x509");

/** The root whose key the engine copy gives up. The check's server is the only one that copy talks to. */
export const REPLACED_ROOT = "ISRG Root X2";
const ALGORITHM = { name: "ECDSA", namedCurve: "P-384", hash: "SHA-384" };
// The subject as that root encodes it. An issuer matches a root only byte for byte.
const SUBJECT = [
  { C: [{ printableString: "US" }] },
  { O: [{ printableString: "Internet Security Research Group" }] },
  { CN: [{ printableString: REPLACED_ROOT }] },
];

/** The key as webpki-roots stores it: the SubjectPublicKeyInfo without its outer sequence header. */
function storedKey(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  if (der[0] !== 0x30 || der[1] !== der.length - 2)
    throw new Error("The root's public key has an unexpected encoding.");
  return der.subarray(2);
}

function publicRoot() {
  const found = rootCertificates
    .map((pem) => new X509Certificate(pem))
    .filter((certificate) => certificate.subject.split("\n").includes(`CN=${REPLACED_ROOT}`));
  if (found.length !== 1)
    throw new Error(`Node bundles ${found.length} roots named ${REPLACED_ROOT}.`);
  return found[0];
}

/** The public root's key, as the packaged engine holds it. */
export const rootKey = () => Buffer.from(storedKey(publicRoot().publicKey));

const pem = async (key) =>
  x509.PemConverter.encode(await crypto.subtle.exportKey("pkcs8", key), "PRIVATE KEY");

/** A CA under the replaced root's name, and a server certificate it signs for `host`. */
export async function mintTestCa(host) {
  x509.cryptoProvider.set(crypto);
  const validity = {
    notBefore: new Date(Date.now() - 60 * 60_000),
    notAfter: new Date(Date.now() + 24 * 60 * 60_000),
  };
  const caKeys = await crypto.subtle.generateKey(ALGORITHM, false, ["sign", "verify"]);
  const ca = await x509.X509CertificateGenerator.createSelfSigned({
    ...validity,
    serialNumber: "01",
    name: SUBJECT,
    keys: caKeys,
    signingAlgorithm: ALGORITHM,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true),
      await x509.SubjectKeyIdentifierExtension.create(caKeys.publicKey),
    ],
  });
  const keys = await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
  const leaf = await x509.X509CertificateGenerator.create({
    ...validity,
    serialNumber: "02",
    issuer: ca.subjectName,
    subject: `CN=${host}`,
    publicKey: keys.publicKey,
    signingKey: caKeys.privateKey,
    signingAlgorithm: ALGORITHM,
    extensions: [
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension([{ type: "dns", value: host }]),
      await x509.AuthorityKeyIdentifierExtension.create(caKeys.publicKey),
    ],
  });
  return {
    ca: ca.toString("pem"),
    certificate: leaf.toString("pem"),
    key: await pem(keys.privateKey),
  };
}

/** Writes a copy of `shipped` that trusts `caPem` in place of one public root. Returns what changed. */
export function trustInEngineCopy(shipped, copy, caPem) {
  const bytes = readFileSync(shipped);
  const before = createHash("sha256").update(bytes).digest("hex");
  const from = rootKey();
  const to = storedKey(createPublicKey(caPem));
  if (to.length !== from.length) throw new Error("The test key does not fit in the root's place.");
  const at = bytes.indexOf(from);
  if (at < 0) throw new Error(`The engine does not hold ${REPLACED_ROOT}'s key.`);
  if (bytes.indexOf(from, at + 1) >= 0)
    throw new Error(`The engine holds ${REPLACED_ROOT}'s key more than once.`);
  to.copy(bytes, at);
  writeFileSync(copy, bytes, { mode: 0o755 });
  // Putting the root's key back in the written file must give the shipped engine again.
  const written = readFileSync(copy);
  from.copy(written, at);
  if (createHash("sha256").update(written).digest("hex") !== before)
    throw new Error("The engine copy differs from the shipped engine beyond the root key.");
  return { shippedSha256: before, offset: at, bytes: to.length };
}
