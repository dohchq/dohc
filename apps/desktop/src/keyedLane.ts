// Calls queue without coalescing; different keys stay concurrent.
export async function runInKeyedLane<T, Key = string>(
  lanes: Map<Key, Promise<void>>,
  key: Key,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = lanes.get(key) ?? Promise.resolve();
  const { promise: current, resolve: release } = Promise.withResolvers<void>();
  const queued = previous.then(() => current);
  lanes.set(key, queued);

  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (lanes.get(key) === queued) lanes.delete(key);
  }
}
