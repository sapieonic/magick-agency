import { describe, it, expect } from 'vitest';
import { AVATAR_IMAGE_HOSTS, allowedAvatarUrl } from '../../src/avatar-url';

/**
 * The profile pictures this product keeps and shows (docs/security.md SEC68, SEC75): the server's
 * write and the console's avatar both run this rule.
 */
describe('allowedAvatarUrl', () => {
  it.each(AVATAR_IMAGE_HOSTS)('keeps an https picture on %s, as given', (host) => {
    const url = `https://${host}/a/ACg8ocK=s96-c`;
    expect(allowedAvatarUrl(url)).toBe(url);
  });

  it('reads the host without regard to case', () => {
    expect(allowedAvatarUrl('https://LH3.GoogleUserContent.com/a/x')).toBe('https://LH3.GoogleUserContent.com/a/x');
  });

  it.each([
    'https://tracker.example/p.gif?u=asha',
    'http://lh3.googleusercontent.com/a/abc',
    'https://lh3.googleusercontent.com.evil.example/a',
    'https://evil.example@lh3.googleusercontent.com/a',
    'https://user:pass@lh3.googleusercontent.com/a',
    'https://lh3.googleusercontent.com:8443/a',
    'https://googleusercontent.com/a',
    'https://lh7.googleusercontent.com/a',
    'javascript:alert(1)',
    'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    '//lh3.googleusercontent.com/a',
    'not a url',
    '',
  ])('refuses %j', (url) => {
    expect(allowedAvatarUrl(url)).toBeNull();
  });

  it('refuses no value', () => {
    expect(allowedAvatarUrl(null)).toBeNull();
    expect(allowedAvatarUrl(undefined)).toBeNull();
  });
});
