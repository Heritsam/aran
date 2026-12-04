export interface CombinedAbortSignal {
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  readonly cleanup: () => void;
}

export function combineAbortSignals(options: {
  readonly external?: AbortSignal;
  readonly timeoutMs?: number;
  readonly timeoutReason?: string;
}): CombinedAbortSignal {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    controller.abort(options.external?.reason ?? new Error("Aborted"));
  };

  if (options.external) {
    if (options.external.aborted) {
      controller.abort(options.external.reason ?? new Error("Aborted"));
    } else {
      options.external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const { timeoutMs } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new Error(
          options.timeoutReason ?? `Operation timed out after ${Math.round(timeoutMs / 1000)}s`,
        ),
      );
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      options.external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export async function runWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
