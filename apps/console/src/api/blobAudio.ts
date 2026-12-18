import { ApiError, signalTenantAccess } from './client';
import { buildAuthHeaders } from './authHeaders';
import { captureApiError } from './error-analytics';

/** An audio file fetched for an `<audio>` element, or the copy that says why it cannot play. */
export type BlobAudio = { status: 'ready'; url: string } | { status: 'unavailable'; message: string };

/**
 * An audio route of our own API as a blob URL: the route needs the console's bearer token, which
 * an `<audio src>` cannot send. A refusal whose body's `code` is in `byCode` reads as its words;
 * otherwise a 404 reads as `gone`, anything else as `failed`. The caller revokes the URL when it
 * is done with it. Never throws.
 */
export async function fetchAudioBlobUrl(
  url: string,
  tenantId: string,
  accountId: string | undefined,
  copy: { gone: string; failed: string; byCode?: Readonly<Record<string, string>> },
): Promise<BlobAudio> {
  try {
    const headers = await buildAuthHeaders(tenantId, accountId);
    const res = await fetch(url, { headers });
    // The account hold's header, as `apiFetch` reads it (TA16).
    signalTenantAccess(res, tenantId);
    if (!res.ok) {
      captureApiError(url, res);
      const coded = copy.byCode ? await refusalCodeWords(res, copy.byCode) : undefined;
      if (coded) return { status: 'unavailable', message: coded };
      return { status: 'unavailable', message: res.status === 404 ? copy.gone : copy.failed };
    }
    const blob = await res.blob();
    return { status: 'ready', url: URL.createObjectURL(blob) };
  } catch {
    return { status: 'unavailable', message: copy.failed };
  }
}

/** The words for a refusal's `code` (its JSON body), or undefined when it has none of them. */
async function refusalCodeWords(res: Response, byCode: Readonly<Record<string, string>>): Promise<string | undefined> {
  let code: unknown;
  try {
    code = ((await res.json()) as { code?: unknown } | null)?.code;
  } catch {
    return undefined;
  }
  return typeof code === 'string' && Object.hasOwn(byCode, code) ? byCode[code] : undefined;
}

/**
 * Upload one named audio file (an inbound recording, an abandon clip) and read the JSON answer.
 * Multipart, so it uses `fetch` with the shared auth headers (`apiFetch` would set a JSON content
 * type and break the boundary). The name goes before the file: the server reads the fields that
 * precede it. A refusal throws `ApiError` with the server's body as `details`.
 */
export async function postNamedAudioFile<T>(
  url: string,
  file: File,
  name: string,
  tenantId?: string,
  accountId?: string,
): Promise<T> {
  const form = new FormData();
  if (name.trim()) form.append('name', name.trim());
  form.append('file', file);
  const headers = await buildAuthHeaders(tenantId, accountId);
  const res = await fetch(url, { method: 'POST', headers, body: form });
  if (!res.ok) {
    let details: unknown;
    try {
      details = await res.json();
    } catch {
      details = undefined;
    }
    captureApiError(url, res);
    // A refusal by the account hold (423) updates the banner as `apiFetch`'s would (TA16).
    signalTenantAccess(res, tenantId, details);
    throw new ApiError(res.status, details, res.headers.get('x-request-id') ?? undefined);
  }
  signalTenantAccess(res, tenantId);
  return (await res.json()) as T;
}
