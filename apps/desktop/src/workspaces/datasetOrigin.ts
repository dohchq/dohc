/** A Collection's stored origin is a bare origin. Its configured relay URL may include a path. */
export function datasetOrigin(
  value: string,
  message = "Choose a configured sharing server.",
): string {
  const url = new URL(value);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(message);
  return url.origin;
}
