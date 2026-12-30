import { useCallback, useEffect, useRef, useState } from 'react';
import { classifyTranscriptionError } from '../../shared/ipc-types';
import type {
  InvokeChannel, IpcChannels, Job, TranscriptionErrorCode, TranscriptionProgress,
} from '../../shared/ipc-types';

export type StartRequest = IpcChannels['transcription:start-job']['request'];

export interface TranscriptionJob {
  jobId: string;
  audioPath: string;
  /** What the user sees: preparing and uploading are one step to them. */
  step: 'sending' | 'transcribing' | 'done' | 'cancelled' | 'failed';
  reconnecting: boolean;
  part?: number;
  parts?: number;
  /** Undefined until a real cost is known: never shown as $0. Later events cannot clear it. */
  costUsd?: number;
  errorCode?: TranscriptionErrorCode;
  startedAt: number;
}

export function isRunning(job: TranscriptionJob | null): boolean {
  return job !== null && (job.step === 'sending' || job.step === 'transcribing');
}

function applyProgress(job: TranscriptionJob, p: TranscriptionProgress): TranscriptionJob {
  const next: TranscriptionJob = {
    ...job,
    part: p.part ?? job.part,
    parts: p.parts ?? job.parts,
    costUsd: p.costUsd ?? job.costUsd,
    errorCode: p.errorCode,
    reconnecting: p.stage === 'reconnecting',
  };
  switch (p.stage) {
    case 'done': case 'cancelled': case 'failed': next.step = p.stage; break;
    case 'transcribing': next.step = 'transcribing'; break;
    // Split recordings upload each piece in turn; the steps must not run backwards.
    default: break;
  }
  return next;
}

/**
 * The running transcription, held by App rather than by the progress window. It listens
 * from launch, so no job can start before someone is listening, and the state is right
 * whichever view is shown and whether or not the window is visible.
 */
export function useTranscriptionJob(onDone: (job: TranscriptionJob) => void) {
  const [job, setJob] = useState<TranscriptionJob | null>(null);
  const lastStart = useRef<StartRequest | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const handler = (data: unknown) => {
      const progress = data as TranscriptionProgress;
      setJob(current => current?.jobId === progress.jobId ? applyProgress(current, progress) : current);
    };
    window.electronAPI.on('transcription:progress', handler);
    return () => window.electronAPI.off('transcription:progress', handler);
  }, []);

  useEffect(() => {
    if (job?.step !== 'done') return;
    const timer = setTimeout(() => onDoneRef.current(job), 800);
    return () => clearTimeout(timer);
  }, [job]);

  const launch = useCallback((jobId: string, audioPath: string, channel: InvokeChannel, request: unknown) => {
    setJob({ jobId, audioPath, step: 'sending', reconnecting: false, startedAt: Date.now() });
    // Resolves only when the job ends. Most failures were already reported by an event;
    // this covers the ones refused before the job began, which send none.
    window.electronAPI.invoke(channel, request).catch((err: unknown) => {
      const errorCode = classifyTranscriptionError(err instanceof Error ? err.message : String(err));
      setJob(current => current?.jobId === jobId && isRunning(current)
        ? { ...current, step: 'failed', reconnecting: false, errorCode } : current);
    });
  }, []);

  const start = useCallback((request: StartRequest) => {
    lastStart.current = request;
    launch(request.jobId, request.audioPath, 'transcription:start-job', request);
  }, [launch]);

  const retry = useCallback(async (target: Pick<Job, 'id' | 'audio_path'>) => {
    // A start refused before the job was recorded left no row to retry: start it again.
    const refused = lastStart.current?.jobId === target.id ? lastStart.current : null;
    if (refused) {
      const jobs = await window.electronAPI.invoke('db:list-jobs') as Job[];
      if (!jobs.some(job => job.id === target.id)) { start(refused); return; }
    }
    launch(target.id, target.audio_path, 'transcription:retry-job', { jobId: target.id });
  }, [launch, start]);

  const cancel = useCallback(() => { void window.electronAPI.invoke('transcription:cancel-job'); }, []);

  return { job, start, retry, cancel };
}
