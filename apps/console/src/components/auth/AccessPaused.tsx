import { useEffect, useRef, useState } from 'react';
import { PauseCircle } from 'lucide-react';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { personSignIn } from '@magick-agency/domain/sign-in-number';
import { useAuth } from '../../contexts/AuthContext';

/**
 * Signed in, with every seat paused (docs/mobile-number-sign-in.md MN12): there is no workspace to
 * open, so this stands in place of every signed-in page (`ScopeGate`) until a supervisor turns the
 * access back on. It gives no reason for the pause, because there are several.
 */
export function AccessPaused() {
  const { user, logout, refreshSession } = useAuth();
  const [checking, setChecking] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const signIn = personSignIn(user);
  const heading = useRef<HTMLHeadingElement>(null);
  // It can replace a page under somebody's hands, so focus goes to what it says.
  useEffect(() => { heading.current?.focus(); }, []);

  const checkAgain = async () => {
    setChecking(true);
    setAnswer(null);
    const read = await refreshSession();
    // Turned back on: this screen is already gone, and these do nothing.
    setChecking(false);
    setAnswer(read
      ? 'Your access is still paused. Ask your supervisor to turn it back on.'
      : 'We could not check. Check your internet and try again.');
  };

  return (
    <main className="ph-no-capture" style={{ padding: '3rem 1rem' }}>
      <EmptyState
        icon={<PauseCircle size={40} aria-hidden />}
        title="Your access is paused"
        titleAs="h1"
        titleRef={heading}
        description={
          `${signIn ? `You are signed in with ${signIn}. ` : ''}Your access is paused. Ask your supervisor to turn it back on. `
          + 'Then press “Check again”. Your campaigns and customers are kept.'
        }
        action={
          <>
            <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'center', flexWrap: 'wrap' }}>
              <button type="button" className="btn-primary" onClick={() => void checkAgain()} disabled={checking}>
                {checking ? 'Checking…' : 'Check again'}
              </button>
              <button type="button" className="btn-secondary" onClick={() => void logout()}>
                Sign out
              </button>
            </div>
            <p role="status" style={{ marginTop: '1rem' }}>{answer}</p>
          </>
        }
      />
    </main>
  );
}
