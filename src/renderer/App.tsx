import React, { useState, useEffect } from 'react';
import SettingsView from './views/SettingsView';
import RecordView from './views/RecordView';
import UploadView from './views/UploadView';
import JobProgressView from './views/JobProgressView';
import TranscriptView from './views/TranscriptView';
import HistoryView from './views/HistoryView';
import ErrorBoundaryWithI18n from './components/ErrorBoundaryWithI18n';
import Sidebar from './components/Sidebar';
import { useSettings } from './hooks/useSettings';
import { useSummary } from './hooks/useSummary';
import { isRunning, useTranscriptionJob } from './hooks/useTranscriptionJob';
import type { Job } from '../shared/ipc-types';

type View = 'record' | 'upload' | 'progress' | 'transcript' | 'history' | 'settings';

export default function App(): React.ReactElement {
  const [currentView, setCurrentView] = useState<View>('upload');
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJobAudioPath, setActiveJobAudioPath] = useState<string | null>(null);

  const { getPreference } = useSettings();
  const summary = useSummary();
  const transcription = useTranscriptionJob((finished) => {
    setActiveJobId(finished.jobId);
    setActiveJobAudioPath(finished.audioPath);
    setCurrentView('transcript');
  });

  // Apply stored font-size preference on mount via CSS variables.
  // Two tiers: --font-size-base (content) and --font-size-ui (chrome = base−1px).
  useEffect(() => {
    let alive = true;
    getPreference('fontSize').then((value) => {
      if (!alive) return;
      const size = [14, 16, 18, 20].includes(value as number) ? (value as number) : 18;
      document.documentElement.style.setProperty('--font-size-base', `${size}px`);
      document.documentElement.style.setProperty('--font-size-ui', `${size - 1}px`);
    }).catch(console.error);
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleStart = (request: Parameters<typeof transcription.start>[0]): void => {
    transcription.start(request);
    setCurrentView('progress');
  };

  const handleRetry = (job: Pick<Job, 'id' | 'audio_path'>): void => {
    void transcription.retry(job).then(() => setCurrentView('progress'));
  };

  const handleOpenJob = (job: Job): void => {
    setActiveJobId(job.id);
    setActiveJobAudioPath(job.audio_path);
    setCurrentView('transcript');
  };

  return (
    <ErrorBoundaryWithI18n>
      <div style={{ display: 'flex', height: '100vh' }}>
        <Sidebar
          currentView={currentView}
          onNavigate={setCurrentView}
          isJobActive={isRunning(transcription.job)}
        />
        <main className="main-content">
          {currentView === 'progress' && transcription.job ? (
            <JobProgressView
              job={transcription.job}
              onCancelJob={transcription.cancel}
              onRetry={() => handleRetry({ id: transcription.job!.jobId, audio_path: transcription.job!.audioPath })}
              onClose={() => setCurrentView('history')}
              onOpenSettings={() => setCurrentView('settings')}
            />
          ) : currentView === 'transcript' && activeJobId && activeJobAudioPath ? (
            <TranscriptView jobId={activeJobId} audioPath={activeJobAudioPath}
              summaryState={summary.getState(activeJobId)} generatingJobId={summary.generatingJobId}
              onGenerateSummary={() => void summary.generate(activeJobId)}
              onOpenSummary={() => void summary.open(activeJobId)}
              onRerenderSummary={() => void summary.rerender(activeJobId)}
              onRefreshSummary={() => void summary.refresh(activeJobId)} />
          ) : currentView === 'settings' ? (
            <SettingsView />
          ) : currentView === 'upload' ? (
            <UploadView onStart={handleStart} />
          ) : currentView === 'record' ? (
            <RecordView onStart={handleStart} />
          ) : currentView === 'history' ? (
            <HistoryView onOpenJob={handleOpenJob} onRetryJob={handleRetry} />
          ) : null}
        </main>
      </div>
    </ErrorBoundaryWithI18n>
  );
}
