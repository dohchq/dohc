export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    // Hermes spreads a typed array one element at a time; apply reads it directly.
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(at, at + 0x8000) as unknown as number[],
    );
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  return bytes;
}
