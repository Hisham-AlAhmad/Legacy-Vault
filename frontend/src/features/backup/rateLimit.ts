/**
 * Waiting out the general API limit (docs/05_Security_Architecture.md §7). A backup reads
 * or writes the whole vault, so it can meet `429`. A refused request did nothing, which is
 * why repeating it is safe for writes too.
 */
import { ApiRequestError } from '../../lib/api/client';

export const RATE_LIMIT_WAIT_MS = 15_000;
const ATTEMPTS = 8;

export async function withRateLimitRetry<T>(
  run: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof ApiRequestError) || error.status !== 429 || attempt >= ATTEMPTS) {
        throw error;
      }
      await wait(RATE_LIMIT_WAIT_MS);
    }
  }
}
