import { getDb } from './index';
import type { Job, JobStatus, NewJob, ProviderName } from '../../shared/ipc-types';

// cost_usd is intentionally excluded here: a new job always starts with no
// recorded spend (the column defaults to NULL) and is only ever moved via the
// accumulating updateJobCost() below — never set at creation time.
export function createJob(job: NewJob): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO jobs (id, title, created_at, audio_path, duration_s, provider, model, language, status, error_msg, chunk_count, speaker_hint)
    VALUES (@id, @title, @created_at, @audio_path, @duration_s, @provider, @model, @language, @status, @error_msg, @chunk_count, @speaker_hint)
  `).run({ speaker_hint: null, ...job });
}

/**
 * Remembers (or forgets, with null) the provider's own id for this job. A different id is a
 * new, separately billed submission, so the length recorded with the previous one goes too:
 * startJob() reads a recorded length as "this submission's cost is already counted".
 */
export function setProviderJobId(id: string, providerJobId: string | null): void {
  getDb().prepare(`
    UPDATE jobs SET provider_job_id = @providerJobId,
      duration_s = CASE WHEN provider_job_id IS @providerJobId THEN duration_s ELSE NULL END
    WHERE id = @id
  `).run({ id, providerJobId });
}

/** Puts a failed job back to pending. Turn ids are derived from the job id, so leftovers would collide. */
export function resetJobForRetry(id: string, provider: ProviderName): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM transcript_turns WHERE job_id = ?').run(id);
    db.prepare("UPDATE jobs SET status = 'pending', error_msg = NULL, provider = @provider WHERE id = @id")
      .run({ id, provider });
  })();
}

export function updateJobStatus(
  id: string,
  status: JobStatus,
  error_msg: string | null = null,
  duration_s?: number
): void {
  const db = getDb();
  if (duration_s !== undefined) {
    db.prepare('UPDATE jobs SET status = @status, error_msg = @error_msg, duration_s = @duration_s WHERE id = @id')
      .run({ id, status, error_msg, duration_s });
  } else {
    db.prepare('UPDATE jobs SET status = @status, error_msg = @error_msg WHERE id = @id')
      .run({ id, status, error_msg });
  }
}

export function getJob(id: string): Job | null {
  const db = getDb();
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Job | null;
}

export function listJobs(): Job[] {
  const db = getDb();
  return db.prepare('SELECT * FROM jobs ORDER BY created_at DESC').all() as Job[];
}

export function deleteJob(id: string): void {
  const db = getDb();
  // Cascade deletes transcript_turns and speaker_mappings via FK constraint
  db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
}

export function updateJobTitle(id: string, title: string): void {
  const db = getDb();
  db.prepare('UPDATE jobs SET title = @title WHERE id = @id').run({ title, id });
}

// Accumulates rather than overwrites: a regenerated compte-rendu (or a later
// transcription chunk) is genuinely additional spend on the same job.
export function updateJobCost(id: string, incrementUsd: number): void {
  const db = getDb();
  db.prepare('UPDATE jobs SET cost_usd = COALESCE(cost_usd, 0) + @increment WHERE id = @id')
    .run({ id, increment: incrementUsd });
}
