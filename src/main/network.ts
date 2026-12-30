import { Agent, setGlobalDispatcher } from 'undici';

/**
 * Node's fetch gives up when the response has not started 300 seconds after the request
 * began, and that clock runs while the body is still being sent. A one-hour meeting on a
 * slow line takes longer than that just to upload, so it failed every time however healthy
 * the connection was. The same 300 seconds apply to a server that is silent mid-answer.
 *
 * Both are lifted for every fetch in the main process. Callers bound their own waits: the
 * job deadline (transcription/runner.ts), and explicit timeouts on polls and summaries.
 */
export function liftFetchTimeouts(): void {
  setGlobalDispatcher(new Agent({ headersTimeout: 0, bodyTimeout: 0 }));
}
