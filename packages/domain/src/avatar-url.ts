/**
 * Which profile pictures this product keeps and shows (docs/security.md SEC68, SEC75).
 *
 * A LEAF module: no imports, no I/O. One list for both sides: the server stores a sign-in token's
 * `picture` claim as `users.avatar_url` only when it passes (`auth/firebase-identity.ts`), and the
 * console shows a stored one only when it passes (`components/common/UserAvatar.tsx`), so a row
 * written before the server checked is still not shown. The Content-Security-Policy's `img-src`
 * (`docker/web-headers.mjs`, plain Node at image build, so a copy) allows the same hosts and no
 * others; `apps/server/test/unit/deploy/web-edge.test.ts` holds the copy equal to this list.
 *
 * ── Why a list at all ──────────────────────────────────────────────────────────
 * For a Google account the claim is Google's photo host; for any other account it is whatever
 * the person set on their own Firebase profile, which can be any URL at all. An `<img>` of that
 * URL is a request from every viewer's browser to a server the person chose (the agent picker
 * shows everyone's avatar to the supervisor): a tracking pixel that learns who opened which page,
 * from which address, when.
 */

/** Google's profile-photo hosts. A host added here must be added to `docker/web-headers.mjs`. */
export const AVATAR_IMAGE_HOSTS: readonly string[] = [
  'lh3.googleusercontent.com',
  'lh4.googleusercontent.com',
  'lh5.googleusercontent.com',
  'lh6.googleusercontent.com',
];

/**
 * `url` when it is an https URL on {@link AVATAR_IMAGE_HOSTS} (no userinfo, default port), else
 * null. The URL is returned as given, never re-serialised.
 */
export function allowedAvatarUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || url === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
  return AVATAR_IMAGE_HOSTS.includes(parsed.hostname.toLowerCase()) ? url : null;
}
