import * as path from 'path';
import { ipcMain, app } from 'electron';
import * as runner from '../transcription/runner';
import { getStatus as getRecorderStatus, wasRecordedThisSession } from '../recorder/index';
import { getPreference } from '../settings/store';

/** F1 Reliability: mutual exclusion — reject if recorder is active. */
function assertRecorderIdle(): void {
  const recorderStatus = getRecorderStatus();
  if (recorderStatus !== 'idle') {
    throw new Error('Cannot start transcription while recording is in progress');
  }
}

/** Checks a path the renderer supplied. */
function assertAudioPathAllowed(audioPath: string): void {
  // F3 Security: audioPath validation.
  if (!path.isAbsolute(audioPath)) {
    throw new Error('audioPath must be an absolute path');
  }
  if (audioPath.startsWith('//') || audioPath.startsWith('\\\\')) {
    throw new Error('UNC paths are not allowed');
  }
  // The folder may have been changed in Settings while the recording ran.
  if (wasRecordedThisSession(audioPath)) return;
  const recordingsFolder = getPreference('recordingsFolder');
  const userData = app.getPath('userData');
  const resolvedAudio = path.resolve(audioPath);
  const resolvedRecordings = path.resolve(recordingsFolder);
  const resolvedUserData = path.resolve(userData);
  const underRecordings = resolvedAudio.startsWith(resolvedRecordings + path.sep)
    || resolvedAudio.startsWith(resolvedRecordings + '/');
  const underUserData = resolvedAudio.startsWith(resolvedUserData + path.sep)
    || resolvedAudio.startsWith(resolvedUserData + '/');
  if (!underRecordings && !underUserData) {
    throw new Error('audioPath must be under recordings folder or app data');
  }
}

export function registerTranscriptionHandlers(): void {
  ipcMain.handle('transcription:start-job', async (_event, opts) => {
    assertRecorderIdle();
    assertAudioPathAllowed((opts as { audioPath: string }).audioPath);
    await runner.startJob(opts);
  });

  ipcMain.handle('transcription:retry-job', async (_event, { jobId }: { jobId: string }) => {
    // The path comes from the database, where it was checked when the job was created. The
    // recordings folder may have changed since, which must not strand older recordings.
    assertRecorderIdle();
    await runner.retryJob(jobId);
  });

  ipcMain.handle('transcription:cancel-job', () => {
    runner.cancelJob();
  });

  ipcMain.handle('transcription:get-progress', (_event, { jobId }: { jobId: string }) => {
    const activeId = runner.getActiveJobId();
    return {
      jobId,
      status: activeId === jobId ? 'running' : 'idle',
    };
  });
}
