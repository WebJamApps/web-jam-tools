/**
 * Shared bounded post-write read-back verification for GitHub REST reads.
 *
 * GitHub's REST read side can lag briefly behind completed GraphQL mutations,
 * returning HTTP 200 with the prior value on an immediate read. `verifyReadBack`
 * retries stale valid reads up to `maxAttempts` (default 3) spaced `delayMs`
 * apart (default 2000ms), while failing closed immediately without mismatch
 * sleeps when a read fails to execute or returns malformed data.
 */

export const DEFAULT_READBACK_MAX_ATTEMPTS = 3;
export const DEFAULT_READBACK_DELAY_MS = 2000;

export type ReadBackFailureKind = "unreadable" | "mismatch";

/** Structured error thrown when bounded read-back verification fails. */
export class ReadBackError extends Error {
  readonly kind: ReadBackFailureKind;
  readonly attempts: number;

  constructor(
    kind: ReadBackFailureKind,
    attempts: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ReadBackError";
    this.kind = kind;
    this.attempts = attempts;
  }
}

export interface VerifyReadBackOptions<T> {
  /**
   * Perform one read-back and parse it into `T`. Any thrown error (subprocess
   * failure, non-zero exit after `runWithRetry`, JSON parse error, or invalid
   * payload shape) fails closed immediately with no mismatch-lag retries.
   */
  read: () => Promise<T>;
  /** Return `true` when `observed` matches the expected post-write state. */
  matches: (observed: T) => boolean;
  /** Error message when `read` fails or returns malformed data. */
  unreadableMessage: string | ((error: unknown) => string);
  /** Error message when all attempts return valid payloads that still disagree. */
  mismatchMessage: (lastObserved: T, attempts: number) => string;
  /** Total read attempts including the immediate initial read. Default 3. */
  maxAttempts?: number;
  /** Delay in ms between stale-mismatch reads. Default 2000. */
  delayMs?: number;
  /** Injectable sleep used by unit tests to avoid real waits. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ReadBackResult<T> {
  value: T;
  attempts: number;
}

/**
 * Verify a post-write GitHub state with bounded retries for consistency lag.
 *
 * Attempt 1 runs immediately. Valid mismatches sleep `delayMs` and retry up
 * to `maxAttempts` total reads. Any unreadable or malformed read fails closed
 * immediately without further retries or mismatch-lag sleeps.
 */
export async function verifyReadBack<T>(
  options: VerifyReadBackOptions<T>,
): Promise<ReadBackResult<T>> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_READBACK_MAX_ATTEMPTS;
  const delayMs = options.delayMs ?? DEFAULT_READBACK_DELAY_MS;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("maxAttempts must be a positive integer");
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error("delayMs must be a non-negative number");
  }
  const sleep = options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastObserved!: T;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let observed: T;
    try {
      observed = await options.read();
    } catch (error) {
      const message = typeof options.unreadableMessage === "function"
        ? options.unreadableMessage(error)
        : options.unreadableMessage;
      throw new ReadBackError("unreadable", attempt, message, { cause: error });
    }

    if (options.matches(observed)) {
      return { value: observed, attempts: attempt };
    }

    lastObserved = observed;
    if (attempt < maxAttempts) {
      await sleep(delayMs);
    }
  }

  throw new ReadBackError(
    "mismatch",
    maxAttempts,
    options.mismatchMessage(lastObserved, maxAttempts),
  );
}
