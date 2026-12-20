import { describe, expect, it } from 'vitest';
import { erasureSummary, type ErasureSummaryInput as CustomerErasureResponse } from '../src/customerErasure';

const ERASED: CustomerErasureResponse = {
  erased: {
    contacts: 2, attempts: 5, softphone_calls: 1, inbound_calls: 0, call_records: 6,
    voicemails: 0, automation_runs: 0,
  },
  dnc: 'added',
  files_not_deleted: 0,
};

describe('erasureSummary (docs/security.md SEC111)', () => {
  it('names what went, singular and plural, and the DNC entry written', () => {
    expect(erasureSummary(ERASED)).toBe(
      'Deleted 2 roster rows, 5 call attempts, 1 soft-phone call, 6 call records. The number is now on the Do Not Call list.');
  });

  it('nothing stored, already listed, and files left behind', () => {
    const none: CustomerErasureResponse = {
      ...ERASED,
      erased: { ...ERASED.erased, contacts: 0, attempts: 0, softphone_calls: 0, call_records: 0 },
      dnc: 'already_listed',
      files_not_deleted: 2,
    };
    expect(erasureSummary(none)).toBe(
      'No calls or roster rows were stored for this number. The number was already on the Do Not Call list. 2 stored files could not be deleted; the operators have been alerted.');
  });

  it('writes large counts the Indian way', () => {
    expect(erasureSummary({ ...ERASED, erased: { ...ERASED.erased, attempts: 125000 } })).toContain('1,25,000 call attempts');
  });
});
