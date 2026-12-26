// Close in order even if an earlier resource failed, then report every failure.
export async function closeProof(message: string, steps: (() => unknown)[]) {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, message);
}
