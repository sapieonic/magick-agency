import { useState } from 'react';
import { Eraser } from 'lucide-react';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { ErasureDncChoice } from '@magick-agency/web-ui/components/ErasureDncChoice';
import { ERASURE_IN_PROGRESS_TEXT, erasureSummary } from '@magick-agency/web-ui/customerErasure';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { eraseCustomerNumber } from '../../../api/customerHistory';
import { ApiError } from '../../../api/client';
import styles from './CustomerHistory.module.css';

/**
 * "Erase this number" (docs/security.md SEC111): under a customer-history answer, for a caller who
 * manages the Do Not Call list (account admin and above; the page shows it only then). Behind a
 * confirm. Erases the search's number in every account where the caller manages the list (an
 * organisation admin: the whole organisation) and, unless the confirm's choice is unticked, puts it
 * on the list for good (SEC113). What is on screen is the history as it was searched: the note says
 * so.
 */
export function CustomerEraseSection({ searchId, display, tenantId, accountId, onErased }: {
  searchId: string;
  display: string;
  tenantId?: string;
  accountId?: string;
  onErased?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [addToDnc, setAddToDnc] = useState(true);
  const [erasing, setErasing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function erase() {
    setConfirming(false);
    setErasing(true);
    setError(null);
    setNote(null);
    try {
      const answer = await eraseCustomerNumber({ search_id: searchId, add_to_dnc: addToDnc }, tenantId, accountId);
      setNote(`${erasureSummary(answer)} The history above is as it was when you searched.`);
      onErased?.();
    } catch (err: unknown) {
      if (err instanceof ApiError && err.statusCode === 409) setError(ERASURE_IN_PROGRESS_TEXT);
      else if (err instanceof ApiError && err.statusCode === 404) setError('This search has expired. Search the number again, then erase it.');
      else setError(getErrorMessage(err, 'Could not erase this number.'));
    } finally {
      setErasing(false);
    }
  }

  return (
    <section className={`card ${styles.section}`} aria-labelledby="customer-erase-heading" data-testid="customer-erase">
      <h2 id="customer-erase-heading" className={styles.sectionTitle}>Erase this number&apos;s data</h2>
      <p className={styles.muted}>
        When the customer asks for their data to be erased. Deletes their roster rows, calls, recording links,
        transcripts, analyses and voicemails in the accounts you manage. You choose whether the number also goes on the
        Do Not Call list. The audit trail is kept.
      </p>
      {error && <p className={styles.fieldError} role="alert">{error}</p>}
      {note && <p className={styles.note} role="status" data-testid="customer-erase-note">{note}</p>}
      {!note && (
        <div>
          <button type="button" className="btn-danger" onClick={() => { setAddToDnc(true); setConfirming(true); }} disabled={erasing}>
            <Eraser size={14} aria-hidden="true" />
            {erasing ? 'Erasing…' : 'Erase this number'}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title="Erase this number's data?"
        message={`Everything stored about ${display} in the accounts you manage will be deleted. This cannot be undone.`}
        confirmLabel="Erase"
        danger
        onConfirm={() => void erase()}
        onCancel={() => setConfirming(false)}
      >
        <ErasureDncChoice checked={addToDnc} onChange={setAddToDnc} />
      </ConfirmDialog>
    </section>
  );
}
