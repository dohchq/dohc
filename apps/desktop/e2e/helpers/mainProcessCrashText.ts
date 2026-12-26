export function mainProcessLogLines(record: (line: string) => void) {
  let remainder = "";
  return {
    chunk(text: string) {
      const lines = (remainder + text).split("\n");
      remainder = lines.pop()!;
      for (const line of lines) record(line + "\n");
    },
    end() {
      if (remainder) record(remainder);
      remainder = "";
    },
  };
}
