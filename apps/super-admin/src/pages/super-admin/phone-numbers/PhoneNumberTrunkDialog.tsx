import { useState } from 'react';
import type { PhoneNumber } from '@magick-agency/contracts/api/platform/super-admin';
import type { GossipTrunk } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import { Modal } from '@magick-agency/web-ui/components/Modal';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { moveNumberToTrunk } from '../../../api/super-admin';
import styles from '../SAPhoneNumbersPage.module.css';

/** A trunk as the pickers name it: its name, whom it is reserved for, and that it is off. */
export function trunkChoiceName(t: GossipTrunk): string {
  return `${t.label}${t.tenant_id ? ` (only ${t.tenant_name ?? t.tenant_id})` : ''}${t.enabled ? '' : ', off'}`;
}

/** "Move to another trunk", "Choose a trunk" for a number on none, or "Restore number" for a deleted one (docs/gossip.md GS2): new calls from the number go out on the chosen trunk. */
export function PhoneNumberTrunkDialog({ phone, trunks, onClose, onMoved }: {
  phone: PhoneNumber;
  /** Null: not readable. */
  trunks: GossipTrunk[] | null;
  onClose: () => void;
  onMoved: () => void;
}) {
  const [trunkId, setTrunkId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = (trunks ?? []).find((t) => t.id === phone.gossip_trunk_id);
  const restore = phone.status === 'deleted';
  // Nobody can call on a trunk whose tenant is deleted.
  const others = (trunks ?? []).filter((t) => t.id !== phone.gossip_trunk_id && !t.tenant_deleted);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await moveNumberToTrunk(phone.id, { gossip_trunk_id: trunkId, ...(restore ? { restore } : {}) });
      onMoved();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : restore ? 'Failed to restore the number' : 'Failed to move the number');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={restore ? 'Restore number' : phone.gossip_trunk_id ? 'Move to another trunk' : 'Choose a trunk'}
      subtitle={phone.phone_number}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="move-trunk-form" className="btn-primary" disabled={saving || trunkId === ''}>{restore ? (saving ? 'Restoring…' : 'Restore number') : saving ? 'Moving…' : 'Move number'}</button>
        </>
      }
    >
      <form id="move-trunk-form" onSubmit={submit} className={styles.form}>
        {now && <p className={styles.fieldHint}>Now on: {trunkChoiceName(now)}</p>}
        <div className={styles.field}>
          <label htmlFor="move-trunk">{now ? 'New trunk' : 'Trunk'}</label>
          <select id="move-trunk" value={trunkId} onChange={(e) => setTrunkId(e.target.value)} required>
            <option value="">Select a trunk…</option>
            {others.map((t) => <option key={t.id} value={t.id}>{trunkChoiceName(t)}</option>)}
          </select>
          <p className={styles.fieldHint}>
            {trunks === null
              ? 'The trunks could not be loaded. Close this and open it again to retry.'
              : restore ? 'The number is active again and its calls go out on this trunk. Any tenant it is still assigned to can call from it again. The provider must allow it as a caller ID.'
              : 'New calls go out on this trunk. Calls already in progress stay on the old one. The provider must allow this number as a caller ID.'}
          </p>
        </div>
        {error && <div className={styles.error} role="alert"><ErrorText message={error} /></div>}
      </form>
    </Modal>
  );
}
