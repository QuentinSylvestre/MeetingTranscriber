import { app, dialog, BrowserWindow } from 'electron';
import log from 'electron-log';
import { autoUpdater } from 'electron-updater';
import { getStatus as getRecorderStatus } from './recorder/index';
import { getActiveJobId } from './transcription/runner';
import { isSummaryBusy } from './ipc/summary';
import { msg, msgList } from './messages';

let _initialized = false;

/**
 * Checks GitHub Releases for a newer version, downloads it in the background, and
 * offers to restart once ready. No-op outside a packaged build: unpacked dev/test
 * runs have no code signature and no update feed to check against.
 */
export function initAutoUpdater(getMainWindow: () => BrowserWindow | null): void {
  if (_initialized || !app.isPackaged) return;
  _initialized = true;

  autoUpdater.logger = log;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('error', (err: Error) => {
    log.error('Auto-update error:', err);
  });

  autoUpdater.on('update-downloaded', async (info) => {
    log.info(`Update ${info.version} downloaded`);
    const win = getMainWindow();
    if (!win) return; // install silently on next quit via autoInstallOnAppQuit
    // Offering a restart in the middle of a meeting, a transcription or a paid summary is
    // an invitation to lose it. The update still installs on the next quit.
    if (getRecorderStatus() !== 'idle' || getActiveJobId() !== null || isSummaryBusy()) return;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      message: msg('update_ready_message', { version: info.version }),
      detail: msg('update_ready_detail'),
      buttons: msgList('update_ready_buttons'),
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) autoUpdater.quitAndInstall(true, true); // no installer windows, then reopen
  });

  autoUpdater.checkForUpdates().catch((err: Error) => {
    log.error('Update check failed:', err);
  });
}
