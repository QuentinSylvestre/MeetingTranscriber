import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.hoisted: vi.mock factories below are hoisted above imports, so any fixture
// data they reference must come from vi.hoisted rather than a plain top-level
// const (which would not yet be initialized when the factory runs).
const { TEST_PRICING_RATES, TEST_RECORDINGS_FOLDER } = vi.hoisted(() => ({
  // Mirrors shared/ipc-types.ts's DEFAULT_PRICING_RATES — a self-contained test
  // fixture, not a re-export, so this suite doesn't depend on production defaults
  // changing out from under it.
  TEST_PRICING_RATES: {
    assemblyai: { universal35ProPerHourUsd: 0.21, universal2PerHourUsd: 0.15, diarizationPerHourUsd: 0.02 },
    elevenlabs: { perHourUsd: 0.22 },
    openaiTranscribe: { inputPerMillionUsd: 2.50, outputPerMillionUsd: 10.00 },
    openaiSummary: { inputPerMillionUsd: 4.00, outputPerMillionUsd: 20.00, cachedInputPerMillionUsd: 0.40 },
    google: { inputPerMillionUsd: 2.00, outputPerMillionUsd: 12.00 },
  },
  TEST_RECORDINGS_FOLDER: 'C:/Users/test/Documents/MeetingTranscriber',
}));

// Hoist mocks so they are applied before any module import.
vi.mock('../../src/main/db/jobs', () => ({
  createJob: vi.fn(),
  updateJobStatus: vi.fn(),
  updateJobCost: vi.fn(),
  getJob: vi.fn(),
  resetJobForRetry: vi.fn(),
  setProviderJobId: vi.fn(),
}));
vi.mock('../../src/main/db/transcript', () => ({
  saveTranscript: vi.fn(),
}));
vi.mock('../../src/main/chunker/index', () => ({
  chunkAudio: vi.fn(),
}));
vi.mock('../../src/main/providers/index', () => ({
  getProvider: vi.fn(),
}));
vi.mock('../../src/main/settings/store', () => ({
  getPreference: vi.fn((key: string) =>
    key === 'pricingRates' ? TEST_PRICING_RATES : TEST_RECORDINGS_FOLDER
  ),
}));
vi.mock('electron', () => {
  // Created once per fresh module registry (vi.resetModules() in beforeEach forces
  // a fresh factory run) and returned by every getAllWindows() call within that
  // lifetime, so webContents.send's call history accumulates across an entire
  // startJob() run instead of resetting on every sendProgress() call.
  const win = { isDestroyed: () => false, webContents: { send: vi.fn() } };
  return { BrowserWindow: { getAllWindows: vi.fn(() => [win]) } };
});
vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    unlinkSync: vi.fn(),
    rmSync: vi.fn(),
  };
});

// Reads back the accumulated transcription:progress payloads sent so far in the
// current module lifetime, via the fake window installed by the 'electron' mock above.
async function getProgressPayloads(): Promise<Array<import('../../src/shared/ipc-types').TranscriptionProgress>> {
  const { BrowserWindow } = await import('electron');
  const win = BrowserWindow.getAllWindows()[0] as unknown as { webContents: { send: ReturnType<typeof vi.fn> } };
  return win.webContents.send.mock.calls.map(call => call[1]);
}

// Reset module registry before each test so _activeJobId is cleared between runs.
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

describe('runner chunk prefix logic', () => {
  it('prefixes speaker labels with "Chunk N – " for multi-chunk jobs', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { saveTranscript } = await import('../../src/main/db/transcript');

    // Two chunks returned — triggers needsChunkPrefix = true
    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['chunk_000.mp3', 'chunk_001.mp3'],
      chunkDurationMs: 1000 * 1000, // 1000 seconds per chunk
    });

    const mockAdapter = {
      name: 'openai',
      transcribeFile: vi.fn().mockImplementation((_filePath: string, _opts: unknown, onProgress: (s: string) => void) => {
        onProgress('transcribing');
        return Promise.resolve([
          { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker 0', startMs: 0, endMs: 1000, text: 'Hello' }] },
        ]);
      }),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await startJob({
      jobId: 'test-prefix-job',
      title: 'Test',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'openai',
      model: 'gpt-4o-transcribe-diarize',
      language: 'fr',
    });

    const saved = vi.mocked(saveTranscript).mock.calls[0][0] as Array<{ speaker_label: string; chunk_index: number }>;
    // Both chunks return the same turn, so we expect two entries
    expect(saved).toHaveLength(2);
    // Chunk 0 turn
    expect(saved[0].speaker_label).toBe('Chunk 0 \u2013 Speaker 0'); // EN-DASH
    expect(saved[0].chunk_index).toBe(0);
    // Chunk 1 turn
    expect(saved[1].speaker_label).toBe('Chunk 1 \u2013 Speaker 0'); // EN-DASH
    expect(saved[1].chunk_index).toBe(1);
  });

  it('does NOT prefix for single-chunk jobs (AssemblyAI)', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { saveTranscript } = await import('../../src/main/db/transcript');

    // Single chunk (AssemblyAI pass-through) — triggers needsChunkPrefix = false
    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['C:/Users/test/Documents/MeetingTranscriber/test.mp3'],
      chunkDurationMs: Infinity,
    });

    const mockAdapter = {
      name: 'assemblyai',
      transcribeFile: vi.fn().mockResolvedValue([
        { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker A', startMs: 0, endMs: 1000, text: 'Hi' }] },
      ]),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await startJob({
      jobId: 'test-single-job',
      title: 'Test Single',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'assemblyai',
      model: 'universal',
      language: 'fr',
      speakerCountHint: { mode: 'exact', count: 4 },
    });

    const saved = vi.mocked(saveTranscript).mock.calls[0][0] as Array<{ speaker_label: string }>;
    expect(saved).toHaveLength(1);
    expect(saved[0].speaker_label).toBe('Speaker A'); // No chunk prefix

    const transcribeOpts = mockAdapter.transcribeFile.mock.calls[0][1] as { speakerCountHint?: unknown };
    expect(transcribeOpts.speakerCountHint).toEqual({ mode: 'exact', count: 4 });
  });
});

describe('runner cost/duration bookkeeping', () => {
  it('accumulates cost per chunk and streams the running total via sendProgress', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost, updateJobStatus } = await import('../../src/main/db/jobs');

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['chunk_000.mp3', 'chunk_001.mp3'],
      chunkDurationMs: 1000 * 1000,
    });

    const mockAdapter = {
      name: 'google',
      transcribeFile: vi.fn()
        .mockImplementationOnce(() => Promise.resolve([
          { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker 0', startMs: 0, endMs: 1000, text: 'Hello' }],
            usage: { kind: 'tokens', inputTokens: 1_000_000, outputTokens: 200_000 } },
        ]))
        .mockImplementationOnce(() => Promise.resolve([
          { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker 0', startMs: 0, endMs: 1000, text: 'World' }],
            usage: { kind: 'tokens', inputTokens: 500_000, outputTokens: 50_000 } },
        ])),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await startJob({
      jobId: 'test-cost-multi',
      title: 'Test Multi Cost',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'google',
      model: 'default',
      language: 'fr',
    });

    // Hand-computed from TEST_PRICING_RATES.google (input $2/M, output $12/M):
    // chunk0: (1,000,000/1e6)*2.00 + (200,000/1e6)*12.00 = 2.00 + 2.40 = 4.40
    // chunk1: (500,000/1e6)*2.00  + (50,000/1e6)*12.00  = 1.00 + 0.60 = 1.60
    expect(vi.mocked(updateJobCost).mock.calls).toEqual([
      ['test-cost-multi', 4.4],
      ['test-cost-multi', 1.6],
    ]);

    // google usage is always 'tokens', never 'duration' — duration_s must never be
    // touched by this job (no updateJobStatus call carries a defined 4th argument).
    expect(vi.mocked(updateJobStatus).mock.calls.some(call => call[3] !== undefined)).toBe(false);

    const payloads = await getProgressPayloads();
    const costPayloads = payloads.filter(p => p.costUsd !== undefined);
    expect(costPayloads.map(p => p.costUsd)).toEqual([4.4, 6]); // cumulative: 4.40, then 4.40+1.60

    // Every payload sent before the first chunk's cost is known must omit costUsd
    // entirely (undefined) — never send a computed $0.
    const firstCostIndex = payloads.findIndex(p => p.costUsd !== undefined);
    expect(firstCostIndex).toBeGreaterThan(0);
    for (const p of payloads.slice(0, firstCostIndex)) {
      expect(p.costUsd).toBeUndefined();
    }
  });

  it("populates duration_s from a single-shot provider's real duration usage", async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost, updateJobStatus } = await import('../../src/main/db/jobs');

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['C:/Users/test/Documents/MeetingTranscriber/test.mp3'],
      chunkDurationMs: Infinity,
    });

    const mockAdapter = {
      name: 'assemblyai',
      transcribeFile: vi.fn().mockResolvedValue([
        { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker A', startMs: 0, endMs: 1000, text: 'Hi' }],
          usage: { kind: 'duration', seconds: 3600, modelUsed: 'universal-3-5-pro' } },
      ]),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await startJob({
      jobId: 'test-cost-single',
      title: 'Test Single Cost',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'assemblyai',
      model: 'universal',
      language: 'fr',
    });

    // Hand-computed from TEST_PRICING_RATES.assemblyai: modelUsed doesn't contain
    // 'universal-2', so it bills at the Pro tier: (3600/3600)*(0.21+0.02) = 0.23.
    const expectedCost = (3600 / 3600) * (0.21 + 0.02);
    expect(vi.mocked(updateJobCost).mock.calls).toEqual([['test-cost-single', expectedCost]]);

    // duration_s is written mid-loop the moment the real duration is known...
    expect(vi.mocked(updateJobStatus).mock.calls).toContainEqual(['test-cost-single', 'transcribing', null, 3600]);
    // ...and the job's completion write carries the same real value through rather
    // than stomping it back to unknown.
    expect(vi.mocked(updateJobStatus).mock.calls.at(-1)).toEqual(['test-cost-single', 'done', null, 3600]);
  });

  it('isolates a cost-bookkeeping failure from turn-saving — the job still completes', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost, updateJobStatus } = await import('../../src/main/db/jobs');
    const { saveTranscript } = await import('../../src/main/db/transcript');
    const log = (await import('electron-log')).default;

    vi.mocked(updateJobCost).mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['C:/Users/test/Documents/MeetingTranscriber/test.mp3'],
      chunkDurationMs: Infinity,
    });

    const mockAdapter = {
      name: 'assemblyai',
      transcribeFile: vi.fn().mockResolvedValue([
        { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker A', startMs: 0, endMs: 1000, text: 'Hi' }],
          usage: { kind: 'duration', seconds: 3600, modelUsed: 'universal-3-5-pro' } },
      ]),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await startJob({
      jobId: 'test-cost-throw',
      title: 'Test Cost Throw',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'assemblyai',
      model: 'universal',
      language: 'fr',
    });

    // The turn was fetched (and paid for) before the throw — it must still be saved.
    const saved = vi.mocked(saveTranscript).mock.calls[0][0] as Array<{ speaker_label: string }>;
    expect(saved).toHaveLength(1);
    // The job completes normally despite the cost-write failure.
    expect(vi.mocked(updateJobStatus).mock.calls.at(-1)?.[1]).toBe('done');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('cost bookkeeping failed'));
    // Fix 2 gap-closer: durationS is a pure, synchronous local assignment that
    // happens independently of updateJobCost's DB write. Before the fix, it was
    // captured in the same try block AFTER updateJobCost, so updateJobCost's throw
    // here would have skipped it, and this final 'done' write would have carried
    // duration_s as undefined (permanently NULL in the DB) despite the real
    // duration being known. It must now be present.
    expect(vi.mocked(updateJobStatus).mock.calls.at(-1)).toEqual(['test-cost-throw', 'done', null, 3600]);
  });

  // Fix 5 (Phase 7 review): this test covers ONE specific cancellation shape —
  // the `signal.aborted`-observed-at-top-of-loop path, where the mocked
  // transcribeFile calls cancelJob() but still resolves cleanly, so the abort is
  // only noticed when the loop re-checks `signal.aborted` at the top of the next
  // iteration. It does NOT model how cancellation generally works: all four real
  // provider adapters pass the abort signal into fetch/their poll loop, so a real
  // cancel mid-request typically REJECTS with an AbortError instead of resolving —
  // see the companion test below for that shape.
  it('keeps chunk-0 cost recorded when a multi-chunk job is cancelled before chunk 1', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost, updateJobStatus } = await import('../../src/main/db/jobs');
    const { saveTranscript } = await import('../../src/main/db/transcript');
    const runnerModule = await import('../../src/main/transcription/runner');

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['chunk_000.mp3', 'chunk_001.mp3'],
      chunkDurationMs: 1000 * 1000,
    });

    const mockAdapter = {
      name: 'google',
      transcribeFile: vi.fn().mockImplementation(() => {
        // Simulates the user clicking Cancel while chunk 0's request is still in
        // flight — the abort is only observed at the TOP of the next loop
        // iteration, so chunk 0's own turns/cost below are still fully processed.
        runnerModule.cancelJob();
        return Promise.resolve([
          { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker 0', startMs: 0, endMs: 1000, text: 'Hello' }],
            usage: { kind: 'tokens', inputTokens: 1_000_000, outputTokens: 200_000 } },
        ]);
      }),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    await runnerModule.startJob({
      jobId: 'test-cost-cancel',
      title: 'Test Cost Cancel',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'google',
      model: 'default',
      language: 'fr',
    });

    expect(mockAdapter.transcribeFile).toHaveBeenCalledTimes(1); // chunk 1 never started
    expect(vi.mocked(updateJobCost).mock.calls).toEqual([['test-cost-cancel', 4.4]]);
    expect(vi.mocked(updateJobStatus).mock.calls).toContainEqual(['test-cost-cancel', 'failed', 'cancelled']);
    // Existing (unchanged, out-of-scope-for-this-phase) behavior: a cancelled job
    // returns before saveTranscript is ever called, so the partial transcript text
    // itself is not persisted — only its cost is, via the updateJobCost call above,
    // which runs synchronously inside the loop before the cancellation check.
    expect(saveTranscript).not.toHaveBeenCalled();

    const payloads = await getProgressPayloads();
    expect(payloads.at(-1)).toEqual({ jobId: 'test-cost-cancel', stage: 'cancelled' });
  });

  it('routes a real-adapter-style rejected cancel (AbortError) through the failure path, keeping prior chunks\u2019 cost', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost, updateJobStatus } = await import('../../src/main/db/jobs');
    const runnerModule = await import('../../src/main/transcription/runner');

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['chunk_000.mp3', 'chunk_001.mp3'],
      chunkDurationMs: 1000 * 1000,
    });

    const mockAdapter = {
      name: 'google',
      transcribeFile: vi.fn()
        .mockImplementationOnce(() => Promise.resolve([
          { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker 0', startMs: 0, endMs: 1000, text: 'Hello' }],
            usage: { kind: 'tokens', inputTokens: 1_000_000, outputTokens: 200_000 } },
        ]))
        .mockImplementationOnce(() => {
          // All four real adapters pass the abort signal into fetch/their poll
          // loop, so a real cancel mid-request REJECTS rather than resolving —
          // this models chunk 1's in-flight request being aborted mid-fetch.
          runnerModule.cancelJob();
          return Promise.reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        }),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    await expect(runnerModule.startJob({
      jobId: 'test-cost-cancel-reject',
      title: 'Test Cost Cancel Reject',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'google',
      model: 'default',
      language: 'fr',
    })).rejects.toThrow();

    // Chunk 0's cost was already recorded before chunk 1's request rejected.
    expect(vi.mocked(updateJobCost).mock.calls).toEqual([['test-cost-cancel-reject', 4.4]]);
    // The abort signal, not the error text, is what makes this a cancellation.
    expect(vi.mocked(updateJobStatus).mock.calls.at(-1)).toEqual(['test-cost-cancel-reject', 'failed', 'cancelled']);
    expect((await getProgressPayloads()).at(-1)).toEqual({ jobId: 'test-cost-cancel-reject', stage: 'cancelled' });
  });

  it('shows no cost anywhere when the job fails before any chunk completes', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost } = await import('../../src/main/db/jobs');

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['C:/Users/test/Documents/MeetingTranscriber/test.mp3'],
      chunkDurationMs: Infinity,
    });

    const mockAdapter = {
      name: 'assemblyai',
      transcribeFile: vi.fn().mockRejectedValue(new Error('HTTP 500')),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await expect(startJob({
      jobId: 'test-cost-fail',
      title: 'Test Cost Fail',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'assemblyai',
      model: 'universal',
      language: 'fr',
    })).rejects.toThrow('HTTP 500');

    expect(updateJobCost).not.toHaveBeenCalled();
    const payloads = await getProgressPayloads();
    expect(payloads.every(p => p.costUsd === undefined)).toBe(true);
  });

  it('Fix 1/4a: logs a warning and skips the cost update when usage.kind mismatches the provider (calculateTranscriptionCost returns null)', async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost } = await import('../../src/main/db/jobs');
    const log = (await import('electron-log')).default;

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['C:/Users/test/Documents/MeetingTranscriber/test.mp3'],
      chunkDurationMs: Infinity,
    });

    const mockAdapter = {
      name: 'assemblyai',
      transcribeFile: vi.fn().mockResolvedValue([
        // AssemblyAI bills on 'duration'; a 'tokens' usage here is a kind
        // mismatch — calculateTranscriptionCost must return null (Fix 1), never
        // a fabricated 0.
        { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker A', startMs: 0, endMs: 1000, text: 'Hi' }],
          usage: { kind: 'tokens', inputTokens: 100, outputTokens: 50 } },
      ]),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await startJob({
      jobId: 'test-cost-null-mismatch',
      title: 'Test Cost Mismatch',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'assemblyai',
      model: 'universal',
      language: 'fr',
    });

    // Never fall back to a fabricated 0 cost on a kind mismatch.
    expect(updateJobCost).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('chunk 0'));

    const payloads = await getProgressPayloads();
    // No chunk ever produced a known cost, so every payload (including this
    // chunk's own sendProgress call) must omit costUsd entirely — never 0.
    expect(payloads.every(p => p.costUsd === undefined)).toBe(true);
  });

  it("Fix 4b: keeps costUsd undefined for a chunk with no usage data at all (ElevenLabs' real, already-observed behavior)", async () => {
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { updateJobCost } = await import('../../src/main/db/jobs');

    vi.mocked(chunkAudio).mockResolvedValue({
      paths: ['C:/Users/test/Documents/MeetingTranscriber/test.mp3'],
      chunkDurationMs: Infinity,
    });

    const mockAdapter = {
      name: 'elevenlabs',
      transcribeFile: vi.fn().mockResolvedValue([
        // usage entirely absent — ElevenLabs' real API response doesn't
        // reliably include audio_duration_secs.
        { chunkIndex: 0, turns: [{ speakerLabel: 'Speaker A', startMs: 0, endMs: 1000, text: 'Hi' }] },
      ]),
    };
    vi.mocked(getProvider).mockReturnValue(mockAdapter as ReturnType<typeof getProvider>);

    const { startJob } = await import('../../src/main/transcription/runner');
    await startJob({
      jobId: 'test-cost-no-usage',
      title: 'Test No Usage',
      audioPath: 'C:/Users/test/Documents/MeetingTranscriber/test.mp3',
      provider: 'elevenlabs',
      model: 'scribe_v2',
      language: 'fr',
    });

    expect(updateJobCost).not.toHaveBeenCalled();
    const payloads = await getProgressPayloads();
    // runningCostUsd is still unset (no prior chunk set it) — the payload must
    // start at undefined, never a computed 0.
    expect(payloads.every(p => p.costUsd === undefined)).toBe(true);
  });
});

describe('retrying a failed job', () => {
  const failedJob = {
    id: 'job-1', title: 'Conseil', created_at: 1, audio_path: process.execPath, duration_s: null,
    provider: 'assemblyai' as const, model: 'universal', language: 'fr' as const, status: 'failed' as const,
    error_msg: 'network', chunk_count: 1, cost_usd: null, provider_job_id: null as string | null,
    speaker_hint: JSON.stringify({ mode: 'exact', count: 4 }),
  };

  async function retry(job: Partial<typeof failedJob>) {
    const jobs = await import('../../src/main/db/jobs');
    const { chunkAudio } = await import('../../src/main/chunker/index');
    const { getProvider } = await import('../../src/main/providers/index');
    const { getPreference } = await import('../../src/main/settings/store');
    vi.mocked(jobs.getJob).mockReturnValue({ ...failedJob, ...job });
    vi.mocked(getPreference).mockImplementation(((key: string) => ({
      pricingRates: TEST_PRICING_RATES, defaultProvider: 'elevenlabs',
    } as Record<string, unknown>)[key] ?? TEST_RECORDINGS_FOLDER) as never);
    vi.mocked(chunkAudio).mockResolvedValue({ paths: [process.execPath], chunkDurationMs: Infinity });
    const transcribeFile = vi.fn().mockResolvedValue([{ chunkIndex: 0, turns: [] }]);
    vi.mocked(getProvider).mockReturnValue({ name: 'x', transcribeFile });
    const { retryJob } = await import('../../src/main/transcription/runner');
    return { jobs, getProvider, transcribeFile, run: () => retryJob('job-1') };
  }

  it('resumes a submitted job at the provider that holds it, in the same History row', async () => {
    const { jobs, getProvider, transcribeFile, run } = await retry({ provider_job_id: 'tx' });
    await run();
    expect(jobs.createJob).not.toHaveBeenCalled();
    expect(jobs.resetJobForRetry).toHaveBeenCalledWith('job-1', 'assemblyai');
    expect(getProvider).toHaveBeenCalledWith('assemblyai');
    expect(transcribeFile.mock.calls[0][1]).toMatchObject({ resumeId: 'tx', speakerCountHint: { mode: 'exact', count: 4 } });
  });

  describe('when the provider reports a result', () => {
    const result = [{ chunkIndex: 0, turns: [], usage: { kind: 'duration' as const, seconds: 3600 } }];

    it('does not add the cost again if the same result was already counted, but still shows it', async () => {
      const { jobs, transcribeFile, run } = await retry({ provider_job_id: 'tx', duration_s: 3600 as never });
      transcribeFile.mockResolvedValue(result);
      await run();
      expect(jobs.updateJobCost).not.toHaveBeenCalled();
      expect((await getProgressPayloads()).some(p => (p.costUsd ?? 0) > 0)).toBe(true);
    });

    it('adds the cost if the earlier attempt stopped before the result arrived', async () => {
      const { jobs, transcribeFile, run } = await retry({ provider_job_id: 'tx' });
      transcribeFile.mockResolvedValue(result);
      await run();
      expect(jobs.updateJobCost).toHaveBeenCalledTimes(1);
    });

    it('adds the cost if the provider had lost the job and it was submitted again', async () => {
      const { jobs, transcribeFile, run } = await retry({ provider_job_id: 'tx', duration_s: 3600 as never });
      transcribeFile.mockImplementation(async (_file: string, options: { onRemoteJob: (id: string | null) => void }) => {
        options.onRemoteJob(null);
        options.onRemoteJob('tx-2');
        return result;
      });
      await run();
      expect(jobs.updateJobCost).toHaveBeenCalledTimes(1);
    });
  });

  it('uses the provider now chosen in Settings when nothing was submitted', async () => {
    const { getProvider, transcribeFile, run } = await retry({});
    await run();
    expect(getProvider).toHaveBeenCalledWith('elevenlabs');
    expect(transcribeFile.mock.calls[0][1].resumeId).toBeUndefined();
  });

  it('refuses when the audio is gone, leaving the row alone', async () => {
    const { jobs, run } = await retry({ audio_path: 'C:/nowhere/lost.mp3' });
    await expect(run()).rejects.toThrow('audio_missing');
    expect(jobs.resetJobForRetry).not.toHaveBeenCalled();
  });

  it('refuses a job that is not failed', async () => {
    const { run } = await retry({ status: 'done' as never });
    await expect(run()).rejects.toThrow('Only a failed job');
  });
});

describe('explaining failures', () => {
  it.each([
    ['fetch failed', 'network'],
    ['AssemblyAI upload failed: HTTP 401', 'invalid_key'],
    ['API key not configured for provider: openai. Go to Settings to add it.', 'missing_key'],
    ['OpenAI transcription failed: HTTP 429 {"error":{}}', 'quota'],
    ['AssemblyAI create transcript failed: HTTP 400 {"error":"Your current account balance is negative."}', 'quota'],
    ['AssemblyAI poll failed: HTTP 502', 'provider_unavailable'],
    ['AssemblyAI create transcript failed: HTTP 400 ', 'provider_rejected'],
    ['The operation was aborted due to timeout', 'network'],
    ['ffmpeg exited with code 1: Invalid data', 'audio_unreadable'],
    ['Failed to spawn ffmpeg: spawn ffmpeg.exe ENOENT', 'unknown'],
    ['ffmpeg exited with code 1: No space left on device', 'unknown'],
    ["Error invoking remote method 'transcription:retry-job': Error: audio_missing", 'audio_missing'],
    ["Error invoking remote method 'transcription:start-job': Error: Job a is already running", 'busy'],
    // Text stored by 0.2.0 and earlier, still in existing databases.
    ['Cancelled by user', 'cancelled'],
    ['Transcription cancelled', 'cancelled'],
    ['Interrupted by app close', 'interrupted'],
    ['API quota exceeded — check your account', 'quota'],
    ["Cet enregistrement a été interrompu avant d'avoir pu être transcrit.", 'recording_interrupted'],
    ['something else', 'unknown'],
  ])('%s -> %s', async (message, code) => {
    const { classifyTranscriptionError } = await import('../../src/shared/ipc-types');
    expect(classifyTranscriptionError(message)).toBe(code);
  });
});

describe('runner job timeout', () => {
  // Observed risk: a flat 90-minute abort sits under the length of a long meeting, so a
  // 2-4 hour recording would be cancelled partway through however healthy the provider was.
  const MIN = 90 * 60 * 1000;

  it('never drops below 90 minutes, even for an empty or tiny file', async () => {
    const { computeJobTimeoutMs } = await import('../../src/main/transcription/runner');
    expect(computeJobTimeoutMs(0)).toBe(MIN);
    expect(computeJobTimeoutMs(10 * 1024 * 1024)).toBe(MIN); // ~11 min of audio
  });

  it('scales with the length of a long recording', async () => {
    const { computeJobTimeoutMs } = await import('../../src/main/transcription/runner');
    const fourHoursOfMp3 = 4 * 3600 * 16_000; // 128 kbps
    expect(computeJobTimeoutMs(fourHoursOfMp3)).toBe(6 * 3600 * 1000); // 1.5x the audio
    expect(computeJobTimeoutMs(fourHoursOfMp3)).toBeGreaterThan(MIN);
  });
});
