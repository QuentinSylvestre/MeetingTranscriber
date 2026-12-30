import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateSummary, MAX_TRANSCRIPT_CHARACTERS, SUMMARY_MODEL } from '../../src/main/summary/generate';
import { SUMMARY_FALLBACK_MODEL } from '../../src/shared/ipc-types';
import { summaryTranscript, summaryFilename } from '../../src/main/summary/transcript';

const transcript = '[00:00:01] Alice: Les travaux sont terminés.';
const summary = { meetingInfo: { date: null, dateEvidence: null, startTime: null, startTimeEvidence: null,
      endTime: null, endTimeEvidence: null, secretary: null, secretaryEvidence: null,
      present: [], absentOrExcused: [] },
  topics: [{ title: 'Travaux', category: 'follow_up', renderHint: 'standard', previousMinutes: null,
    context: 'Les travaux sont terminés.', discussion: [], objections: [], alternatives: [], conclusion: null,
    decision: null, actions: [], openPoints: [], verificationNotes: [] }] };
/** The provider's event stream, cut into small pieces so events straddle reads. */
const stream = (text: string) => new Response(new ReadableStream({
  start(controller) {
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    controller.close();
  },
}));
const event = (value: { type: string }) => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const response = (value: { status?: string }) => stream(
  event({ type: 'response.created' }) + event({ type: `response.${value.status}`, response: value } as { type: string }));
const completed = (text = JSON.stringify(summary)) => ({ status: 'completed',
  output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
afterEach(() => vi.unstubAllGlobals());

describe('single-pass summary provider', () => {
  it('uses strict native structured output, validates locally, and disables storage', async () => {
    const fetch = vi.fn().mockResolvedValue(response(completed()));
    vi.stubGlobal('fetch', fetch);
    expect(await generateSummary(transcript, 'test-placeholder')).toEqual(summary);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/responses');
    const body = JSON.parse(request.body);
    expect(body.model).toBe(SUMMARY_MODEL);
    expect(body.store).toBe(false);
    expect(body.reasoning).toEqual({ effort: 'medium' });
    expect(body.temperature).toBeUndefined();
    expect(body.stream).toBe(true);
    expect(body.max_output_tokens).toBe(64_000);
    expect(body.tools).toBeUndefined();
    expect(body.text.format).toMatchObject({ type: 'json_schema', strict: true });
    expect(JSON.parse(body.input).transcript).toBe(transcript);
    expect(request.signal).toBeInstanceOf(AbortSignal);
  });
  it.each([
    [completed('not json'), 'invalid_summary'],
    [completed('{"topics":[]}'), 'invalid_summary'],
    [{ status: 'incomplete', output: [] }, 'incomplete'],
    // A server-side failure is not truncation: retrying it unchanged just bills again.
    [{ status: 'failed', output: [] }, 'interrupted'],
    [{ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal' }] }] }, 'refused'],
  ])('rejects invalid, incomplete and refused responses', async (payload, error) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(payload as { status: string })));
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(error as string);
  });
  const refused = (status: number, code: string) => ({ ok: false, status, json: async () => ({ error: { code } }) });
  it('uses the previous model when the key has no access to the current one, and reports which was billed', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(refused(403, 'model_not_found'))
      .mockResolvedValueOnce(response({ ...completed(), usage: { input_tokens: 1 } } as never));
    vi.stubGlobal('fetch', fetch);
    const onUsage = vi.fn();
    expect(await generateSummary(transcript, 'test-placeholder', undefined, { onUsage })).toEqual(summary);
    expect(fetch.mock.calls.map(call => JSON.parse(call[1].body).model)).toEqual([SUMMARY_MODEL, SUMMARY_FALLBACK_MODEL]);
    expect(onUsage).toHaveBeenCalledWith({ input_tokens: 1 }, SUMMARY_FALLBACK_MODEL);
  });
  it('does not switch model for any other refusal', async () => {
    const fetch = vi.fn().mockResolvedValue(refused(429, 'insufficient_quota'));
    vi.stubGlobal('fetch', fetch);
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(/^provider_error$/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('never takes a stream that stops early, or reports an error, for a summary', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stream(event({ type: 'response.created' }))));
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(/^interrupted$/);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stream(event({ type: 'error' }))));
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(/^interrupted$/);
  });
  it('says a connection lost after acceptance may have been charged, unlike one never made', async () => {
    const dropped = new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError('terminated')); } }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(dropped));
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(/^interrupted$/);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(/^provider_error$/);
  });
  it('does not expose provider error bodies or retry billable failures', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, text: () => 'PRIVATE TRANSCRIPT' });
    vi.stubGlobal('fetch', fetch);
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(/^provider_error$/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('maps timeouts without leaking request details', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('private data', 'TimeoutError')));
    await expect(generateSummary(transcript, 'test-placeholder')).rejects.toThrow(/^timeout$/);
  });
  it('rejects empty, oversized and unconfigured requests before sending', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(generateSummary(' ', 'test-placeholder')).rejects.toThrow('empty_transcript');
    await expect(generateSummary('x'.repeat(MAX_TRANSCRIPT_CHARACTERS + 1), 'test-placeholder')).rejects.toThrow('transcript_too_long');
    await expect(generateSummary(transcript, '')).rejects.toThrow('missing_key');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('summary transcript snapshot', () => {
  it('uses edited text and chunk-specific renamed speakers in timestamp order', () => {
    const turn = { id: 't1', job_id: 'j', chunk_index: 0, speaker_label: 'Speaker 1', start_ms: 1000,
      end_ms: 2000, text: 'Texte corrigé', original_text: 'Texte original' };
    const input = summaryTranscript([{ ...turn, chunk_index: 1, start_ms: 4000 }, turn], [
      { job_id: 'j', chunk_index: 0, speaker_label: 'Speaker 1', display_name: 'Alice' },
      { job_id: 'j', chunk_index: 1, speaker_label: 'Speaker 1', display_name: 'Bob' },
    ]);
    expect(input).toBe('[00:00:01] Alice: Texte corrigé\n[00:00:04] Bob: Texte corrigé');
    expect(input).not.toContain('original');
  });
  it('gives unrenamed speakers a French name, so the French summary can quote it', () => {
    const turn = { id: 't1', job_id: 'j', chunk_index: 0, speaker_label: 'Speaker A', start_ms: 1000,
      end_ms: 2000, text: 'Bonjour', original_text: 'Bonjour' };
    expect(summaryTranscript([turn], [])).toBe('[00:00:01] Intervenant A: Bonjour');
  });
  it('keeps document filenames safe on Windows', () => {
    expect(summaryFilename('CON')).toBe('Compte rendu - CON.docx');
    expect(summaryFilename('séance: 2026/09')).toBe('Compte rendu - séance_ 2026_09.docx');
  });
});
