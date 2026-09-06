(() => {
  class InferenceQueue {
    constructor({ run, onResult, onError, onChange, limit = 5 }) { Object.assign(this, { run, onResult, onError, onChange, limit }); this.waiting = []; this.active = null; this.version = 0; }
    get size() { return this.waiting.length + (this.active ? 1 : 0); }
    add(job) {
      if (this.size >= this.limit) return false;
      this.waiting.push({ ...job, version: this.version }); this.onChange?.(this.size); this.pump(); return true;
    }
    cancel() { this.version++; this.waiting = []; this.active?.controller.abort(); this.onChange?.(this.size); }
    async pump() {
      if (this.active || !this.waiting.length) return;
      const job = this.waiting.shift(); const controller = new AbortController(); this.active = { controller };
      try {
        const result = await this.run(job, controller.signal);
        if (job.version === this.version) await this.onResult(result, job);
      } catch (error) { if (job.version === this.version && error.name !== 'AbortError') this.onError(error, job); }
      finally { this.active = null; this.onChange?.(this.size); this.pump(); }
    }
  }
  globalThis.LiveInferenceQueue = InferenceQueue;
})();
