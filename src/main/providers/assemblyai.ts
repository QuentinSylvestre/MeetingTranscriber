import * as fs from 'fs';
import * as path from 'path';
import type { TranscriptionProvider, TranscriptionOptions, TranscriptChunkResult, SpeakerTurn, ProviderUsage, ProviderStage } from './types';
import log from 'electron-log';

const BASE_URL = 'https://api.assemblyai.com';
export const DEFAULT_POLL_INTERVAL_MS = 5000;
/** How long checks may keep failing before giving up, and at least how many. */
const MAX_OFFLINE_MS = 10 * 60_000;
const MIN_FAILED_POLLS = 10;
const CREATE_TIMEOUT_MS = 60_000;
const POLL_TIMEOUT_MS = 30_000;
const UPLOAD_ATTEMPTS = 3;

interface TranscriptResponse {
  status: string;
  error?: string;
  utterances?: Array<{ speaker: string; start: number; end: number; text: string }>;
  audio_duration?: number;
  speech_model_used?: string;
}

/** Statuses that say "try again", as opposed to "this will never work". */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class AssemblyAIProvider implements TranscriptionProvider {
  name = 'assemblyai';

  constructor(
    private readonly apiKey: string,
    private readonly pollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS
  ) {}

  async transcribeFile(
    filePath: string,
    options: TranscriptionOptions,
    onProgress: (stage: ProviderStage) => void,
    signal: AbortSignal
  ): Promise<TranscriptChunkResult[]> {
    const filename = path.basename(filePath);
    let result: TranscriptResponse | null = null;
    if (options.resumeId) {
      log.info(`AssemblyAI: resuming transcript ${options.resumeId}`);
      onProgress('transcribing');
      result = await this.waitForResult(options.resumeId, onProgress, signal);
      if (!result) {
        // Deleted, or submitted with another account's key: nothing to collect.
        log.warn(`AssemblyAI: transcript ${options.resumeId} is gone, submitting again`);
        options.onRemoteJob?.(null);
      }
    }
    if (!result) {
      const transcriptId = await this.submit(filePath, options, onProgress, signal);
      log.info(`AssemblyAI transcript ID: ${transcriptId}`);
      // Handed over before the first check: from here the job is paid for, and this id is
      // the only way back to it if the connection or the application goes away.
      options.onRemoteJob?.(transcriptId);
      onProgress('transcribing');
      result = await this.waitForResult(transcriptId, onProgress, signal);
      if (!result) throw new Error('AssemblyAI poll failed: HTTP 404');
    }

    if (result.status === 'error') {
      options.onRemoteJob?.(null); // a retry must submit again, not collect the same error
      throw new Error(`AssemblyAI transcription error: ${result.error}`);
    }

    const turns: SpeakerTurn[] = (result.utterances ?? []).map(u => ({
      speakerLabel: `Speaker ${u.speaker}`, // normalize: 'A' -> 'Speaker A'
      startMs: Math.round(u.start),
      endMs: Math.round(u.end),
      text: u.text,
    }));
    // A missing or malformed audio_duration must never silently compute as a $0 cost
    // (see types.ts), so it is reported and left out rather than defaulted.
    let usage: ProviderUsage | undefined;
    if (typeof result.audio_duration === 'number') {
      usage = { kind: 'duration', seconds: result.audio_duration, modelUsed: result.speech_model_used };
    } else {
      log.warn(`AssemblyAI transcribe: no audio_duration field in response (${filename}${options.jobId ? `, job ${options.jobId}` : ''}) — cost will be unknown for this call`);
    }
    return [{ chunkIndex: 0, turns, usage }];
  }

  /** Uploads the audio and creates the transcript. Returns its id. */
  private async submit(
    filePath: string,
    options: TranscriptionOptions,
    onProgress: (stage: ProviderStage) => void,
    signal: AbortSignal
  ): Promise<string> {
    onProgress('uploading');
    const fileBuffer = fs.readFileSync(filePath);
    const fileSizeMb = Math.round(fileBuffer.length / 1024 / 1024);
    if (fileSizeMb > 100) {
      log.warn(`AssemblyAI: loading ${fileSizeMb} MB into memory for upload. Consider streaming for large files in a future version.`);
    }
    const uploadUrl = await this.upload(fileBuffer, onProgress, signal);

    const transcriptBody: Record<string, unknown> = {
      audio_url: uploadUrl,
      // Current flagship, then the model AssemblyAI recommends as fallback. There is no
      // automatic fallback unless one is listed.
      speech_models: ['assemblyai-stt-3-7', 'universal-2'],
      // On by default for the flagship: it would put every "euh" in the transcript.
      disfluencies: false,
      speaker_labels: options.diarize,
      language_code: options.language === 'auto' ? undefined : options.language,
      language_detection: options.language === 'auto',
      // Optional natural-language guidance for improved accuracy on domain-specific content.
      // Example: "French business meeting with technical vocabulary".
      ...(options.prompt != null && options.prompt.trim() !== '' ? { prompt: options.prompt } : {}),
      // Speaker-count hint — mutually exclusive per AssemblyAI's API, never both.
      // AssemblyAI requires speaker_labels: true for either field to take effect,
      // so the hint is only sent when diarization is actually enabled.
      ...(options.diarize && options.speakerCountHint?.mode === 'exact'
        ? { speakers_expected: options.speakerCountHint.count }
        : options.diarize && options.speakerCountHint?.mode === 'range'
        ? {
            speaker_options: {
              min_speakers_expected: options.speakerCountHint.min,
              max_speakers_expected: options.speakerCountHint.max,
            },
          }
        : {}),
    };

    // Not retried: a request whose answer was lost may still have been accepted, and
    // sending it again would pay twice. It has its own timeout instead of the job's signal
    // for the same reason: a cancel must wait for the id, or a retry could not resume.
    if (signal.aborted) throw new Error('Transcription cancelled');
    const createResp = await fetch(`${BASE_URL}/v2/transcript`, {
      method: 'POST',
      headers: { Authorization: this.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(transcriptBody),
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    });
    if (!createResp.ok) {
      const detail = await createResp.text().catch(() => '');
      throw new Error(`AssemblyAI create transcript failed: HTTP ${createResp.status} ${detail.slice(0, 200)}`);
    }
    return ((await createResp.json()) as { id: string }).id;
  }

  /** An upload costs nothing until it is transcribed, so a dropped one is simply sent again. */
  private async upload(
    fileBuffer: Buffer, onProgress: (stage: ProviderStage) => void, signal: AbortSignal
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      let failure: Error;
      try {
        const resp = await fetch(`${BASE_URL}/v2/upload`, {
          method: 'POST',
          headers: { Authorization: this.apiKey, 'Content-Type': 'application/octet-stream' },
          body: fileBuffer as unknown as BodyInit,
          signal,
        });
        if (resp.ok) return ((await resp.json()) as { upload_url: string }).upload_url;
        failure = new Error(`AssemblyAI upload failed: HTTP ${resp.status}`);
        if (!isTransientStatus(resp.status)) throw Object.assign(failure, { permanent: true });
      } catch (err) {
        if (signal.aborted || (err as { permanent?: boolean }).permanent) throw err;
        failure = err as Error;
      }
      if (attempt === UPLOAD_ATTEMPTS) throw failure;
      log.warn(`AssemblyAI: upload attempt ${attempt} failed (${failure.message}), trying again`);
      onProgress('reconnecting');
      await this.pause(signal);
      if (signal.aborted) throw new Error('Transcription cancelled');
      onProgress('uploading');
    }
  }

  /**
   * Checks until the transcript is finished, riding out dropped connections: the work goes
   * on at the provider whether or not we can reach it. Returns null when the provider does
   * not know this transcript.
   */
  private async waitForResult(
    transcriptId: string, onProgress: (stage: ProviderStage) => void, signal: AbortSignal
  ): Promise<TranscriptResponse | null> {
    let failures = 0;
    let offlineSince = 0;
    for (;;) {
      await this.pause(signal);
      if (signal.aborted) throw new Error('Transcription cancelled');
      let failure: Error;
      try {
        const resp = await fetch(`${BASE_URL}/v2/transcript/${transcriptId}`, {
          headers: { Authorization: this.apiKey },
          signal: AbortSignal.any([signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]),
        });
        if (resp.ok) {
          const result = (await resp.json()) as TranscriptResponse;
          if (failures > 0) { failures = 0; onProgress('transcribing'); }
          if (result.status === 'completed' || result.status === 'error') return result;
          continue;
        }
        if (resp.status === 400 || resp.status === 404) return null;
        failure = new Error(`AssemblyAI poll failed: HTTP ${resp.status}`);
        if (!isTransientStatus(resp.status)) throw Object.assign(failure, { permanent: true });
      } catch (err) {
        if (signal.aborted || (err as { permanent?: boolean }).permanent) throw err;
        failure = err as Error;
      }
      failures++;
      if (failures === 1) {
        offlineSince = Date.now();
        log.warn(`AssemblyAI: check failed (${failure.message}), will keep trying`);
        onProgress('reconnecting');
      }
      if (failures >= MIN_FAILED_POLLS && Date.now() - offlineSince >= MAX_OFFLINE_MS) throw failure;
    }
  }

  private pause(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) { resolve(); return; }
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, this.pollIntervalMs);
      signal.addEventListener('abort', done);
    });
  }
}
