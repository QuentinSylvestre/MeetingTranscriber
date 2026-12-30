import React, { useEffect, useState } from 'react';
import { useI18n } from '../hooks/useI18n';
import { isRunning, type TranscriptionJob } from '../hooks/useTranscriptionJob';
import Modal from '../components/Modal';
import { transcriptionErrorKey } from '../i18n';
import { formatCost } from './HistoryView';

interface Props {
  job: TranscriptionJob;
  onCancelJob: () => void;
  onRetry: () => void;
  onClose: () => void;
  onOpenSettings: () => void;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export default function JobProgressView({ job, onCancelJob, onRetry, onClose, onOpenSettings }: Props): React.ReactElement {
  const { t } = useI18n();
  const running = isRunning(job);
  const [confirming, setConfirming] = useState(false);
  // Splitting a recording cannot be interrupted, so a stop may take a moment to take effect.
  const [stopping, setStopping] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, job.startedAt]);

  // The job can end while the question is on screen; there is then nothing left to ask.
  useEffect(() => { if (!running) { setConfirming(false); setStopping(false); } }, [running]);

  // Back to History as soon as the cancel is confirmed by main, where the job can be resumed.
  useEffect(() => { if (job.step === 'cancelled') onClose(); }, [job.step]); // eslint-disable-line react-hooks/exhaustive-deps

  const cost = job.costUsd !== undefined && (
    <div className="progress-note">{t('progress_cost_so_far').replace('{{cost}}', formatCost(job.costUsd))}</div>
  );

  if (job.step === 'failed') {
    const code = job.errorCode ?? 'unknown';
    const needsSettings = code === 'missing_key' || code === 'invalid_key';
    return (
      <Modal title={t('progress_failed_title')} onDismiss={onClose} spinner={false}>
        <p className="progress-message" role="alert">{t(transcriptionErrorKey(code))}</p>
        {cost}
        <div className="modal-actions">
          {needsSettings && (
            <button className="btn btn-primary" onClick={onOpenSettings}>{t('progress_btn_settings')}</button>
          )}
          {code !== 'audio_missing' && (
            <button className={`btn ${needsSettings ? 'btn-ghost' : 'btn-primary'}`} onClick={onRetry}>{t('job_btn_retry')}</button>
          )}
          <button className="btn btn-ghost" onClick={onClose}>{t('progress_btn_close')}</button>
        </div>
      </Modal>
    );
  }

  if (confirming && running) {
    return (
      <Modal title={t('progress_cancel_title')} onDismiss={stopping ? undefined : () => setConfirming(false)} spinner={stopping}>
        <p className="progress-message">{t('progress_cancel_body')}</p>
        <div className="modal-actions">
          <button className="btn btn-primary" autoFocus disabled={stopping} onClick={() => setConfirming(false)}>{t('progress_cancel_keep')}</button>
          <button className="btn btn-ghost" disabled={stopping} onClick={() => { setStopping(true); onCancelJob(); }}>{t('progress_cancel_confirm')}</button>
        </div>
      </Modal>
    );
  }

  const done = job.step === 'done';
  const current = done ? 2 : job.step === 'transcribing' ? 1 : 0;
  const steps = [t('progress_step_sending'), t('progress_step_transcribing'), t('progress_step_done')];

  return (
    <Modal title={done ? t('progress_complete_msg') : t('progress_title')} onDismiss={running ? () => setConfirming(true) : undefined} spinner={running}>
      <ol className="progress-steps">
        {steps.map((label, i) => {
          const state = done || i < current ? 'done' : i === current ? 'current' : 'todo';
          return (
            <li key={label} className={`progress-step ${state}`} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="progress-step-mark" aria-hidden="true">{state === 'done' ? '✓' : i + 1}</span>
              <span>
                {label}
                {i === 1 && state === 'current' && (job.parts ?? 1) > 1 &&
                  ` (${t('progress_part').replace('{{part}}', String(job.part)).replace('{{parts}}', String(job.parts))})`}
              </span>
            </li>
          );
        })}
      </ol>
      {running && (
        <>
          <div className="progress-note">{t('progress_elapsed').replace('{{time}}', formatElapsed(now - job.startedAt))}</div>
          <p className="progress-message" role="status">
            {job.reconnecting ? t('progress_reconnecting') : t('progress_hint')}
          </p>
        </>
      )}
      {cost}
      {running && (
        <button className="btn btn-ghost" onClick={() => setConfirming(true)}>{t('progress_btn_cancel')}</button>
      )}
    </Modal>
  );
}
