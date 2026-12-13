export class SubprocessSemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (reason?: unknown) => void;
    cleanup: () => void;
  }> = [];

  constructor(private readonly maxConcurrency: number) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError('maxConcurrency must be a positive integer');
    }
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.maxConcurrency) {
      this.active++;
      return this.makeRelease();
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const entry = {
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(entry);
    });

    this.active++;
    return this.makeRelease();
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) {
        next.cleanup();
        next.resolve();
      }
    };
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      release();
    }
  }
}

function configuredPythonLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.GRAPHIFY_MAX_CONCURRENCY ?? 2);
  if (!Number.isFinite(raw)) return 2;
  return Math.max(1, Math.min(8, Math.floor(raw)));
}

/** Shared cap across all local Python Graphify & AST audit subprocesses to bound VPS RAM usage. */
export const pythonSubprocessSemaphore = new SubprocessSemaphore(configuredPythonLimit());
