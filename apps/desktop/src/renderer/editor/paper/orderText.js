// Inlined unchanged in the offline HTML and also used to verify the download.
// Only the salt leaves the set id. Bind the check to what the browser actually
// read as well as the order, so transposed numbers or damaged HTML fail closed.
// Anyone with the HTML can still propose a different order for review.
/**
 * @param {string} format
 * @param {string} setId
 * @param {string[]} words
 * @param {number[]} order
 */
export async function orderText(format, setId, words, order) {
  const bytes = new TextEncoder().encode(JSON.stringify([format, setId, words, order]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const check = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return format + " " + setId.slice(0, 32) + "." + check + "\n" + order.join(" ");
}
