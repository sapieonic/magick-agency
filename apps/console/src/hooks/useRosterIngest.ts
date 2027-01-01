import { useCallback, useEffect, useRef, useState } from 'react';
import {
  analyzeRosterColumns,
  cancelIngestJob,
  downloadRejectedRows,
  downloadSkippedRows,
  getIngestJob,
  getIngestLimits,
  importCheckedFile,
  startRosterIngest,
  uploadCustomerFile,
} from '../api/agencyCampaigns';
import {
  buildIngestRequest,
  initialMapping,
  sameIngestMapping,
  type MappingState,
} from '../utils/agencyColumnMapping';
import { HIGH_REJECTION_RATIO, checkStillImportable, isTerminal } from '../utils/agencyIngestSummary';
import { isWorkbookFile, uploadBaseName, uploadErrorMessage } from '../utils/agencyCustomerFile';
import {
  trackAgencyRosterIngestCompleted,
  trackAgencyRosterIngestFailed,
  trackAgencyRosterIngestStarted,
} from '../analytics/events';
import type {
  AgencyColumnAnalysis,
  AgencyIngestFailureCode,
  AgencyIngestJob,
  AgencyIngestLimits,
  AgencyIngestReasonCode,
  AgencyUploadResponse,
} from '../types/agency-campaign';

/**
 * The eight codes {@link AgencyIngestFailureCode} declares — mirrored here only
 * so `trackAgencyRosterIngestFailed` can tell a recognised whole-file failure
 * from `AgencyIngestJob.error_code`'s wider `| string` (a code this build does
 * not know about yet). An unrecognised code is not sent — the event's `code`
 * field is a closed union, and there is nothing safe to substitute.
 */
const INGEST_FAILURE_CODES: readonly AgencyIngestFailureCode[] = [
  'malformed_csv',
  'phone_column_missing',
  'timezone_column_missing',
  'dedupe_column_missing',
  'too_many_columns',
  'too_many_rows',
  'unsupported_encoding',
  'dnc_unavailable',
];

/** The most common rejection reason, or `null` when nothing was rejected (or
 *  the job predates `rejected_by_reason`). Ties break on the reason itself, so
 *  the answer is stable across polls the way `agencyIngestSummary`'s own
 *  grouping is. */
function topRejectionReason(
  byReason: Partial<Record<AgencyIngestReasonCode, number>> | undefined,
): AgencyIngestReasonCode | null {
  const entries = Object.entries(byReason ?? {}) as [AgencyIngestReasonCode, number][];
  const withCounts = entries.filter(([, count]) => typeof count === 'number' && count > 0);
  if (withCounts.length === 0) return null;
  withCounts.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return withCounts[0]![0];
}

/** How often the ingest job is polled while it runs. */
const POLL_MS = 1500;

export type UploadPhase = 'idle' | 'uploading' | 'analyzing' | 'mapping' | 'ingesting' | 'done';

export interface UseRosterIngestOptions {
  /**
   * Which flow is running this hook — a brand-new campaign's roster (the
   * builder, where `resolveCampaignId` creates the draft on first need) or an
   * addition to one that already exists (the "add contacts" page). Analytics
   * only: the two entry points share this hook's actual ingest behaviour
   * byte-for-byte, and this is purely which event property to stamp on it.
   */
  source: 'builder' | 'top_up';
  /**
   * Resolve the campaign the roster loads into, called at ingest time rather
   * than at mount. The builder creates a draft on first need; the top-up page
   * already knows its id. Returning `undefined` is only valid for a dry run.
   */
  resolveCampaignId: () => Promise<string | undefined>;
  /**
   * The campaign a CHECK compares against, without creating anything: the campaign
   * already known (the Contacts page), or the builder's draft once it exists. A check
   * that names a campaign also reports the rows already in it and the campaign's own
   * Do Not Call entries (IM1); one that names none (a builder with no draft yet) has no
   * roster to compare and says so through its counts.
   */
  peekCampaignId?: () => string | undefined;
  /**
   * Runs **before** the ingest is submitted, once the campaign id is resolved,
   * and its failure **blocks** the ingest — a rejection surfaces as "Could not
   * start the import" and nothing is sent.
   *
   * That ordering is inherited from the builder, deliberately: the hook exists
   * to move the flow without changing it. It also happens to be the ordering
   * this particular caller wants — the builder writes `context_display` here:
   * the customer card's facts picked "On the card" and the name and
   * line-under-name roles (AS19), which are what the agent station's customer
   * card shows. Persisting them after the roster is accepted would leave a
   * window where agents take calls against a card showing the server's guess
   * instead of the facts the operator chose.
   *
   * Named `onIngestStarted`, which reads as after-the-fact and is not. Renaming
   * it is the obvious fix and is deliberately not done here: the name is load
   * bearing in the builder and its tests, and a rename buried in a comment-fix
   * commit is how a behavioural change gets waved through. Filed rather than
   * smuggled.
   */
  onIngestStarted?: (campaignId: string, mapping: MappingState) => Promise<void>;
}

/**
 * The roster ingest flow: upload → analyze → map → ingest → poll.
 *
 * Extracted from `CampaignBuilderPage` so the builder and the "add more
 * contacts" page run the *same* flow rather than two copies of it. This
 * codebase already argues the point for the DNC routes — a second
 * implementation is where normalisation drifts, and the difference is invisible
 * until rows silently fail to load. The polling contract below is exactly the
 * kind of detail that would have been reproduced imperfectly.
 *
 * Two behaviours are load-bearing and must survive any edit here:
 *
 *  - **The first poll is immediate; only later ones wait.** A job that is
 *    already terminal when the 202 arrives must render its real counters, not a
 *    fabricated all-zero summary.
 *  - **Counters are never invented locally.** Every number rendered comes from a
 *    job the API actually served, so a poll failure reports lost contact rather
 *    than claiming the import died — the ingest is still running server-side.
 */
export function useRosterIngest(
  tenantId: string | undefined,
  accountId: string | undefined,
  options: UseRosterIngestOptions,
) {
  const [limits, setLimits] = useState<AgencyIngestLimits | null>(null);
  const [phase, setPhase] = useState<UploadPhase>('idle');
  const [upload, setUpload] = useState<AgencyUploadResponse | null>(null);
  const [analysis, setAnalysis] = useState<AgencyColumnAnalysis | null>(null);
  const [mapping, setMapping] = useState<MappingState | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [job, setJob] = useState<AgencyIngestJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The finished check an import was started from, kept to compare with the import's result (IM2). */
  const [checkJob, setCheckJob] = useState<AgencyIngestJob | null>(null);
  /**
   * The mapping the current check ran with. The server imports a check with the check's own
   * mapping (IM2), so a check only stands for the mapping on screen while the two send the same
   * ingest (`sameIngestMapping`): an edit to the phone, timezone, ignored columns, country code
   * or duplicate key withdraws the review (with its Import). Picking the card's columns does not:
   * the card is campaign config, written as the import starts (AS19, CS9).
   */
  const [checkedMapping, setCheckedMapping] = useState<MappingState | null>(null);
  const [importing, setImporting] = useState(false);
  /** The file being uploaded looks like a workbook: the server reads it before it answers (IM8). */
  const [uploadingWorkbook, setUploadingWorkbook] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  /**
   * An import of a checked file that failed or was stopped, whose check can still be
   * imported (unexpired, and the mapping on screen is the one checked): the next step
   * is to import the check again (IM2).
   */
  const retryable = job !== null && !job.dry_run && (job.status === 'failed' || job.status === 'cancelled')
    && checkJob !== null && checkStillImportable(checkJob) && sameIngestMapping(mapping, checkedMapping);

  // Held in a ref so a caller can pass an inline closure without restarting the
  // poll loop on every render.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  /**
   * The limits the operator is told must be the REAL ones, so they come
   * from the API rather than from a constant here that would go stale.
   */
  useEffect(() => {
    let cancelled = false;
    getIngestLimits(tenantId, accountId)
      .then((value) => {
        if (!cancelled) setLimits(value);
      })
      .catch(() => {
        // A limits failure must not block the upload: the file still has a real
        // server-side limit, and the operator finds out at ingest instead.
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId, accountId]);

  useEffect(() => {
    if (!jobId) return;
    if (job && isTerminal(job.status)) return;
    let cancelled = false;
    const timer = window.setTimeout(
      () => {
        getIngestJob(jobId, tenantId, accountId)
          .then((next) => {
            if (cancelled) return;
            if (next.dry_run && next.status === 'completed' && next.import_job_id) {
              // The check is already imported (a second tab, or a click this tab never
              // saw answered): follow that import rather than offer Import again (IM2).
              setCheckJob(next);
              setJob(null);
              setJobId(next.import_job_id);
              return;
            }
            setJob(next);
            if (isTerminal(next.status)) {
              setPhase('done');
              const source = optionsRef.current.source;
              if (next.status === 'failed') {
                const code = next.error_code;
                if (
                  typeof code === 'string' &&
                  (INGEST_FAILURE_CODES as readonly string[]).includes(code)
                ) {
                  trackAgencyRosterIngestFailed({ source, code: code as AgencyIngestFailureCode, dry_run: next.dry_run });
                }
              } else if (next.status === 'completed' && next.campaign_id && !next.dry_run) {
                // An import only: a check names its campaign (IM1) but imports nothing,
                // so it is a preview, not something to report as "ingested".
                const byReason = next.rejected_by_reason ?? {};
                const rejected = next.rejected;
                const rowsRead = next.rows_read;
                trackAgencyRosterIngestCompleted({
                  campaign_id: next.campaign_id,
                  source,
                  rows_read: rowsRead,
                  accepted: next.accepted,
                  rejected,
                  duplicates: next.duplicates,
                  dnc_suppressed: byReason.dnc_suppressed ?? 0,
                  high_rejection: rowsRead > 0 && rejected / rowsRead >= HIGH_REJECTION_RATIO,
                  // IM3: `?? 0` for a job served before `skipped`.
                  reconciles: next.accepted + (next.skipped ?? 0) + rejected === rowsRead,
                  top_reason: topRejectionReason(byReason),
                });
              }
            }
          })
          .catch((err: unknown) => {
            if (cancelled) return;
            setError(
              `Lost contact with the import — it is still running. ${
                err instanceof Error ? err.message : ''
              }`.trim(),
            );
          });
      },
      job ? POLL_MS : 0,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [jobId, job, tenantId, accountId]);

  const onPickFile = useCallback(
    async (file: File) => {
      setError(null);
      setJob(null);
      setJobId(null);
      setCheckJob(null);
      setPhase('uploading');
      setUploadingWorkbook(isWorkbookFile(file));
      try {
        const uploaded = await uploadCustomerFile(file, tenantId, accountId);
        setUpload(uploaded);
        setPhase('analyzing');
        const columns = await analyzeRosterColumns({ s3_key: uploaded.s3_key }, tenantId, accountId);
        setAnalysis(columns);
        setMapping(initialMapping(columns));
        setPhase('mapping');
      } catch (err: unknown) {
        // The server's words, except a 413 it did not write (nginx's page, Fastify's bare one).
        setError(uploadErrorMessage(err, limits?.max_file_bytes));
        setPhase('idle');
      } finally {
        setUploadingWorkbook(false);
      }
    },
    [tenantId, accountId, limits],
  );

  const startIngest = useCallback(
    async (dryRun: boolean) => {
      if (!mapping || !upload) return;
      setError(null);
      setCheckJob(null);
      setCheckedMapping(dryRun ? mapping : null);
      try {
        const id = dryRun
          ? optionsRef.current.peekCampaignId?.()
          : await optionsRef.current.resolveCampaignId();
        // No campaign to import into, and the host has said why.
        if (!dryRun && !id) return;
        const request = buildIngestRequest(mapping, {
          s3Key: upload.s3_key,
          fileName: upload.file_name,
          ...(id ? { campaignId: id } : {}),
          ...(dryRun ? { dryRun: true } : {}),
        });
        if (!request) return;

        if (!dryRun && id) {
          await optionsRef.current.onIngestStarted?.(id, mapping);
        }

        const roles = Object.values(mapping.roles);
        trackAgencyRosterIngestStarted({
          campaign_id: id ?? null,
          source: optionsRef.current.source,
          dry_run: dryRun,
          // Column headers are contact data — count only, per role: `detail`
          // and `hero` are the columns kept as the contact's variables, `hero`
          // is the subset of those given the agent's big-type treatment.
          column_count: roles.length,
          mapped_variable_count: roles.filter((role) => role === 'detail' || role === 'hero').length,
          hero_field_count: mapping.heroOrder.length,
        });

        const started = await startRosterIngest(request, tenantId, accountId);
        setPhase('ingesting');
        setJob(null);
        setJobId(started.job_id);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Could not start the import.');
      }
    },
    [mapping, upload, tenantId, accountId],
  );

  /**
   * Import the file the finished check validated (IM2): the server re-reads the same
   * stored upload with the check's own mapping, so nothing is uploaded again and the
   * mapping cannot drift from what was checked. The import is a new job, polled like
   * any other; the check is kept to compare its numbers with what the import did.
   *
   * A second click is harmless: the server answers with the first import. A refusal
   * (an import already running into the campaign, a check older than its validity)
   * arrives as the server's own sentence.
   *
   * Also the retry: after an import of the check failed or was stopped, the check is
   * imported again while it is valid (`retryable`); the server lets a failed or
   * cancelled import's check go, and the rows that did land are skipped (IM3).
   */
  const importChecked = useCallback(async () => {
    const check = job?.dry_run ? job : retryable ? checkJob : null;
    if (!check || !check.dry_run || check.status !== 'completed' || !mapping || importing) return;
    if (!sameIngestMapping(mapping, checkedMapping)) {
      // The import would run with the CHECK's mapping while the campaign saved this one.
      setError('The column mapping changed after the check. Check the file again before importing.');
      return;
    }
    setError(null);
    setImporting(true);
    try {
      const id = await optionsRef.current.resolveCampaignId();
      if (!id) return;
      await optionsRef.current.onIngestStarted?.(id, mapping);
      const roles = Object.values(mapping.roles);
      trackAgencyRosterIngestStarted({
        campaign_id: id,
        source: optionsRef.current.source,
        dry_run: false,
        column_count: roles.length,
        mapped_variable_count: roles.filter((role) => role === 'detail' || role === 'hero').length,
        hero_field_count: mapping.heroOrder.length,
      });
      const started = await importCheckedFile(check.job_id, id, tenantId, accountId);
      setCheckJob(check);
      setPhase('ingesting');
      setJob(null);
      setJobId(started.job_id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not start the import.');
    } finally {
      setImporting(false);
    }
  }, [job, checkJob, retryable, mapping, checkedMapping, importing, tenantId, accountId]);

  const onCancelIngest = useCallback(async () => {
    if (!job) return;
    try {
      await cancelIngestJob(job.job_id, tenantId, accountId);
    } catch (err: unknown) {
      // 409 means it already finished — which is information, not a failure to
      // hide: the roster IS loaded.
      setError(err instanceof Error ? err.message : 'Could not stop the import.');
    }
  }, [job, tenantId, accountId]);

  const download = useCallback(async (which: 'rejected' | 'skipped') => {
    if (!job) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const blob = which === 'rejected'
        ? await downloadRejectedRows(job.job_id, tenantId, accountId)
        : await downloadSkippedRows(job.job_id, tenantId, accountId);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      // CSV whatever was uploaded: `Customers.xlsx` → `Customers-rejected-rows.csv`.
      anchor.download = `${uploadBaseName(job.file_name)}-${which}-rows.csv`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setDownloadError(err instanceof Error ? err.message : 'Could not download the report.');
    } finally {
      setDownloading(false);
    }
  }, [job, tenantId, accountId]);
  const onDownloadRejected = useCallback(() => download('rejected'), [download]);
  const onDownloadSkipped = useCallback(() => download('skipped'), [download]);

  /** Back to a clean upload, keeping the campaign context around it. */
  const reset = useCallback(() => {
    setPhase('idle');
    setUpload(null);
    setAnalysis(null);
    setMapping(null);
    setJobId(null);
    setJob(null);
    setCheckJob(null);
    setCheckedMapping(null);
    setError(null);
    setDownloadError(null);
  }, []);

  /**
   * Re-enter a step. Going back to the mapping after a check sets that check aside: its review
   * and its Import belong to the mapping it ran with, so the file is checked again before an
   * import. So does going back after an import that failed or was stopped (its check with it):
   * the next step from the mapping is a new check. A completed import is left as it is.
   */
  const enterPhase = useCallback((next: UploadPhase) => {
    if (next === 'mapping' && job && (job.dry_run || job.status === 'failed' || job.status === 'cancelled')) {
      setJob(null);
      setJobId(null);
      setCheckJob(null);
      setCheckedMapping(null);
    }
    setPhase(next);
  }, [job]);

  // Derived here rather than in each page. Two pages re-deriving "is it still
  // running" off `jobId` and `isTerminal` is two chances to get the
  // no-job-read-yet case wrong, which is the case that renders "Starting…".
  const running = jobId !== null && (!job || !isTerminal(job.status));
  const finished = job !== null && isTerminal(job.status);
  /**
   * A finished, successful check not yet imported: the review, whose next step is
   * Import (IM2). A check that names its import is followed to it by the poll instead.
   */
  const reviewing = finished && job.dry_run && job.status === 'completed' && !job.import_job_id
    && sameIngestMapping(mapping, checkedMapping);

  return {
    limits,
    phase,
    /** Exposed for "back to mapping" — re-entering a step, not a state machine hop. */
    setPhase: enterPhase,
    running,
    finished,
    reviewing,
    retryable,
    checkJob,
    importing,
    uploadingWorkbook,
    importChecked,
    onDownloadSkipped,
    upload,
    analysis,
    mapping,
    setMapping,
    job,
    error,
    setError,
    downloading,
    downloadError,
    onPickFile,
    startIngest,
    onCancelIngest,
    onDownloadRejected,
    reset,
  };
}
