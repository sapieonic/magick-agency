import { describe, expect, it } from 'vitest';
import { AGENCY_AUTO_DISPOSITION_OUTCOMES } from '@magick-agency/contracts/agency';
import { autoDispositionRefusal, isAutoDispositionOutcome, outcomeSuppresses } from '../../../src/auto-disposition';

describe('isAutoDispositionOutcome (OD2)', () => {
  it('accepts exactly the seven unanswered outcomes (`machine` since answering-machine detection, `unreachable` since SO1; OD2 amended)', () => {
    const all = ['connected', 'no_answer', 'busy', 'unreachable', 'failed', 'invalid', 'abandoned', 'machine',
      'agent_disconnected', 'orphaned', 'canceled', 'ringing', ''];
    expect(all.filter(isAutoDispositionOutcome)).toEqual([...AGENCY_AUTO_DISPOSITION_OUTCOMES]);
    expect(isAutoDispositionOutcome('machine')).toBe(true);
    expect(isAutoDispositionOutcome('unreachable')).toBe(true);
  });
});

describe('autoDispositionRefusal (OD3)', () => {
  const catalog = [
    { code: 'retry_later', label: 'Retry later' },
    { code: 'callback', label: 'Callback', requires_datetime: true, retry: { max_attempts: 2 } },
    { code: 'do_not_call', label: 'Do not call', suppress: true },
    { code: 'sale', label: 'Sale', terminal: true },
  ];

  it('allows a plain, a callback or a retrying entry: an automatic outcome is a label only', () => {
    expect(autoDispositionRefusal(catalog, 'retry_later')).toBeNull();
    expect(autoDispositionRefusal(catalog, 'callback')).toBeNull();
  });

  it('refuses a code the catalog lacks, one that suppresses, one that is terminal', () => {
    expect(autoDispositionRefusal(catalog, 'gone')).toBe('missing');
    expect(autoDispositionRefusal(catalog, 'do_not_call')).toBe('suppress');
    expect(autoDispositionRefusal(catalog, 'sale')).toBe('terminal');
    // PT11: an unanswered call cannot carry a promise to pay.
    expect(autoDispositionRefusal([{ code: 'ptp', label: 'Promised to pay', requires_promise: true }], 'ptp'))
      .toBe('promise');
  });

  it('reads the FIRST entry with the code, as every catalog lookup does', () => {
    expect(autoDispositionRefusal([{ code: 'x', label: 'X' }, { code: 'x', label: 'X', suppress: true }], 'x')).toBeNull();
    expect(autoDispositionRefusal([{ code: 'x', label: 'X', terminal: true }, { code: 'x', label: 'X' }], 'x')).toBe('terminal');
  });

  it('is safe on a malformed catalog', () => {
    expect(autoDispositionRefusal(null, 'x')).toBe('missing');
    expect(autoDispositionRefusal({ x: 1 }, 'x')).toBe('missing');
    expect(autoDispositionRefusal([null, 3, 'x', { code: 'x', suppress: 'yes' }], 'x')).toBeNull();
  });
});

describe('outcomeSuppresses (docs/integrations.md MV51)', () => {
  const catalog = [
    { code: 'will_pay', label: 'Will pay' },
    { code: 'do_not_call', label: 'Do not call', suppress: true },
    { code: 'twice', label: 'First', suppress: false },
    { code: 'twice', label: 'Second', suppress: true },
  ];

  it('true only for an entry that suppresses, the first with the code deciding', () => {
    expect(outcomeSuppresses(catalog, 'do_not_call')).toBe(true);
    expect(outcomeSuppresses(catalog, 'will_pay')).toBe(false);
    expect(outcomeSuppresses(catalog, 'twice')).toBe(false);
  });

  it('false for no code, an unknown code, and anything that is not a catalog', () => {
    expect(outcomeSuppresses(catalog, null)).toBe(false);
    expect(outcomeSuppresses(catalog, 'no_disposition')).toBe(false);
    expect(outcomeSuppresses(null, 'do_not_call')).toBe(false);
    expect(outcomeSuppresses([{ code: 'x', suppress: 'yes' }], 'x')).toBe(false);
  });
});

describe('outcomeLabel (the automation rules\' disposition_label fact, MV64)', async () => {
  const { outcomeLabel } = await import('../../../src/auto-disposition');
  it('the first entry\'s label, trimmed; none for no code, a missing code or a blank label', () => {
    const catalog = [{ code: 'will_pay', label: ' Will pay ' }, { code: 'will_pay', label: 'Second' }, { code: 'blank', label: ' ' }];
    expect(outcomeLabel(catalog, 'will_pay')).toBe('Will pay');
    expect(outcomeLabel(catalog, 'gone')).toBeNull();
    expect(outcomeLabel(catalog, 'blank')).toBeNull();
    expect(outcomeLabel(catalog, null)).toBeNull();
    expect(outcomeLabel('not a list', 'will_pay')).toBeNull();
  });
});
