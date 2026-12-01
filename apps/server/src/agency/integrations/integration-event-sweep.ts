/**
 * The events sweep (`docs/integrations.md` §11, MV120–MV124): MagickVoice's events read with
 * `GET /integrations/v1/events?after=<cursor>` (the port's `listEvents`), as the safety net under the
 * webhook receiver. An event MagickVoice could not deliver (Agency down past its redelivery, a link
 * with no signing secret or no public receiver URL, a delivery refused) is read here and applied
 * through exactly the receiver's path (`applyLinkEvent`): the same account check, the same claim of
 * the event id in `agency_integration_events` (so a pushed and a polled copy are one, whichever comes
 * first), the same forward-only moves and MV113's handling of a send in flight.
 *
 * Started beside the outbox worker and the status check by `startAutomationWorker`
 * (`bootstrap/agency.ts`), so in the primary process only, and stopped with them. Its first pass
 * waits for its interval.
 *
 * ── One pass (every `AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS`, 60 s by default) ─────
 * Claims at most {@link EVENT_SWEEP_LINKS_PER_PASS} connected links not taken in the last interval,
 * the one taken longest ago first (`claimEventSweeps`: each stamped with the claim, its fence), and
 * sweeps them at most {@link EVENT_SWEEP_CONCURRENCY} at a time. Per link:
 *  1. The account's automations off (`agency_automations_enabled`), or the link or its key not usable
 *     now (`openKey`: a failed link, a key that will not open; or another link than the one claimed,
 *     written `not_linked`): held, nothing asked of MagickVoice, the cursor left where it is.
 *  2. At most `eventsMaxPages` pages of `eventsPageSize`, one after another (MagickVoice's per-key
 *     limit is met by one request at a time per link, and a bounded number a pass), each event
 *     applied in order. A page whose every event was judged (applied, unchanged, a duplicate, an
 *     unknown run, ignored, another account's) moves the cursor to the page's `next_cursor` (MV121),
 *     under the pass's claim and only from the cursor it read. A page with an event about a send in
 *     flight (`not_ready`) applies the rest and keeps the cursor before the page: the next pass reads
 *     it again, the events already applied are duplicates, and that one is applied once its run is
 *     recorded or its lease lapses. An apply that throws stops the link with the cursor before the page,
 *     counted on the link as that event's (`events_apply_failed_event_id`; another event's throw
 *     starts the count again at 1 for it); after {@link EVENT_SWEEP_MAX_APPLY_FAILURES} such passes
 *     in a row the next pass goes past THAT event only (`unapplied`, logged by its id, kept in
 *     `events_apply_passed_event_ids` so a pass that reads the page again goes past it uncounted),
 *     and any other event that throws still stops the pass and is counted (MV157). An entry this build
 *     cannot read is judged `unreadable` and gone past (MV121 amended). A page that says there is more
 *     but gives no new cursor is an error (`no_cursor`); a pass that stops at its page bound is
 *     `behind`, not caught up (MV124, MV125 amended).
 *  3. A cursor MagickVoice no longer has (MV122: a `410`, or `400 invalid_request`, `404 not_found`,
 *     `422 validation_failed` on two passes in a row, to a read with a cursor) is dropped, logged at warn and counted
 *     (`cursor_expired`): the next pass reads from the oldest event MagickVoice keeps, so nothing it
 *     still has is skipped; what it no longer has is the status check's to find (MV126).
 *  4. The pass's end is written on the link (`finishEventSweep`): caught up (the time), or why not
 *     (a code; `behind` for a bounded pass; a `429`'s `Retry-After` keeps the link until then). That is
 *     whether events flow for the account (MV125).
 *
 * Never logs the key, a cursor or an event's body: the link, the counts, the codes. Never throws out
 * of a pass. Metrics: `agency_integration_event_sweeps_total{result}`,
 * `agency_integration_events_polled_total{type,result}`.
 */
import { mapWithConcurrency } from '../../utils/concurrency.js';
import { createChildLogger } from '@magick-agency/observability';
import {
  trackIntegrationEventPolled,
  trackIntegrationEventSweep,
  type IntegrationEventPolledResultLabel,
  type IntegrationEventSweepResult,
  type IntegrationEventTypeLabel,
} from '@magick-agency/observability/metrics/agency';
import { agencyIntegrationLinkRepository, type EventSweepFinish, type EventSweepLink } from '../../db/repositories/agency.repository.js';
import { safeEmit } from '../../utils/safe-emit.js';
import { PeriodicPass, withinOrThrow } from './pass-kit.js';
import { applyLinkEvent, defaultLinkEventDeps, eventTypeLabel, type LinkEventDeps, type LinkEventOutcome } from './integration-event-receiver.js';
import { IntegrationTransportError, type IntegrationEvent, type IntegrationEventsPage } from './integration-transport.js';
import type { ActionRunWorkerDeps } from './action-run-worker.js';

const log = createChildLogger({ component: 'integration-event-sweep' });

/** How often a pass runs, by default (`AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS`). */
export const EVENT_SWEEP_INTERVAL_S = 60;
/** A page's size, by default (`AGENCY_AUTOMATION_EVENTS_PAGE_SIZE`; MagickVoice takes 1–100). */
export const EVENT_SWEEP_PAGE_SIZE = 100;
/** The most pages one link is read in one pass, by default (`AGENCY_AUTOMATION_EVENTS_MAX_PAGES`). */
export const EVENT_SWEEP_MAX_PAGES = 10;
/** At most this many links a pass; the rest wait for the next (the claim takes the longest waiting first). */
export const EVENT_SWEEP_LINKS_PER_PASS = 100;
/** At most this many links swept at once. */
export const EVENT_SWEEP_CONCURRENCY = 8;
/** One page read's deadline when none is given (the read budget's 10 s plus 5 s, MV84). */
export const EVENT_SWEEP_READ_TIMEOUT_MS = 15_000;
/** How long `stop()` waits for the pass in flight. */
export const EVENT_SWEEP_STOP_WAIT_MS = 10_000;
/** Passes in a row one event's apply may throw before the sweep goes past that event (MV121 amended, MV157). */
export const EVENT_SWEEP_MAX_APPLY_FAILURES = 5;
/** The longest `Retry-After` the sweep keeps a link for (MV124 amended). */
export const EVENT_SWEEP_MAX_RETRY_AFTER_S = 3600;

/**
 * How long after its last good pass a link's events count as flowing (MV125): three passes, and at
 * least three minutes, so one slow or failed pass does not put the status check back on its full schedule.
 */
export function eventsFreshSeconds(intervalS: number): number {
  return Math.max(3 * intervalS, 180);
}

/** The statements the sweep runs on the link table (the repository; a double in unit tests). */
export interface IntegrationEventSweepRepo {
  claimEventSweeps(limit: number, leaseMs: number): Promise<EventSweepLink[]>;
  moveEventsCursor(linkId: string, claimedAt: Date, from: string | null, to: string | null): Promise<boolean>;
  finishEventSweep(linkId: string, claimedAt: Date, error: string | null, opts?: EventSweepFinish): Promise<boolean>;
}

export interface IntegrationEventSweepDeps extends Pick<ActionRunWorkerDeps, 'transport' | 'resolveApiKey' | 'isEnabled'> {
  repo?: IntegrationEventSweepRepo;
  /** The event's apply: the receiver's own statements ({@link defaultLinkEventDeps}). */
  events?: LinkEventDeps;
}

export interface IntegrationEventSweepOptions {
  intervalS?: number;
  pageSize?: number;
  maxPages?: number;
  linksPerPass?: number;
  concurrency?: number;
  timeoutMs?: number;
  stopWaitMs?: number;
  maxApplyFailures?: number;
}

/** What one pass did: links by how their pass ended, and the events read. */
export type EventSweepPassSummary = Record<IntegrationEventSweepResult | 'claimed' | 'events', number>;

function emit(fn: () => void): void {
  safeEmit('integration-event-sweep', fn);
}

/** Whether a read with a cursor was refused because MagickVoice no longer has the cursor (MV122). */
export function cursorGone(err: unknown): boolean {
  if (!(err instanceof IntegrationTransportError)) return false;
  return err.code === 'invalid_request' || err.code === 'not_found' || err.code === 'validation_failed' || err.status === 410;
}


export class IntegrationEventSweep {
  private readonly loop: PeriodicPass<EventSweepPassSummary>;
  private readonly repo: IntegrationEventSweepRepo;
  private readonly events: LinkEventDeps;
  private readonly intervalMs: number;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private readonly linksPerPass: number;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly maxApplyFailures: number;

  constructor(private readonly deps: IntegrationEventSweepDeps, options: IntegrationEventSweepOptions = {}) {
    this.repo = deps.repo ?? agencyIntegrationLinkRepository;
    this.events = deps.events ?? defaultLinkEventDeps();
    this.intervalMs = (options.intervalS ?? EVENT_SWEEP_INTERVAL_S) * 1000;
    this.pageSize = options.pageSize ?? EVENT_SWEEP_PAGE_SIZE;
    this.maxPages = options.maxPages ?? EVENT_SWEEP_MAX_PAGES;
    this.linksPerPass = options.linksPerPass ?? EVENT_SWEEP_LINKS_PER_PASS;
    this.concurrency = options.concurrency ?? EVENT_SWEEP_CONCURRENCY;
    this.timeoutMs = options.timeoutMs ?? EVENT_SWEEP_READ_TIMEOUT_MS;
    this.maxApplyFailures = options.maxApplyFailures ?? EVENT_SWEEP_MAX_APPLY_FAILURES;
    this.loop = new PeriodicPass(() => this.pass(), {
      name: 'Events sweep', log, stopWaitMs: options.stopWaitMs ?? EVENT_SWEEP_STOP_WAIT_MS,
    });
  }

  /** One pass; a pass already running is answered by that pass. Never throws. */
  tick(): Promise<EventSweepPassSummary> {
    return this.loop.tick();
  }

  start(): void {
    this.loop.start(this.intervalMs);
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  private async pass(): Promise<EventSweepPassSummary> {
    const summary: EventSweepPassSummary = {
      claimed: 0, events: 0, caught_up: 0, bounded: 0, stalled: 0, held: 0, cursor_expired: 0, error: 0, fenced: 0,
    };
    let links: EventSweepLink[];
    try {
      // A link is taken at most once an interval (less a second, so a pass a little early still takes it).
      links = await this.repo.claimEventSweeps(this.linksPerPass, Math.max(1_000, this.intervalMs - 1_000));
    } catch (err) {
      log.warn({ err }, 'Events sweep could not claim links; the next pass will retry');
      return summary;
    }
    summary.claimed = links.length;
    // At most `concurrency` links at a time; a link's failure is its own (caught here), never the pass's.
    const sweepOne = async (link: EventSweepLink): Promise<void> => {
      let result: IntegrationEventSweepResult;
      try {
        result = await this.sweepLink(link, summary);
      } catch (err) {
        // A gate, key or write that threw: the cursor stays where it was; the next pass reads again.
        log.warn({ err: err instanceof Error ? { name: err.name } : null, linkId: link.id }, 'Events sweep failed on a link; its cursor is kept');
        await this.repo.finishEventSweep(link.id, link.events_claimed_at, 'internal_error').catch(() => {});
        result = 'error';
      }
      summary[result] += 1;
      emit(() => trackIntegrationEventSweep(result));
    };
    if (this.concurrency >= 1) await mapWithConcurrency(links, this.concurrency, sweepOne);
    if (links.length > 0) log.info(summary, 'Events sweep pass');
    return summary;
  }

  private async sweepLink(link: EventSweepLink, summary: EventSweepPassSummary): Promise<IntegrationEventSweepResult> {
    let cursor = link.events_cursor;
    // The events at the link's cursor gone past (MV157): those gone past before, and any this pass.
    // Written with the pass's end only while the cursor is still the one they are at.
    const passed = new Set(link.events_apply_passed_event_ids);
    let passedMore = false;
    const finish = (error: string | null, opts: EventSweepFinish = {}) =>
      this.repo.finishEventSweep(link.id, link.events_claimed_at, error, {
        ...opts, ...(passedMore && cursor === link.events_cursor ? { passedEventIds: [...passed] } : {}),
      });
    // Whether an apply threw this pass (one gone past included). A pass that applied and ended with
    // nothing thrown starts the failures in a row again (`appliedClean`, MV121 amended).
    let threw = false;
    const clean = () => ({ appliedClean: !threw });
    if (!(await this.deps.isEnabled(link.tenant_id, link.account_id))) {
      await finish('automations_disabled');
      return 'held';
    }
    const opened = await this.deps.resolveApiKey(link.tenant_id, link.account_id);
    if (opened.kind !== 'key') {
      await finish(opened.kind);
      return 'held';
    }
    // The account's live link is another than the one claimed (a Disconnect, then a Connect): this one
    // is not linked any more, and is said so; the live one has its own turn.
    if (!opened.keyRef.startsWith(`${link.id}:`)) {
      await finish('not_linked');
      return 'held';
    }

    for (let page = 0; page < this.maxPages; page += 1) {
      let answer: IntegrationEventsPage;
      try {
        answer = await withinOrThrow(
          this.deps.transport.listEvents(opened.apiKey, { ...(cursor === null ? {} : { after: cursor }), limit: this.pageSize }),
          this.timeoutMs,
          () => new IntegrationTransportError({ code: 'timeout', message: 'the events read took too long', retryable: true }),
        );
      } catch (err) {
        return this.readFailed(link, cursor, err, finish);
      }

      // MV121 amended: an entry this build cannot read is judged (counted, logged by its id only) and
      // never holds the cursor; its run, if it names one, is the status check's to find.
      for (const entry of answer.unreadable) {
        summary.events += 1;
        emit(() => trackIntegrationEventPolled('none', 'unreadable'));
        log.warn({ linkId: link.id, eventId: entry.id }, 'Events sweep read an entry it cannot read as an event; gone past');
      }

      // MV121 amended, MV157: only the event whose apply threw on `maxApplyFailures` passes in a row
      // is gone past (and one gone past before at this cursor, never counted again); any other throw
      // stops the pass with the cursor before the page, counted as that event's. The page is the
      // cursor's own (the first, the cursor unmoved): a move starts the count again.
      const atStoredCursor = page === 0 && cursor === link.events_cursor;
      const goesPast = (eventId: string) => atStoredCursor && (passed.has(eventId)
        || (eventId === link.events_apply_failed_event_id && link.events_apply_failures >= this.maxApplyFailures));
      let stalled = false;
      for (const event of answer.data) {
        summary.events += 1;
        let outcome: LinkEventOutcome | 'unapplied';
        try {
          outcome = await applyLinkEvent(link, event, this.events);
        } catch (err) {
          if (!goesPast(event.id)) {
            emit(() => trackIntegrationEventPolled(eventTypeLabel(event), 'error'));
            log.warn({ err: err instanceof Error ? { name: err.name } : null, linkId: link.id, eventId: event.id },
              'Events sweep could not apply an event; its cursor is kept and the next pass tries again');
            await finish('apply_failed', { failedEventId: event.id });
            return 'error';
          }
          outcome = 'unapplied';
          threw = true;
          if (!passed.has(event.id)) {
            passed.add(event.id);
            passedMore = true;
            log.warn({ err: err instanceof Error ? { name: err.name } : null, linkId: link.id, eventId: event.id, passes: link.events_apply_failures },
              'Events sweep could not apply an event pass after pass; gone past, its run left to the status check');
          }
        }
        const label = outcome as IntegrationEventPolledResultLabel;
        emit(() => trackIntegrationEventPolled(eventTypeLabel(event), label));
        if (outcome === 'not_ready') stalled = true;
        if (outcome === 'account_mismatch') log.warn({ linkId: link.id, eventId: event.id }, 'Events sweep read an event of another MagickVoice account; ignored');
      }
      if (stalled) {
        // MV121: the cursor never passes an event that was not applied. The sweep works: caught up but for it.
        await finish(null, clean());
        return 'stalled';
      }
      const from = cursor;
      const to = answer.next_cursor;
      if (to !== null && to !== from) {
        if (!(await this.repo.moveEventsCursor(link.id, link.events_claimed_at, from, to))) return 'fenced';
        cursor = to;
      }
      // MV158: a page that does not say `has_more` has more while its cursor moves on, so it never
      // ends the read early; the page that moves it no further is the last.
      const more = answer.has_more ?? (to !== null && to !== from);
      if (!more) {
        await finish(null, clean());
        return 'caught_up';
      }
      // More, and no way on (MV124 amended): an error, never "caught up".
      if (to === null || to === from) {
        log.warn({ linkId: link.id }, 'MagickVoice said it has more events but gave no new cursor; the next pass reads again');
        await finish('no_cursor', clean());
        return 'error';
      }
    }
    // MV125 amended: answered, but behind: not flowing until a pass catches up.
    await finish('behind', clean());
    return 'bounded';
  }

  /**
   * A read that failed (MV122, MV124 amended). With a cursor, a `410` drops it at once, and a `400`,
   * `404` or `422` drops it only when the pass before was refused the same cursor too
   * (`cursor_refused`): one odd answer never sends a link back to MagickVoice's oldest event. A `429`
   * keeps the link until MagickVoice's `Retry-After` (at most an hour). Anything else: its code.
   */
  private async readFailed(
    link: EventSweepLink, cursor: string | null, err: unknown,
    finish: (error: string | null, opts?: { retryAfterSeconds?: number | null }) => Promise<boolean>,
  ): Promise<IntegrationEventSweepResult> {
    const code = err instanceof IntegrationTransportError ? err.code : 'unexpected_error';
    const status = err instanceof IntegrationTransportError ? err.status : null;
    if (cursor !== null && cursorGone(err)) {
      const confirmed = status === 410 || (link.events_poll_error === 'cursor_refused' && cursor === link.events_cursor);
      if (!confirmed) {
        log.warn({ linkId: link.id, code, status }, 'MagickVoice refused the events cursor; it is dropped if the next pass is refused too');
        await finish('cursor_refused');
        return 'error';
      }
      // MV122: from MagickVoice's oldest event next time. The cursor itself is never logged.
      const dropped = await this.repo.moveEventsCursor(link.id, link.events_claimed_at, cursor, null);
      log.warn({ linkId: link.id, code, status, dropped }, 'MagickVoice no longer has the events cursor; the sweep starts again from its oldest event');
      await finish('cursor_expired');
      return dropped ? 'cursor_expired' : 'fenced';
    }
    const retryAfterSeconds = code === 'rate_limited' && err instanceof IntegrationTransportError && err.retryAfterSeconds
      ? Math.min(err.retryAfterSeconds, EVENT_SWEEP_MAX_RETRY_AFTER_S) : null;
    log.warn({ linkId: link.id, code, status, retryAfterSeconds }, 'Events sweep could not read MagickVoice\'s events; the next pass will retry');
    await finish(code, { retryAfterSeconds });
    return 'error';
  }
}
