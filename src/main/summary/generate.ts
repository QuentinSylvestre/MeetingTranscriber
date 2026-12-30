import log from 'electron-log';
import { SUMMARY_FALLBACK_MODEL, SUMMARY_MODEL, type SummaryErrorCode } from '../../shared/ipc-types';
import { MUNICIPAL_SUMMARY_PROMPT, summaryInput } from './prompt';
import { summaryJsonSchema, validateSummary, SummaryValidationError, type MeetingSummary } from './schema';

export { SUMMARY_MODEL };
/**
 * The two limits below go together. The golden meeting is ~68k characters and yields
 * about 7.8k output tokens: roughly 115 output tokens per 1k transcript characters. At
 * 300k characters (about five hours of meeting) that is ~34.5k tokens, leaving ~29k for
 * reasoning. A limit is not a cost: only tokens actually produced are billed. This is
 * worked out from that ratio, not measured on a real meeting of that length.
 */
export const MAX_TRANSCRIPT_CHARACTERS = 300_000;
const MAX_OUTPUT_TOKENS = 64_000;
/** Named in summary_error_timeout (renderer/i18n.ts) and the README. */
const TIMEOUT_MS = 20 * 60_000;

export class SummaryError extends Error {
  constructor(readonly code: SummaryErrorCode) { super(code); }
}

export function checkTranscript(transcript: string): void {
  if (!transcript.trim()) throw new SummaryError('empty_transcript');
  if (transcript.length > MAX_TRANSCRIPT_CHARACTERS) throw new SummaryError('transcript_too_long');
}

/**
 * `model`/`onDegrade` overrides are used only by the offline evaluation harness.
 * `onUsage` is also used in production: `ipc/summary.ts`'s `summary:generate` handler
 * passes it to compute and persist the request's real cost.
 */
export interface SummaryOptions {
  model?: string;
  /** Receives each unsupported claim removed during validation. */
  onDegrade?: (reason: string) => void;
  /** Receives the provider's token accounting, when it reports any. */
  onUsage?: (usage: unknown, model: string) => void;
}

interface ResponsePayload {
  status?: string;
  incomplete_details?: { reason?: string };
  error?: { code?: string } | null;
  usage?: unknown;
  output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
}

/**
 * Reads the event stream up to its closing event, which carries the whole response. The
 * request is streamed for that alone: without it nothing arrives until the summary is
 * finished, and a connection that stays silent for minutes is liable to be cut on the way.
 */
async function readFinalResponse(body: ReadableStream<Uint8Array>): Promise<ResponsePayload> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data.startsWith('{')) continue;
      const event = JSON.parse(data) as { type?: string; code?: string; response?: ResponsePayload };
      if (event.type === 'error') {
        log.error(`Summary: provider reported an error while streaming${event.code ? ` (${event.code})` : ''}`);
        throw new SummaryError('interrupted');
      }
      if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type ?? '') && event.response) {
        await reader.cancel().catch(() => {});
        return event.response;
      }
    }
    if (done) {
      log.error('Summary: the stream ended before the response was finished');
      throw new SummaryError('interrupted');
    }
  }
}

/**
 * One billed request, no tools and no persisted provider response. The only second attempt
 * is with the fallback model, after a refusal that comes before any work and is not billed.
 */
export async function generateSummary(
  transcript: string, apiKey: string, durationMs?: number, options: SummaryOptions = {},
): Promise<MeetingSummary> {
  checkTranscript(transcript);
  if (!apiKey.trim()) throw new SummaryError('missing_key');
  // Once accepted, a failure may have been charged and the user must be told so.
  let accepted = false;
  try {
    let model = options.model ?? SUMMARY_MODEL;
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const request = () => fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        model, store: false, stream: true, reasoning: { effort: 'medium' },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        instructions: MUNICIPAL_SUMMARY_PROMPT,
        input: summaryInput(transcript, durationMs),
        text: { format: { type: 'json_schema', name: 'municipal_summary', strict: true, schema: summaryJsonSchema } },
      }),
    });
    // Log the status and the provider's own error code, never the body: it can echo
    // the transcript. Without this a field failure leaves no trace at all.
    const refusalCode = async (refused: Response): Promise<string | undefined> => {
      let code: string | undefined;
      try { code = ((await refused.json()) as { error?: { code?: string } }).error?.code; }
      catch { /* body absent or not JSON */ }
      log.error(`Summary: provider returned HTTP ${refused.status}${code ? ` (${code})` : ''} for ${model}`);
      return code;
    };
    let response = await request();
    if (!response.ok) {
      const code = await refusalCode(response);
      if (code !== 'model_not_found' || model !== SUMMARY_MODEL) throw new SummaryError('provider_error');
      model = SUMMARY_FALLBACK_MODEL;
      log.warn(`Summary: this key has no access to ${SUMMARY_MODEL}, using ${model}`);
      response = await request();
      if (!response.ok) {
        await refusalCode(response);
        throw new SummaryError('provider_error');
      }
    }
    accepted = true;
    if (!response.body) throw new SummaryError('interrupted');
    const payload = await readFinalResponse(response.body);
    if (payload.usage !== undefined) options.onUsage?.(payload.usage, model);
    // Truncation and a server-side failure need different advice: only the first is
    // worth retrying unchanged, so they must not share one error code.
    if (payload.status === 'incomplete') {
      log.error(`Summary: response incomplete (${payload.incomplete_details?.reason ?? 'reason not given'})`);
      throw new SummaryError('incomplete');
    }
    if (payload.status !== 'completed') {
      log.error(`Summary: provider reported status "${payload.status ?? 'missing'}" (${payload.error?.code ?? 'no code'})`);
      throw new SummaryError('interrupted');
    }
    const content = (payload.output ?? []).filter(item => item.type === 'message').flatMap(item => item.content ?? []);
    if (content.some(item => item.type === 'refusal')) {
      log.error('Summary: provider refused the request');
      throw new SummaryError('refused');
    }
    const outputText = content.filter(item => item.type === 'output_text').map(item => item.text ?? '').join('');
    let value: unknown;
    try { value = JSON.parse(outputText); }
    catch { log.error('Summary: provider output was not valid JSON'); throw new SummaryError('invalid_summary'); }
    // Unsupported claims are stripped, not fatal, so the removals are the only record
    // of what the model over-claimed. They must reach the log.
    const removed: string[] = [];
    const summary = validateSummary(value, transcript, durationMs, reason => {
      removed.push(reason);
      options.onDegrade?.(reason);
    });
    for (const reason of removed) log.warn(`Summary: ${reason}`);
    log.info(`Summary: validated ${summary.topics.length} topics, ${removed.length} unsupported claim(s) removed`);
    return summary;
  } catch (error) {
    if (error instanceof SummaryError) throw error;
    if (error instanceof SummaryValidationError) {
      log.error('Summary: local validation rejected the model output');
      throw new SummaryError('invalid_summary');
    }
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) {
      log.error('Summary: request timed out locally; the provider may still bill it');
      throw new SummaryError('timeout');
    }
    log.error(`Summary: request failed (${error instanceof Error ? error.name : 'unknown'})`);
    throw new SummaryError(accepted ? 'interrupted' : 'provider_error');
  }
}
