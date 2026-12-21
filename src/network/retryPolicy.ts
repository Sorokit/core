export type RetryStrategy = 'fixed' | 'linear' | 'exponential';

export interface RetryPolicy {
  maxAttempts: number;
  delayMs(attempt: number): number;
  shouldRetry(error: unknown, attempt: number): boolean;
}

export function createRetryPolicy(
  strategy: RetryStrategy = 'exponential',
  maxAttempts = 3,
  baseDelayMs = 100,
): RetryPolicy {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || baseDelayMs < 0) {
    throw new RangeError('invalid retry policy limits');
  }
  return {
    maxAttempts,
    delayMs: (attempt) => {
      const multiplier = strategy === 'fixed' ? 1 : strategy === 'linear' ? attempt : 2 ** Math.max(0, attempt - 1);
      return baseDelayMs * multiplier;
    },
    shouldRetry: (_error, attempt) => attempt < maxAttempts,
  };
}
