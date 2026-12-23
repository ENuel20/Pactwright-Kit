/**
 * SQLite-backed verdict store using Node's built-in `node:sqlite` (Node >= 24).
 *
 * Enforces the same unique `(pact_id, milestone)` idempotency rule as
 * `PostgresVerdictStore`: one envelope per pact and milestone, with lookups by
 * envelope `sha256`. Envelopes are stored as the exact JSON text that was signed.
 * No table is created or read unless the database opened cleanly; malformed
 * inputs and corrupt rows fail closed instead of returning a partial verdict.
 */
import { DatabaseSync } from "node:sqlite";
import { DuplicateVerdictError, type VerdictStore } from "./store.ts";
import type { VerdictEnvelope } from "./types.ts";

const SHA256 = /^[0-9a-f]{64}$/;
const DEFAULT_TIMEOUT_MS = 5_000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS verifier_envelopes (
    pact_id    text NOT NULL,
    milestone  text NOT NULL,
    sha256     text NOT NULL,
    envelope   text NOT NULL,
    created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (pact_id, milestone)
  );
  CREATE INDEX IF NOT EXISTS verifier_envelopes_sha256
    ON verifier_envelopes (sha256);
`;

interface EnvelopeRow {
  envelope: unknown;
  sha256?: unknown;
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function validSha256(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new TypeError("sha256 must be 64 lowercase hexadecimal characters");
  }
  return value;
}

function validLocation(location: unknown): string {
  if (typeof location !== "string" || location.trim().length === 0 || location.includes("\0")) {
    throw new TypeError("sqlite database location must be a non-empty path or ':memory:'");
  }
  return location;
}

export class SqliteVerdictStore implements VerdictStore {
  private readonly db: DatabaseSync;
  private closed = false;

  /** Opens (or creates) a SQLite store. Use `:memory:` for local tests only. */
  constructor(location = ":memory:", options: { timeoutMs?: number } = {}) {
    const path = validLocation(location);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
      throw new RangeError("timeoutMs must be a non-negative safe integer");
    }
    const db = new DatabaseSync(path, { timeout: timeoutMs });
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(`PRAGMA busy_timeout = ${timeoutMs};`);
      db.exec(SCHEMA);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  /** Connects and creates the table if it does not exist yet, mirroring PostgresVerdictStore.connect. */
  static async connect(location = ":memory:"): Promise<SqliteVerdictStore> {
    return new SqliteVerdictStore(location);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("sqlite verdict store is closed");
  }

  async put(envelope: VerdictEnvelope, sha256: string): Promise<void> {
    this.assertOpen();
    if (typeof envelope !== "object" || envelope === null) {
      throw new TypeError("envelope must be an object");
    }
    const pactId = nonEmpty(envelope.agreementId, "envelope.agreementId");
    const milestone = nonEmpty(envelope.milestoneId, "envelope.milestoneId");
    const hash = validSha256(sha256);
    let text: string;
    try {
      const serialized = JSON.stringify(envelope);
      if (typeof serialized !== "string") throw new TypeError("envelope is not serializable as JSON");
      text = serialized;
    } catch (error) {
      throw new TypeError(`envelope is not serializable as JSON: ${(error as Error).message}`, { cause: error });
    }

    const inserted = this.db
      .prepare(
        `INSERT INTO verifier_envelopes (pact_id, milestone, sha256, envelope)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (pact_id, milestone) DO NOTHING`,
      )
      .run(pactId, milestone, hash, text);
    if (Number(inserted.changes) === 1) return;

    const existing = await this.find(pactId, milestone);
    if (existing === undefined) {
      throw new Error(`sqlite verdict store conflict for pact ${pactId} milestone ${milestone} has no existing row`);
    }
    throw new DuplicateVerdictError(pactId, milestone, existing);
  }

  async get(sha256: string): Promise<VerdictEnvelope | undefined> {
    this.assertOpen();
    const hash = validSha256(sha256);
    const row = this.db
      .prepare(
        `SELECT envelope FROM verifier_envelopes
         WHERE sha256 = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`,
      )
      .get(hash) as EnvelopeRow | undefined;
    if (!row) return undefined;
    if (typeof row.envelope !== "string") {
      throw new Error(`sqlite verdict store row for sha256 ${hash} has a non-text envelope`);
    }
    const parsed: unknown = JSON.parse(row.envelope);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`sqlite verdict store row for sha256 ${hash} is not an envelope object`);
    }
    return parsed as VerdictEnvelope;
  }

  async find(pactId: string, milestone: string): Promise<string | undefined> {
    this.assertOpen();
    const pact = nonEmpty(pactId, "pactId");
    const step = nonEmpty(milestone, "milestone");
    const row = this.db
      .prepare("SELECT sha256 FROM verifier_envelopes WHERE pact_id = ? AND milestone = ?")
      .get(pact, step) as EnvelopeRow | undefined;
    if (!row) return undefined;
    if (typeof row.sha256 !== "string") {
      throw new Error(`sqlite verdict store row for pact ${pact} milestone ${step} has a non-text sha256`);
    }
    return row.sha256;
  }

  /** Closes the underlying database. Idempotent; further operations fail closed. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
