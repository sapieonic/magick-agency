/**
 * Which profile pictures the console shows (docs/security.md SEC68).
 *
 * A person's `avatar_url` is the `picture` claim of their sign-in token, stored as it came. For a
 * Google account it is Google's photo host; for any other account it is whatever the person set
 * on their own Firebase profile, which can be any URL at all. An `<img>` the console renders for
 * that URL is a request from every viewer's browser to a server the person chose (the agent
 * picker shows everyone's avatar to the supervisor): a tracking pixel that learns who opened
 * which page, from which address, when.
 *
 * So only an https URL on Google's profile-photo hosts is shown; anything else shows the initials,
 * as a picture that fails to load already does. The Content-Security-Policy's `img-src`
 * (`docker/web-headers.mjs`) allows the same hosts and no others, so the browser refuses the
 * rest even if a component forgets this check. A host added here must be added there.
 */
export const AVATAR_IMAGE_HOSTS: readonly string[] = [
  'lh3.googleusercontent.com',
  'lh4.googleusercontent.com',
  'lh5.googleusercontent.com',
  'lh6.googleusercontent.com',
];

/** `url` when it is an https URL on {@link AVATAR_IMAGE_HOSTS} (no userinfo, default port), else null. */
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
