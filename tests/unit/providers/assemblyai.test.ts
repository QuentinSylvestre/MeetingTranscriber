import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AssemblyAIProvider } from '../../../src/main/providers/assemblyai';
import log from 'electron-log';

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Mock fs for file buffer
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(() => Buffer.from('fake-audio-data')),
  };
});

// electron-log: silence output in tests, provide minimal API surface for spying.
vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('AssemblyAIProvider', () => {
  // Pass pollIntervalMs=0 so tests don't wait real time between polls
  const provider = new AssemblyAIProvider('test-api-key', 0);

  beforeEach(() => {
    mockFetch.mockReset();
    vi.mocked(log.warn).mockClear();
  });

  it('normalizes speaker labels from A to Speaker A', async () => {
    // Mock upload
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    // Mock create transcript
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_001' }) });
    // Mock poll - first queued, then completed
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'queued' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      status: 'completed',
      utterances: [
        { speaker: 'A', start: 0, end: 2500, text: 'Hello' },
        { speaker: 'B', start: 2600, end: 5000, text: 'Hi there' },
      ],
    }) });

    const results = await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: true },
      () => {},
      new AbortController().signal
    );

    expect(results).toHaveLength(1);
    expect(results[0].turns[0].speakerLabel).toBe('Speaker A');
    expect(results[0].turns[1].speakerLabel).toBe('Speaker B');
    expect(results[0].turns[0].startMs).toBe(0);
    expect(results[0].turns[0].endMs).toBe(2500);
  });

  it('maps audio_duration and speech_model_used to a duration ProviderUsage', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_usage' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      status: 'completed',
      utterances: [{ speaker: 'A', start: 0, end: 2500, text: 'Hello' }],
      audio_duration: 10,
      speech_model_used: 'universal-3-5-pro',
    }) });

    const results = await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: true },
      () => {},
      new AbortController().signal
    );

    expect(results[0].usage).toEqual({ kind: 'duration', seconds: 10, modelUsed: 'universal-3-5-pro' });
  });

  // Fix 4 (review pass): AssemblyAI used to be the only adapter still defaulting a
  // missing audio_duration to a silent 0. It now matches the other three adapters'
  // log-and-omit convention — a missing usage must never compute as a $0 cost.
  it('logs a warning and omits usage when audio_duration is absent (never defaults to 0)', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_usage2' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      status: 'completed',
      utterances: [],
    }) });

    const results = await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: true },
      () => {},
      new AbortController().signal
    );

    expect(results[0].usage).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no audio_duration field'));
  });

  it('logs a warning and omits usage when audio_duration is present but non-numeric', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_usage3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      status: 'completed',
      utterances: [],
      audio_duration: 'ten', // malformed: a string instead of a number
    }) });

    const results = await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: true },
      () => {},
      new AbortController().signal
    );

    expect(results[0].usage).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no audio_duration field'));
  });

  it('throws on upload failure', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });
    await expect(
      provider.transcribeFile('/fake/audio.mp3', { language: 'fr', diarize: true }, () => {}, new AbortController().signal)
    ).rejects.toThrow('HTTP 401');
  });

  it('throws on transcription error status', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_002' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'error', error: 'Audio too noisy' }) });
    await expect(
      provider.transcribeFile('/fake/audio.mp3', { language: 'en', diarize: false }, () => {}, new AbortController().signal)
    ).rejects.toThrow('Audio too noisy');
  });

  it('handles empty utterances returning zero turns', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_003' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      status: 'completed',
      utterances: [],
    }) });

    const results = await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'en', diarize: false },
      () => {},
      new AbortController().signal
    );
    expect(results[0].turns).toHaveLength(0);
    expect(results[0].chunkIndex).toBe(0);
  });

  it('returns chunkIndex 0 for single-file transcription', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_004' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      status: 'completed',
      utterances: [{ speaker: 'A', start: 0, end: 1000, text: 'Test' }],
    }) });

    const results = await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'auto', diarize: true },
      () => {},
      new AbortController().signal
    );
    expect(results[0].chunkIndex).toBe(0);
  });

  it('sends speakers_expected for exact-mode speakerCountHint', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_005' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'completed', utterances: [] }) });

    await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: true, speakerCountHint: { mode: 'exact', count: 4 } },
      () => {},
      new AbortController().signal
    );

    const createCallBody = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(createCallBody.speakers_expected).toBe(4);
    expect(createCallBody.speaker_options).toBeUndefined();
  });

  it('sends speaker_options for range-mode speakerCountHint', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_006' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'completed', utterances: [] }) });

    await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: true, speakerCountHint: { mode: 'range', min: 2, max: 6 } },
      () => {},
      new AbortController().signal
    );

    const createCallBody = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(createCallBody.speaker_options).toEqual({ min_speakers_expected: 2, max_speakers_expected: 6 });
    expect(createCallBody.speakers_expected).toBeUndefined();
  });

  it('sends neither key when diarize is false, even with speakerCountHint set', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_008' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'completed', utterances: [] }) });

    await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: false, speakerCountHint: { mode: 'exact', count: 4 } },
      () => {},
      new AbortController().signal
    );

    const createCallBody = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(createCallBody.speakers_expected).toBeUndefined();
    expect(createCallBody.speaker_options).toBeUndefined();
  });

  it('sends neither key when speakerCountHint is unset', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ upload_url: 'https://cdn/audio.mp3' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'txid_007' }) });
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'completed', utterances: [] }) });

    await provider.transcribeFile(
      '/fake/audio.mp3',
      { language: 'fr', diarize: true },
      () => {},
      new AbortController().signal
    );

    const createCallBody = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(createCallBody.speakers_expected).toBeUndefined();
    expect(createCallBody.speaker_options).toBeUndefined();
  });

  const run = (options: object = {}, stages: string[] = [], signal = new AbortController().signal) =>
    provider.transcribeFile('/fake/audio.mp3', { language: 'fr', diarize: true, ...options }, stage => { stages.push(stage); }, signal);
  const ok = (value: unknown) => ({ ok: true, status: 200, json: async () => value });
  const completed = ok({ status: 'completed', audio_duration: 10, utterances: [{ speaker: 'A', start: 0, end: 1000, text: 'Bonjour' }] });

  it('requests the current model with its fallback, without filler words', async () => {
    mockFetch.mockResolvedValueOnce(ok({ upload_url: 'u' })).mockResolvedValueOnce(ok({ id: 'tx' })).mockResolvedValueOnce(completed);
    await run();
    const body = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(body.speech_models).toEqual(['assemblyai-stt-3-7', 'universal-2']);
    expect(body.disfluencies).toBe(false);
  });

  it('rides out a dropped connection and server errors while waiting, and reports each stage once', async () => {
    mockFetch.mockResolvedValueOnce(ok({ upload_url: 'u' })).mockResolvedValueOnce(ok({ id: 'tx' }))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce({ ok: false, status: 502 })
      .mockResolvedValueOnce(ok({ status: 'processing' })).mockResolvedValueOnce(ok({ status: 'processing' }))
      .mockResolvedValueOnce(completed);
    const stages: string[] = [];
    expect((await run({}, stages))[0].turns).toHaveLength(1);
    expect(stages).toEqual(['uploading', 'transcribing', 'reconnecting', 'transcribing']);
  });

  it('keeps the id of a transcript accepted while the user was cancelling', async () => {
    const controller = new AbortController();
    const onRemoteJob = vi.fn();
    mockFetch.mockResolvedValueOnce(ok({ upload_url: 'u' })).mockImplementationOnce(async (_url, init) => {
      controller.abort();
      if (init.signal.aborted) throw init.signal.reason;
      return ok({ id: 'tx' });
    });
    await expect(run({ onRemoteJob }, [], controller.signal)).rejects.toThrow('cancelled');
    expect(onRemoteJob.mock.calls).toEqual([['tx']]);
  });

  it('gives up waiting when the connection never comes back', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    mockFetch.mockResolvedValueOnce(ok({ upload_url: 'u' })).mockResolvedValueOnce(ok({ id: 'tx' }))
      .mockRejectedValue(new TypeError('fetch failed'));
    await expect(run()).rejects.toThrow('fetch failed');
    vi.restoreAllMocks();
  });

  it('does not keep checking with a key the service refuses', async () => {
    mockFetch.mockResolvedValueOnce(ok({ upload_url: 'u' })).mockResolvedValueOnce(ok({ id: 'tx' }))
      .mockResolvedValueOnce({ ok: false, status: 401 });
    await expect(run()).rejects.toThrow('HTTP 401');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('sends a dropped upload again but never the paid request', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(ok({ upload_url: 'u' }))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(run()).rejects.toThrow('fetch failed');
    expect(mockFetch.mock.calls.map(call => call[0].split('/v2/')[1])).toEqual(['upload', 'upload', 'transcript']);
  });

  it('hands over the transcript id before waiting, and collects it on resume without paying again', async () => {
    const onRemoteJob = vi.fn();
    mockFetch.mockResolvedValueOnce(ok({ upload_url: 'u' })).mockResolvedValueOnce(ok({ id: 'tx' }))
      .mockResolvedValueOnce({ ok: false, status: 401 });
    await expect(run({ onRemoteJob })).rejects.toThrow();
    expect(onRemoteJob.mock.calls).toEqual([['tx']]);

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(completed);
    expect((await run({ resumeId: 'tx' }))[0].turns).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toMatch(/\/v2\/transcript\/tx$/);
  });

  it('submits again when the transcript to resume no longer exists', async () => {
    const onRemoteJob = vi.fn();
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce(ok({ upload_url: 'u' })).mockResolvedValueOnce(ok({ id: 'tx2' })).mockResolvedValueOnce(completed);
    await run({ resumeId: 'tx', onRemoteJob });
    expect(onRemoteJob.mock.calls).toEqual([[null], ['tx2']]);
  });

  it('forgets a transcript that ended in error, so a retry starts afresh', async () => {
    const onRemoteJob = vi.fn();
    mockFetch.mockResolvedValueOnce(ok({ status: 'error', error: 'Audio too noisy' }));
    await expect(run({ resumeId: 'tx', onRemoteJob })).rejects.toThrow('Audio too noisy');
    expect(onRemoteJob).toHaveBeenLastCalledWith(null);
  });
});
