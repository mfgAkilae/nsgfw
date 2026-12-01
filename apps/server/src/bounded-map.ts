/** Maps items in order with at most `limit` calls in flight. After a failure
 * no further call starts; once the started calls settle, the failure of the
 * earliest item is thrown. */
export async function boundedMap<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const errors = new Map<number, unknown>();
  let next = 0;
  const worker = async () => {
    while (!errors.size && next < items.length) {
      const index = next++;
      try {
        results[index] = await map(items[index] as T);
      } catch (error) {
        errors.set(index, error);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  if (errors.size) throw errors.get(Math.min(...errors.keys()));
  return results;
}
