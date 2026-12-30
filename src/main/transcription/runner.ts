import * as path from 'path';
import * as fs from 'fs';
import log from 'electron-log';
import { BrowserWindow } from 'electron';
import { getProvider } from '../providers/index';
import { chunkAudio } from '../chunker/index';
import { createJob, getJob, resetJobForRetry, setProviderJobId, updateJobStatus, updateJobCost } from '../db/jobs';
import { saveTranscript } from '../db/transcript';
import { getPreference } from '../settings/store';
import { calculateTranscriptionCost } from '../pricing/calculate';
import { classifyTranscriptionError } from '../../shared/ipc-types';
import type {
  ProviderName, TranscriptTurn, SpeakerCountHint, TranscriptionProgress, TranscriptionErrorCode,
} from '../../shared/ipc-types';

/** One active job at a time. */
let _activeJobId: string | null = null;
let _abortController: AbortController | null = null;

export function getActiveJobId(): string | null { return _activeJobId; }

const MIN_JOB_TIMEOUT_MS = 90 * 60 * 1000;
/** Recordings are 128 kbps MP3: 16,000 bytes per second of audio. */
const RECORDING_BYTES_PER_SECOND = 16_000;
/** A job may take this many times the audio's length before it is considered stuck. */
const TIMEOUT_AUDIO_MULTIPLE = 1.5;

/**
 * The job's overall deadline. The flat 90 minutes it used to be sits under the length of
 * a long meeting: a 4-hour recording would be aborted partway through no matter how
 * healthy the provider was. Audio length is estimated from the file size at the
 * recorder's bitrate; for other formats that overestimates (WAV is ~5x larger per second),
 * which only makes the deadline more generous, never tighter than 90 minutes.
 */
export function computeJobTimeoutMs(fileBytes: number): number {
  const estimatedAudioMs = (fileBytes / RECORDING_BYTES_PER_SECOND) * 1000;
  return Math.max(MIN_JOB_TIMEOUT_MS, Math.round(estimatedAudioMs * TIMEOUT_AUDIO_MULTIPLE));
}

export function cancelJob(): void {
  _abortController?.abort();
}

export interface StartJobOptions {
  jobId: string;
  title: string;
  audioPath: string;
  provider: ProviderName;
  model: string;
  language: 'fr' | 'en' | 'auto';
  durationS?: number;
  speakerCountHint?: SpeakerCountHint;
  /** The provider's id from an earlier attempt, to collect instead of submitting again. */
  resumeId?: string;
  /** The result behind resumeId already reached this job once, and its cost with it. */
  costCounted?: boolean;
  /** The History row already exists and is reused. */
  isRetry?: boolean;
}

/**
 * Runs a failed job again in its own History row. A job already submitted goes back to the
 * provider that holds it; otherwise the current default provider is used, so switching
 * provider in Settings is a way out of a failure.
 */
export async function retryJob(jobId: string): Promise<void> {
  const job = getJob(jobId);
  if (!job || job.status !== 'failed') throw new Error('Only a failed job can be retried');
  if (!fs.existsSync(job.audio_path)) throw new Error('audio_missing');
  let speakerCountHint: SpeakerCountHint | undefined;
  try { speakerCountHint = job.speaker_hint ? JSON.parse(job.speaker_hint) as SpeakerCountHint : undefined; }
  catch { /* unreadable: let the provider count */ }
  await startJob({
    jobId,
    title: job.title,
    audioPath: job.audio_path,
    provider: job.provider_job_id ? job.provider : getPreference('defaultProvider'),
    model: job.model,
    language: job.language,
    speakerCountHint,
    resumeId: job.provider_job_id ?? undefined,
    costCounted: job.provider_job_id !== null && job.duration_s !== null,
    isRetry: true,
  });
}

export async function startJob(opts: StartJobOptions): Promise<void> {
  if (_activeJobId !== null) throw new Error(`Job ${_activeJobId} is already running`);

  const {
    jobId, title, audioPath, provider, model, language, speakerCountHint,
  } = opts;
  // Mutable: real callers (UploadView, RecordView) never pass durationS today, so this
  // starts undefined and is populated below from a single-shot provider's own reported
  // duration (cr.usage.kind === 'duration') the moment it's known — fixing the
  // previously-always-null jobs.duration_s display.
  let durationS = opts.durationS;

  _activeJobId = jobId;
  _abortController = new AbortController();
  const { signal } = _abortController;

  // Deadline and cancel share one abort signal; only this tells them apart afterwards.
  let timedOut = false;

  // Global timeout: 90 minutes, or longer for a long recording (see computeJobTimeoutMs).
  let fileBytes = 0;
  try { fileBytes = fs.statSync(audioPath).size; } catch { /* unreadable: the chunker will report it */ }
  const timeoutMs = computeJobTimeoutMs(fileBytes);
  const jobTimeout = setTimeout(() => {
    log.warn(`Job ${jobId} exceeded ${Math.round(timeoutMs / 60000)}-minute timeout, aborting`);
    timedOut = true;
    _abortController?.abort();
  }, timeoutMs);

  const sendProgress = (progress: Omit<TranscriptionProgress, 'jobId'>) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win && !win.isDestroyed()) {
      win.webContents.send('transcription:progress', { jobId, ...progress });
    }
  };

  const finishEarly = (code: TranscriptionErrorCode) => {
    // Sent even if the row cannot be written: the window must not wait forever.
    try { updateJobStatus(jobId, 'failed', code); }
    catch (dbError) { log.error(`Job ${jobId}: could not record the failure: ${dbError}`); }
    if (code === 'timeout' && opts.resumeId) {
      // Waited out twice: it is stuck at the provider. Let the next retry start afresh.
      try { setProviderJobId(jobId, null); } catch { /* the next retry just waits again */ }
    }
    sendProgress(code === 'cancelled' ? { stage: 'cancelled' } : { stage: 'failed', errorCode: code });
  };

  const tempChunkPaths: string[] = [];

  try {
    if (opts.isRetry) {
      resetJobForRetry(jobId, provider);
    } else {
      createJob({
        id: jobId,
        title: title || `Recording ${new Date().toLocaleString()}`,
        created_at: Date.now(),
        audio_path: audioPath,
        duration_s: durationS ?? null,
        provider,
        model,
        language,
        status: 'pending',
        error_msg: null,
        chunk_count: 1,
        speaker_hint: speakerCountHint ? JSON.stringify(speakerCountHint) : null,
      });
    }
    updateJobStatus(jobId, 'uploading');
    sendProgress({ stage: 'preparing' });

    // Chunk the audio for providers that require it.
    // Chunks go under recordingsFolder/.chunks/<jobId>/ to pass path confinement check.
    const recordingsFolder = getPreference('recordingsFolder');
    const rates = getPreference('pricingRates');
    const chunkOutputDir = path.join(recordingsFolder, '.chunks', jobId);
    const chunkResult = await chunkAudio(audioPath, provider, chunkOutputDir);

    // Track temp files for cleanup (excludes the original audioPath)
    tempChunkPaths.push(
      ...chunkResult.paths.filter(p => p !== audioPath)
    );

    updateJobStatus(jobId, 'transcribing');

    // Get provider adapter
    const providerAdapter = getProvider(provider);

    // Transcribe each chunk
    const allTurns: TranscriptTurn[] = [];
    const chunkDurationMs = chunkResult.chunkDurationMs;
    // Starts undefined (not 0): a progress payload sent before any chunk carries usage
    // must omit costUsd entirely, never send a computed $0 — see costUsd in
    // renderer/hooks/useTranscriptionJob.ts.
    let runningCostUsd: number | undefined;
    // Fetching a finished job again is free, so its cost must not be added twice.
    let costCounted = opts.costCounted ?? false;

    // Multi-chunk jobs (openai, google) need chunk-prefixed speaker labels so
    // that Speaker 0 from chunk 0 and Speaker 0 from chunk 1 are distinct keys
    // in speaker_mappings. Single-chunk providers (assemblyai, elevenlabs) skip
    // the prefix to keep labels clean.
    const needsChunkPrefix = chunkResult.paths.length > 1;

    for (let i = 0; i < chunkResult.paths.length; i++) {
      if (signal.aborted) break;
      const chunkPath = chunkResult.paths[i];
      const position = { part: i + 1, parts: chunkResult.paths.length };

      const chunkResults = await providerAdapter.transcribeFile(
        chunkPath,
        {
          language, diarize: true, speakerCountHint, jobId,
          resumeId: opts.resumeId,
          onRemoteJob: (remoteId) => {
            costCounted = false; // submitted again: a new charge
            // Losing the id only costs the ability to resume; it must not cost the job.
            try { setProviderJobId(jobId, remoteId); }
            catch (idError) { log.warn(`Job ${jobId}: could not store the provider job id: ${idError}`); }
          },
        },
        (stage) => sendProgress({ stage, ...position }),
        signal
      );

      // Apply chunk timestamp offset and flatten turns
      const offsetMs = chunkDurationMs === Infinity ? 0 : i * chunkDurationMs;
      for (const cr of chunkResults) {
        for (const turn of cr.turns) {
          // Apply 'Chunk N \u2013 ' prefix (EN-DASH) for multi-chunk providers so that
          // speaker_mappings keys are globally unique across chunks.
          const speakerLabel = needsChunkPrefix
            ? `Chunk ${i} \u2013 ${turn.speakerLabel}`
            : turn.speakerLabel;
          allTurns.push({
            id: `${jobId}-${i}-${allTurns.length}`, // Format: jobId-chunkIndex-turnIndex
            job_id: jobId,
            chunk_index: i,
            speaker_label: speakerLabel,
            start_ms: turn.startMs + offsetMs,
            end_ms: turn.endMs + offsetMs,
            text: turn.text,
            original_text: turn.text,
          });
        }

        // Cost/duration bookkeeping is isolated from turn-processing above: a DB
        // error here (e.g. SQLITE_BUSY) must never discard already-fetched,
        // already-paid-for turns or fail the whole job — cost tracking is
        // secondary to turn-saving. Split into two independent blocks (rather
        // than one shared try/catch) so a DB failure in either one can never
        // suppress the other's work.
        //
        // usage.kind === 'duration' (not a provider-name check) is what excludes
        // OpenAI/Google (always 'tokens') from ever overwriting duration_s with a
        // partial-chunk value; durationS === undefined keeps this write-once should
        // a single-shot provider's response ever carry more than one usage-bearing
        // result. This only correctly reflects the *total* job duration because
        // today's duration-billed providers (AssemblyAI, ElevenLabs) never produce
        // more than one chunk; if a duration-billed provider is ever chunked in the
        // future, this would need to sum across chunks instead of recording only
        // the first chunk's seconds.
        if (cr.usage?.kind === 'duration' && durationS === undefined) {
          // Plain, synchronous, DB-independent assignment — captured before the
          // DB write below (and before the separate cost-bookkeeping block) so a
          // failure in either DB write can never also silently discard this.
          durationS = cr.usage.seconds;
          try {
            updateJobStatus(jobId, 'transcribing', null, durationS);
          } catch (durationError) {
            log.warn(`Job ${jobId}: chunk ${i} duration write failed, continuing without it: ${durationError}`);
          }
        }

        if (cr.usage) {
          try {
            const increment = calculateTranscriptionCost(provider, cr.usage, rates);
            if (increment === null) {
              // A kind mismatch: the provider's response didn't carry the field
              // this provider bills on. Cost is genuinely unknown here — never
              // fall back to a fabricated 0, and never touch cost_usd/runningCostUsd.
              log.warn(`Job ${jobId}: chunk ${i} usage.kind ('${cr.usage.kind}') doesn't match what ${provider} bills on — cost unknown, skipping cost update`);
            } else {
              if (!costCounted) updateJobCost(jobId, increment);
              runningCostUsd = (runningCostUsd ?? 0) + increment;
            }
          } catch (costError) {
            log.warn(`Job ${jobId}: chunk ${i} cost bookkeeping failed, continuing without it: ${costError}`);
          }
        }
        sendProgress({ stage: 'transcribing', ...position, costUsd: runningCostUsd });
      }
    }

    if (signal.aborted) {
      finishEarly(timedOut ? 'timeout' : 'cancelled');
      return;
    }

    // Save transcript and update status
    saveTranscript(allTurns);
    updateJobStatus(jobId, 'done', null, durationS);
    sendProgress({ stage: 'done' });
    log.info(`Job ${jobId} completed: ${allTurns.length} turns`);

  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log.error(`Job ${jobId} failed:`, errMsg);
    // An aborted request rejects with whatever fetch makes of it, so the signal decides.
    finishEarly(signal.aborted ? (timedOut ? 'timeout' : 'cancelled') : classifyTranscriptionError(errMsg));
    throw err;
  } finally {
    // Cleanup temp chunk files
    for (const p of tempChunkPaths) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
    // Also try to remove the temp dir
    try {
      const recordingsFolder = getPreference('recordingsFolder');
      const chunkDir = path.join(recordingsFolder, '.chunks', jobId);
      try {
        fs.rmSync(chunkDir, { recursive: true, force: true });
      } catch (e) {
        log.warn(`Failed to remove temp chunk dir ${chunkDir}:`, e);
      }
    } catch { /* ignore if recordingsFolder unavailable */ }

    clearTimeout(jobTimeout);
    _activeJobId = null;
    _abortController = null;
  }
}
