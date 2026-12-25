/** A name to show as it is stored. It can hold a mark that shows the text after it backwards. */
export const plain = (text: string): string => text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "\uFFFD");

/** Formatted JSON to show as it is: a mark no one could see shows as its escape, which JSON reads the same. */
export const plainJson = (json: string): string =>
  json.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (mark) =>
    mark === "\n"
      ? mark
      : Array.from(
          { length: mark.length },
          (_, unit) => `\\u${mark.charCodeAt(unit).toString(16).padStart(4, "0")}`,
        ).join(""),
  );
