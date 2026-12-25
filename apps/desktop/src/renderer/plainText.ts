/** A name to show as it is stored. It can hold a mark that shows the text after it backwards. */
export const plain = (text: string): string => text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "\uFFFD");
