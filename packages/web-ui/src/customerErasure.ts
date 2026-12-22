/**
 * The part of the contract's `CustomerErasureResponse` (`packages/contracts/src/api/agency/
 * customer-erasure.ts`) this reads, stated here because this package does not depend on the
 * contracts: both UIs pass the contract's type, so a field renamed there fails to compile at them.
 */
export interface ErasureSummaryInput {
  erased: {
    contacts: number;
    attempts: number;
    softphone_calls: number;
    inbound_calls: number;
    call_records: number;
    voicemails: number;
    automation_runs: number;
  };
  dnc: 'added' | 'already_listed' | 'not_added';
  files_not_deleted: number;
}

/** What became of the number itself, by the answer's `dnc`. */
const DNC_TEXT: Record<ErasureSummaryInput['dnc'], string> = {
  added: 'The number is now on the Do Not Call list.',
  already_listed: 'The number was already on the Do Not Call list.',
  not_added: 'The number was not added to the Do Not Call list. If it was already on the list, it stays there.',
};

/**
 * What an erasure ("Erase this number", docs/security.md SEC111) deleted, in words, for the console's
 * customer history and the super-admin's Data tab alike. Kinds with nothing deleted are left out.
 */
export function erasureSummary(answer: ErasureSummaryInput): string {
  const e = answer.erased;
  const parts: Array<[number, string, string]> = [
    [e.contacts, 'roster row', 'roster rows'],
    [e.attempts, 'call attempt', 'call attempts'],
    [e.softphone_calls, 'soft-phone call', 'soft-phone calls'],
    [e.inbound_calls, 'inbound call', 'inbound calls'],
    [e.call_records, 'call record', 'call records'],
    [e.voicemails, 'voicemail', 'voicemails'],
    [e.automation_runs, 'automation run', 'automation runs'],
  ];
  const said = parts.filter(([n]) => n > 0).map(([n, one, many]) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`);
  const deleted = said.length > 0 ? `Deleted ${said.join(', ')}.` : 'No calls or roster rows were stored for this number.';
  const files = answer.files_not_deleted > 0
    ? ` ${answer.files_not_deleted} stored file${answer.files_not_deleted === 1 ? '' : 's'} could not be deleted; the operators have been alerted.`
    : '';
  return `${deleted} ${DNC_TEXT[answer.dnc]}${files}`;
}

/** The 409 of either erasure route, in the UIs' words. */
export const ERASURE_IN_PROGRESS_TEXT = 'A call with this number is in progress or being wrapped up. Try again once it has ended.';
