export function chunkRequests<T>(requests: readonly T[], maxSize = 20): T[][] {
  if (!Number.isInteger(maxSize) || maxSize < 1) throw new RangeError('maxSize must be positive');
  const batches: T[][] = [];
  for (let offset = 0; offset < requests.length; offset += maxSize) {
    batches.push([...requests.slice(offset, offset + maxSize)]);
  }
  return batches;
}

export async function runBatches<T, R>(
  requests: readonly T[],
  handler: (batch: T[]) => Promise<R[]>,
  maxSize = 20,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = [];
  for (const batch of chunkRequests(requests, maxSize)) {
    try {
      const values = await handler(batch);
      results.push(...values.map((value) => ({ status: 'fulfilled', value } as const)));
    } catch (reason) {
      results.push(...batch.map(() => ({ status: 'rejected', reason } as const)));
    }
  }
  return results;
}
