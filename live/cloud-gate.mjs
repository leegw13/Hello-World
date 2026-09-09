import { setTimeout as delay } from 'node:timers/promises';

export const sleep = (ms, signal) => delay(ms, undefined, { signal });

// A bounded, process-wide-per-provider queue. No unbounded promise chain or model switching.
export class CloudGate {
  constructor({ intervalMs = 0, limit = 8 } = {}) {
    this.intervalMs = intervalMs; this.limit = limit; this.queue = []; this.running = false; this.lastStart = -Infinity;
    this.shutdown = new AbortController();
  }
  run(work, signal) {
    signal = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.queue.length >= this.limit) { const error = new Error('Cloud queue full; pause before retrying.'); error.status = 429; return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const job = { work, signal, resolve, reject };
      job.abort = () => { const index = this.queue.indexOf(job); if (index >= 0) this.queue.splice(index, 1); reject(signal.reason); };
      signal.addEventListener('abort', job.abort, { once: true });
      this.queue.push(job); void this.drain();
    });
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        try {
          job.signal.throwIfAborted();
          const waitMs = this.intervalMs - (performance.now() - this.lastStart);
          if (waitMs > 0) await sleep(waitMs, job.signal);
          job.signal.throwIfAborted(); this.lastStart = performance.now();
          job.resolve(await job.work(job.signal));
        } catch (error) { job.reject(error); }
        finally { job.signal.removeEventListener('abort', job.abort); }
      }
    } finally { this.running = false; }
  }
  close() { this.shutdown.abort(); }
}
