import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import {
  AGENCY_MAX_CELL_BYTES,
  AGENCY_MAX_COLUMNS,
  AGENCY_MAX_RECORD_BYTES,
  AgencyIngestError,
  ingestAgencyCsv,
} from '../../../src/agency/agency-csv-ingest.js';
import { analyzeAgencyCsvColumns } from '../../../src/agency/agency-column-analysis.js';

/**
 * docs/security.md SEC89: csv-parse's `max_record_size` on the ingest and the column analysis.
 * A quote that is never closed used to make the rest of the file one field, held in memory to
 * the end of the upload (up to 512 MiB). Now the file fails, in plain words naming the cause,
 * once one record passes {@link AGENCY_MAX_RECORD_BYTES}, having pulled little more than that
 * from the source; and every row a real file holds (every column at its cell cap) is still
 * read and gets its own verdict.
 */

/** A lazy source: a header, a few good rows, a row whose quote never closes, then `tailBytes` of text. */
function unclosedQuoteSource(tailBytes: number): { stream: Readable; pulled: () => number } {
  let pulled = 0;
  let sent = 0;
  const head = 'Name,Mobile\nAsha,9876500001\nRavi,9876500002\n"Never closed,9876500003\n';
  const slab = 'x'.repeat(64 * 1024) + '\n';
  let headSent = false;
  const stream = new Readable({
    read() {
      if (!headSent) {
        headSent = true;
        pulled += head.length;
        this.push(head);
        return;
      }
      if (sent >= tailBytes) {
        this.push(null);
        return;
      }
      sent += slab.length;
      pulled += slab.length;
      this.push(slab);
    },
  });
  return { stream, pulled: () => pulled };
}

const TAIL = 64 * 1024 * 1024;

describe('the record cap (SEC89)', () => {
  it('is twice the widest row the limits describe', () => {
    expect(AGENCY_MAX_RECORD_BYTES).toBe(2 * AGENCY_MAX_COLUMNS * AGENCY_MAX_CELL_BYTES);
  });

  it('an unclosed quote fails the import as malformed_csv, naming the cause, after reading little past the cap', async () => {
    const source = unclosedQuoteSource(TAIL);
    const err = await ingestAgencyCsv({ source: source.stream, phoneColumn: 'Mobile', onBatch: async () => {} })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(AgencyIngestError);
    expect((err as AgencyIngestError).code).toBe('malformed_csv');
    expect((err as AgencyIngestError).message).toBe(
      'Row 4 of the file is larger than 1,600 KB. This is usually a quote mark (") that is never closed. '
        + 'Fix that row and upload the file again.',
    );
    // Bounded by the cap, not by the file: a few slabs past it, never the 64 MiB that follows.
    expect(source.pulled()).toBeLessThan(AGENCY_MAX_RECORD_BYTES + 4 * 1024 * 1024);
  });

  it('the column analysis fails the same file the same way', async () => {
    const source = unclosedQuoteSource(TAIL);
    const err = await analyzeAgencyCsvColumns({ source: source.stream }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(AgencyIngestError);
    expect((err as AgencyIngestError).code).toBe('malformed_csv');
    expect((err as AgencyIngestError).message).toContain('a quote mark (") that is never closed');
    expect(source.pulled()).toBeLessThan(AGENCY_MAX_RECORD_BYTES + 4 * 1024 * 1024);
  });

  it('a row with every column at its cell cap is still read and imported', async () => {
    const headers = Array.from({ length: AGENCY_MAX_COLUMNS }, (_, i) => (i === 0 ? 'Mobile' : `C${i}`));
    const wide = ['9876500001', ...Array.from({ length: AGENCY_MAX_COLUMNS - 1 }, () => 'y'.repeat(AGENCY_MAX_CELL_BYTES))];
    const file = `${headers.join(',')}\n${wide.join(',')}\n9876500002${',z'.repeat(AGENCY_MAX_COLUMNS - 1)}\n`;
    const summary = await ingestAgencyCsv({
      source: Readable.from([Buffer.from(file)]),
      phoneColumn: 'Mobile',
      onBatch: async () => {},
    });
    // The wide row is read and given its own verdict (over the per-row cap), not a whole-file failure.
    expect(summary.rows_read).toBe(2);
    expect(summary.rejected_by_reason).toEqual({ row_too_large: 1 });
    expect(summary.accepted).toBe(1);
  });

  it('a quoted cell with line breaks, well under the cap, is one row as before', async () => {
    const file = 'Mobile,Notes\n9876500001,"line one\nline two"\n9876500002,ok\n';
    const summary = await ingestAgencyCsv({
      source: Readable.from([Buffer.from(file)]),
      phoneColumn: 'Mobile',
      onBatch: async () => {},
    });
    expect(summary.accepted).toBe(2);
    expect(summary.rejected).toBe(0);
  });
});
