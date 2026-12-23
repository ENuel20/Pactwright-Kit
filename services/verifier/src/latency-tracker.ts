/**
 * Bounded latency histograms per condition kind (ROADMAP V-11).
 *
 * Each kind keeps at most `capacity` samples in a ring buffer, so memory use is O(1) per kind
 * regardless of traffic. Percentiles are computed from a sorted copy of the buffer and are
 * `null` when no samples exist, never `0` masquerading as a real 0 ms reading.
 */
export interface LatencySnapshot {
  count: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  maxMs: number | null;
}

export class LatencyTracker {
  private readonly capacity: number;
  private readonly buffers = new Map<string, { samples: number[]; next: number }>();

  constructor(capacity = 1024) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new RangeError("capacity must be a positive integer");
    this.capacity = capacity;
  }

  record(kind: string, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("latency must be a finite non-negative number");
    let entry = this.buffers.get(kind);
    if (!entry) {
      entry = { samples: [], next: 0 };
      this.buffers.set(kind, entry);
    }
    if (entry.samples.length < this.capacity) {
      entry.samples.push(ms);
    } else {
      entry.samples[entry.next] = ms;
      entry.next = (entry.next + 1) % this.capacity;
    }
  }

  snapshotFor(kind: string): LatencySnapshot {
    const samples = this.buffers.get(kind)?.samples;
    if (!samples || samples.length === 0) {
      return { count: 0, p50: null, p95: null, p99: null, maxMs: null };
    }
    const sorted = [...samples].sort((a, b) => a - b);
    return {
      count: sorted.length,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      maxMs: sorted[sorted.length - 1] ?? null,
    };
  }

  snapshot(): Record<string, LatencySnapshot> {
    const out: Record<string, LatencySnapshot> = {};
    for (const kind of [...this.buffers.keys()].sort()) out[kind] = this.snapshotFor(kind);
    return out;
  }

  reset(): void {
    this.buffers.clear();
  }
}

function percentile(sorted: number[], p: number): number {
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

export const defaultLatencyTracker = new LatencyTracker();
