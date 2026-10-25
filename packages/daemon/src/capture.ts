// Single-worker capture queue. A session queued twice before its turn runs once, with the newest job body.
import type { InboxItem, InboxStore } from "@hifz/core";
import type { CaptureJob } from "./types.ts";

export class CaptureQueue {
  private pending = new Map<string, CaptureJob>();
  private running: Promise<void> | null = null;
  errors: { job: CaptureJob; error: string; at: number }[] = [];

  constructor(private fn: (job: CaptureJob) => Promise<void>, private inbox: InboxStore, private onAdded: (items: InboxItem[]) => void) {}

  push(job: CaptureJob): boolean {
    const k = `${job.agent}:${job.sessionId}`;
    const fresh = !this.pending.has(k);
    this.pending.set(k, job);
    this.running ??= this.drain();
    return fresh;
  }

  get size() { return this.pending.size; }
  idle(): Promise<void> { return this.running ?? Promise.resolve(); }

  private async drain() {
    try {
      while (this.pending.size) {
        const [k, job] = this.pending.entries().next().value!;
        this.pending.delete(k);
        const before = new Set(this.inbox.list().map((i) => i.id));
        try { await this.fn(job); } catch (e: any) {
          this.errors.push({ job, error: String(e?.message ?? e), at: Date.now() });
          if (this.errors.length > 50) this.errors.shift();
        }
        const added = this.inbox.list().filter((i) => !before.has(i.id));
        if (added.length) this.onAdded(added);
      }
    } finally { this.running = null; }
  }
}
