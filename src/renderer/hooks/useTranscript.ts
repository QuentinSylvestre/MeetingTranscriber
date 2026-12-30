import { useState, useCallback, useEffect } from 'react';
import type { I18nKey } from '../i18n';
import type { TranscriptTurn, SpeakerMapping } from '../../shared/ipc-types';

export function useTranscript(jobId: string | null) {
  const [turns, setTurns] = useState<TranscriptTurn[]>([]);
  const [speakerMappings, setSpeakerMappings] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<I18nKey | null>(null);

  useEffect(() => {
    if (!jobId) { setTurns([]); setSpeakerMappings(new Map()); return; }
    setLoading(true);
    setError(null);
    Promise.all([
      window.electronAPI.invoke('db:get-transcript', { job_id: jobId }) as Promise<TranscriptTurn[]>,
      window.electronAPI.invoke('db:get-speaker-mappings', { job_id: jobId }) as Promise<SpeakerMapping[]>,
    ]).then(([loadedTurns, loadedMappings]) => {
      setTurns(loadedTurns);
      const map = new Map<string, string>();
      for (const m of loadedMappings) {
        map.set(`${m.chunk_index}::${m.speaker_label}`, m.display_name);
      }
      setSpeakerMappings(map);
    }).catch((err) => {
      setError('transcript_load_error');
      console.error('useTranscript load error:', err);
    }).finally(() => setLoading(false));
  }, [jobId]);

  const renameSpeaker = useCallback(async (
    chunkIndex: number,
    speakerLabel: string,
    displayName: string
  ) => {
    if (!jobId) return;
    setError(null);
    try {
      await window.electronAPI.invoke('db:update-speaker-mapping', {
        job_id: jobId,
        chunk_index: chunkIndex,
        speaker_label: speakerLabel,
        display_name: displayName,
      });
    } catch (err) {
      setError('transcript_save_error');
      console.error('useTranscript renameSpeaker error:', err);
      return;
    }
    setSpeakerMappings(prev => {
      const next = new Map(prev);
      next.set(`${chunkIndex}::${speakerLabel}`, displayName);
      return next;
    });
  }, [jobId]);

  /** The name the user gave, or undefined while the speaker is still unnamed. */
  const getDisplayName = useCallback((chunkIndex: number, speakerLabel: string): string | undefined => {
    return speakerMappings.get(`${chunkIndex}::${speakerLabel}`);
  }, [speakerMappings]);

  const updateTurnText = useCallback(async (id: string, text: string) => {
    if (!jobId) return;
    setError(null);
    try {
      await window.electronAPI.invoke('db:update-turn-text', { id, text });
      setTurns(prev => prev.map(t => t.id === id ? { ...t, text } : t));
    } catch (err) {
      setError('transcript_save_error');
      console.error('useTranscript updateTurnText error:', err);
    }
  }, [jobId]);

  const resetTranscript = useCallback(async () => {
    if (!jobId) return;
    setError(null);
    try {
      const resetTurns = await window.electronAPI.invoke(
        'db:reset-transcript', { job_id: jobId }
      ) as TranscriptTurn[];
      setTurns(resetTurns);
    } catch (err) {
      setError('transcript_save_error');
      console.error('useTranscript resetTranscript error:', err);
    }
  }, [jobId]);

  return { turns, speakerMappings, loading, error, renameSpeaker, getDisplayName, updateTurnText, resetTranscript };
}
