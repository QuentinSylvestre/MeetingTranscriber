import React, { useState } from 'react';
import { useHistory } from '../hooks/useHistory';
import { useI18n } from '../hooks/useI18n';
import { jobStatusKey, transcriptionErrorKey } from '../i18n';
import { classifyTranscriptionError } from '../../shared/ipc-types';
import { formatDateTime } from '../../shared/format';
import RenameButton from '../components/RenameButton';
import type { Job } from '../../shared/ipc-types';

interface HistoryViewProps {
  onOpenJob: (job: Job) => void;
  onRetryJob: (job: Job) => void;
}

const STATUS_BADGE: Record<string, string> = {
  done:         'badge-success',
  failed:       'badge-error',
  uploading:    'badge-info',
  transcribing: 'badge-info',
  pending:      'badge-neutral',
};

const PROVIDER_SHORT: Record<string, string> = {
  assemblyai: 'AssemblyAI',
  elevenlabs:  'ElevenLabs',
  openai:      'OpenAI',
  google:      'Google',
};

function formatDuration(s: number | null): string {
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// Exported so JobProgressView can render the identical format for its in-progress
// running total — one formatter, not two independently-drifting copies. 4 decimal
// places (not 2): a single short transcription's exact cost is routinely sub-cent
// (e.g. $0.0006), and toFixed(2) would misleadingly round that to "$0.00".
export function formatCost(usd: number): string {
  // A real, known, nonzero cost must never render as a bare "$0" — that is
  // indistinguishable from "no cost known" and from a genuine $0 rate, which
  // directly contradicts this whole feature's "no cost shown, not $0" principle.
  // A real short recording can cost less than the display's own precision floor
  // (< $0.0001), which toFixed(4) would round to "0.0000" and the trim below
  // would then collapse to a bare "0" — so that case gets its own explicit,
  // still-honest sentinel instead.
  if (usd > 0 && usd < 0.0001) return '<$0.0001';
  const trimmed = usd.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  // Defensive fallback: a genuine usd === 0 (a real user-configured $0 rate)
  // correctly trims to "0" and renders "$0" below — this only overrides the
  // trim for a nonzero value that somehow still reached it.
  return `$${trimmed === '0' && usd > 0 ? usd.toFixed(4) : trimmed}`;
}

export default function HistoryView({ onOpenJob, onRetryJob }: HistoryViewProps): React.ReactElement {
  const { t, lang } = useI18n();
  const { jobs, loading, error, deleteJob, renameJob } = useHistory();
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [renameError, setRenameError] = useState<{ id: string; message: string } | null>(null);

  const startEdit = (job: Job) => {
    setEditingId(job.id);
    setTitleDraft(job.title);
    setRenameError(null);
  };
  const commitEdit = async () => {
    if (!editingId) return;
    const trimmed = titleDraft.trim();
    if (trimmed) {
      try {
        await renameJob(editingId, trimmed);
      } catch {
        setRenameError({ id: editingId, message: t('rename_job_error') });
      }
    }
    setEditingId(null);
  };

  if (loading) return (
    <div style={{ color: 'var(--overlay1)', fontSize: 13, padding: 'var(--space-4)' }}>
      {t('history_loading')}
    </div>
  );

  return (
    <div>
      <div className="page-header">
        <div className="page-title">{t('history_title')}</div>
        <div className="page-subtitle">
          {jobs.length} {jobs.length !== 1 ? t('history_subtitle_jobs_plural') : t('history_subtitle_jobs')}
        </div>
      </div>

      {error && <p role="alert" className="text-error text-sm mb-4">{t(error)}</p>}

      {jobs.length === 0 && !error && (
        <div style={{
          textAlign: 'center', padding: '60px 24px',
          color: 'var(--overlay0)', fontSize: 14,
        }}>
          <div style={{ fontSize: 40, marginBottom: 12 }}>📋</div>
          {t('history_empty')}
          <div style={{ fontSize: 12, marginTop: 4, color: 'var(--surface2)' }}>
            {t('history_empty_hint')}
          </div>
        </div>
      )}

      {jobs.map(job => (
        <div
          key={job.id}
          className="job-card"
          onClick={() => job.status === 'done' && onOpenJob(job)}
          style={{ cursor: job.status === 'done' ? 'pointer' : 'default' }}
        >
          {/* Status stripe */}
          <div style={{
            width: 3, alignSelf: 'stretch', borderRadius: 2, flexShrink: 0,
            background: job.status === 'done' ? 'var(--success)' :
                        job.status === 'failed' ? 'var(--error)' :
                        'var(--warning)',
          }} />

          <div style={{ flex: 1, minWidth: 0 }}>
            {editingId === job.id ? (
              <input
                className="form-input"
                value={titleDraft}
                autoFocus
                onChange={e => setTitleDraft(e.target.value)}
                onBlur={() => void commitEdit()}
                onKeyDown={e => {
                  if (e.key === 'Enter') void commitEdit();
                  if (e.key === 'Escape') setEditingId(null);
                }}
                onClick={e => e.stopPropagation()}
                aria-label={t('rename_input_label')}
                style={{ fontSize: 13, fontWeight: 600 }}
              />
            ) : (
              <div style={{ display: 'flex', alignItems: 'baseline' }}>
                <div
                  className="job-title"
                  onClick={e => e.stopPropagation()}
                  onDoubleClick={e => { e.stopPropagation(); startEdit(job); }}
                  title={t('transcript_title_edit_hint')}
                  style={{ cursor: 'text' }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && startEdit(job)}
                  aria-label={`${job.title} — ${t('transcript_title_edit_hint')}`}
                >
                  {job.title}
                </div>
                <RenameButton label={t('rename_btn')} onClick={() => startEdit(job)} />
              </div>
            )}
            {renameError?.id === job.id && <p className="text-error text-sm">{renameError.message}</p>}
            <div className="job-meta">
              <span>{formatDateTime(job.created_at, lang)}</span>
              <span style={{ color: 'var(--surface2)' }}>·</span>
              <span>{PROVIDER_SHORT[job.provider] ?? job.provider}</span>
              {job.duration_s && <>
                <span style={{ color: 'var(--surface2)' }}>·</span>
                <span>{formatDuration(job.duration_s)}</span>
              </>}
              {job.cost_usd != null && <>
                <span style={{ color: 'var(--surface2)' }}>·</span>
                <span>{formatCost(job.cost_usd)}</span>
              </>}
              <span className={`badge ${STATUS_BADGE[job.status] ?? 'badge-neutral'}`} style={{ marginLeft: 4 }}>
                {t(jobStatusKey(job))}
              </span>
            </div>
            {job.status === 'failed' && job.error_msg && (
              <div style={{ fontSize: 13, color: 'var(--subtext0)', marginTop: 4 }}>
                {t(transcriptionErrorKey(classifyTranscriptionError(job.error_msg)))}
              </div>
            )}
            {confirmDelete === job.id && (
              <div role="alert" style={{ fontSize: 13, color: 'var(--text)', marginTop: 4 }}>
                {t('history_delete_note')}
              </div>
            )}
          </div>

          {/* Actions */}
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }} onClick={e => e.stopPropagation()}>
            {job.status === 'done' && (
              <button className="btn btn-ghost btn-sm" onClick={() => onOpenJob(job)}>
                {t('history_btn_open')}
              </button>
            )}
            {job.status === 'failed' && (
              <button className="btn btn-primary btn-sm" onClick={() => onRetryJob(job)}>
                {t('job_btn_retry')}
              </button>
            )}
            {confirmDelete === job.id ? (
              <>
                <button
                  className="btn btn-danger btn-sm"
                  onClick={async () => { await deleteJob(job.id); setConfirmDelete(null); }}
                >
                  {t('history_btn_delete')}
                </button>
                <button className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(null)}>
                  {t('history_btn_cancel')}
                </button>
              </>
            ) : (
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => setConfirmDelete(job.id)}
                disabled={job.status === 'uploading' || job.status === 'transcribing'}
                title={(job.status === 'uploading' || job.status === 'transcribing') ? t('history_delete_disabled_title') : t('history_btn_delete')}
                aria-label={t('history_btn_delete')}
                style={{ color: 'var(--overlay1)' }}
              >
                ✕
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
