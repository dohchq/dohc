import { createHash, X509Certificate } from "node:crypto";
import { mintTestCertificate } from "../src/testing/device-control/localhostTls.js";

/** A fresh one-day test certificate and the SPKI pin Chromium accepts it by. */
export async function testCertificate(commonName: string, dnsNames: readonly string[]) {
  const { certificate: cert, key } = await mintTestCertificate(
    commonName,
    dnsNames.map((value) => ({ type: "dns", value })),
    1,
  );
  const { publicKey } = new X509Certificate(cert);
  const spki = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");
  return { tls: { cert, key }, spki };
}
