import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { UserAvatar, type AvatarUser } from '../../components/common/UserAvatar';

/**
 * The avatar shows the picture when it loads and the initials otherwise: a provider URL that
 * has expired or refuses us must not leave a broken image in the top bar.
 */

const user = (avatar_url: string | null): AvatarUser => ({ display_name: 'Asha Rao', email: 'asha@example.com', avatar_url });

afterEach(() => cleanup());

describe('UserAvatar', () => {
  it('shows the picture, sent with no referrer', () => {
    const { container } = render(<UserAvatar user={user('https://lh3.googleusercontent.com/a/abc=s96-c')} size="sm" />);
    const img = container.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('https://lh3.googleusercontent.com/a/abc=s96-c');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('shows the initials when there is no picture', () => {
    const { container } = render(<UserAvatar user={user(null)} size="sm" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('AR');
  });

  it('falls back to the initials when the picture fails to load, and tries a new picture again', () => {
    const { container, rerender } = render(<UserAvatar user={user('https://lh3.googleusercontent.com/a/old')} size="md" />);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('AR');

    rerender(<UserAvatar user={user('https://lh5.googleusercontent.com/a/new')} size="md" />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://lh5.googleusercontent.com/a/new');
  });

  it.each([
    'https://tracker.example/p.gif?u=asha',
    'http://lh3.googleusercontent.com/a/abc',
    'https://lh3.googleusercontent.com.evil.example/a',
    'https://evil.example@lh3.googleusercontent.com/a',
    'https://lh3.googleusercontent.com:8443/a',
    'javascript:alert(1)',
    'not a url',
  ])('shows the initials, never the picture, for %s (SEC68)', (url) => {
    const { container } = render(<UserAvatar user={user(url)} size="lg" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('AR');
  });
});
