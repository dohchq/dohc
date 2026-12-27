// Each copy store has its own queue. A failed request rejects for its caller
// but still lets the next request run.
export function createWriteCopyQueue() {
  let pending = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = pending.then(task);
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}
