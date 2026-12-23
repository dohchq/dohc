// Seals bytes to an RSA public key, so a public log or artifact never shows a test server's address or evidence.
//   node rc/seal.mjs keygen <dir>            writes <dir>/key.pem and <dir>/key.pub.pem
//   node rc/seal.mjs seal <pub> <in> <out>
//   node rc/seal.mjs open <key> <in> <out>
import {
  constants, createCipheriv, createDecipheriv, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const rsa = (key) => ({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" });
export function seal(publicKey, bytes) {
  const key = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const wrapped = publicEncrypt(rsa(publicKey), key);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(wrapped.length);
  return Buffer.concat([size, wrapped, iv, cipher.getAuthTag(), body]);
}
export function open(privateKey, sealed) {
  const at = 2 + sealed.readUInt16BE(0);
  const key = privateDecrypt(rsa(privateKey), sealed.subarray(2, at));
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(at, at + 12));
  decipher.setAuthTag(sealed.subarray(at + 12, at + 28));
  return Buffer.concat([decipher.update(sealed.subarray(at + 28)), decipher.final()]);
}
const main = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const [command, a, b, c] = main ? process.argv.slice(2) : [];
if (command === "keygen") {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  mkdirSync(a, { recursive: true });
  writeFileSync(join(a, "key.pem"), pair.privateKey, { flag: "wx", mode: 0o600 });
  writeFileSync(join(a, "key.pub.pem"), pair.publicKey, { flag: "wx" });
} else if (command === "seal") writeFileSync(c, seal(readFileSync(a), readFileSync(b)));
else if (command === "open") writeFileSync(c, open(readFileSync(a), readFileSync(b)));
