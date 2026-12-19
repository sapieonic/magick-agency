import { Readable } from 'node:stream';
import type * as CoreDispatch from '../../src/api/core-dispatch.js';

/**
 * The `core-dispatch.js` module for a suite that replaces `callCore` with a double.
 *
 * `forwardCore` is built over `callCore` inside the module, so replacing `callCore` alone
 * would leave every pass-through route calling the REAL dispatcher (and throwing, with no
 * internal handler instance registered). This rebuilds it over the double with the
 * module's own `forwardCoreVia`, so the pass-through under test is the real one:
 *
 * ```ts
 * vi.mock('../../../src/api/core-dispatch.js', async (importOriginal) =>
 *   (await import('../../helpers/core-dispatch-double.js')).coreDispatchDouble(
 *     await importOriginal(), mocks.proxyToCore));
 * ```
 *
 * `callCoreStream` (a recording's bytes, docs/security.md SEC84) goes through the same double:
 * it is asked with `rawResponse: true`, as the buffered read was, and its answer's body comes
 * back as a stream. That the real one streams is `test/unit/api/core-dispatch-stream.test.ts`'s.
 */
export function coreDispatchDouble(
  actual: typeof CoreDispatch,
  callCore: (req: CoreDispatch.CoreCallRequest) => Promise<CoreDispatch.CoreCallResult>,
): typeof CoreDispatch {
  const callCoreStream: typeof CoreDispatch.callCoreStream = async (req) => {
    const res = await callCore({ ...req, rawResponse: true });
    const body = res.body;
    const bytes = Buffer.isBuffer(body) ? body
      : typeof body === 'string' ? Buffer.from(body)
        : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    return { status: res.status, headers: res.headers, body: Readable.from([bytes]) };
  };
  return { ...actual, callCore, callCoreStream, forwardCore: actual.forwardCoreVia(callCore) };
}
