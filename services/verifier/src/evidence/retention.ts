/** Idempotent evidence retention sweeper. Deletes only raw evidence blobs; verdict envelopes live elsewhere. */
export interface EvidenceBlob {
  key: string;
  createdAt: number | string | Date;
}

export interface EvidenceStore {
  listEvidence(): Promise<EvidenceBlob[]>;
  deleteEvidence(key: string): Promise<void>;
}

export interface RetentionSummary {
  scanned: number;
  deleted: number;
  retained: number;
  errors: { key: string; message: string }[];
}

export interface RetentionOptions {
  retentionDays?: number;
  now?: number | Date;
  dryRun?: boolean;
}

function toMs(value: number | string | Date): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error("invalid evidence timestamp");
  return ms;
}

/** Deletes blobs older than retentionDays. A blob exactly on the cutoff is retained. */
export async function sweepEvidenceRetention(store: EvidenceStore, options: RetentionOptions = {}): Promise<RetentionSummary> {
  const rawDays = options.retentionDays ?? Number(process.env.EVIDENCE_RETENTION_DAYS ?? 30);
  if (!Number.isFinite(rawDays) || rawDays <= 0) throw new RangeError("retentionDays must be a positive number");
  const nowMs = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now());
  const cutoff = nowMs - rawDays * 24 * 60 * 60 * 1000;
  const blobs = await store.listEvidence();
  const summary: RetentionSummary = { scanned: blobs.length, deleted: 0, retained: 0, errors: [] };
  for (const blob of blobs) {
    let createdMs: number;
    try {
      createdMs = toMs(blob.createdAt);
    } catch (err) {
      summary.errors.push({ key: blob.key, message: (err as Error).message });
      continue;
    }
    if (createdMs >= cutoff) {
      summary.retained++;
      continue;
    }
    if (options.dryRun) {
      summary.deleted++;
      continue;
    }
    try {
      await store.deleteEvidence(blob.key);
      summary.deleted++;
    } catch (err) {
      summary.errors.push({ key: blob.key, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return summary;
}
