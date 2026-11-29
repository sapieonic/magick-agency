/**
 * What the automation worker (`action-run-worker.ts`) and the status check
 * (`action-run-status-check.ts`) share: a periodic pass that never overlaps itself and stops within
 * a bound, one ask per key in a pass, the accounts run side by side with each account's runs in
 * order, a deadline that becomes the port's own `timeout`, and the small readers of MagickVoice's
 * answers.
 */
import { withTimeoutOr } from '../../utils/with-timeout.js';
import { MAGICKVOICE_MESSAGE_STATUSES, type MagickVoiceMessageStatus } from './integration-transport.js';

/**
 * `ask()` once per `key` in a pass, its promise shared by every run of that key. One that rejects
 * is dropped, so the next run asks again rather than being answered from the cache (MV36).
 */
export function askOnce<T>(cache: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached;
  const asked = ask();
  cache.set(key, asked);
  asked.catch(() => { if (cache.get(key) === asked) cache.delete(key); });
  return asked;
}

/** A time MagickVoice sent, or null when it sent none or one that does not read. */
export function dateOrNull(iso: string | null | undefined): Date | null {
  if (typeof iso !== 'string') return null;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** MagickVoice's word for a message when it is one of v1's, else null (a newer word is not stored). */
export function knownStatus(status: string): MagickVoiceMessageStatus | null {
  return (MAGICKVOICE_MESSAGE_STATUSES as readonly string[]).includes(status) ? status as MagickVoiceMessageStatus : null;
}

/** What a pass logs with (a child logger). */
export interface PassLog {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

const TIMED_OUT: unique symbol = Symbol('timed out');

/** `work`, or `timedOut()` thrown once `ms` have passed (the work itself is left to finish or not). */
export async function withinOrThrow<T>(work: Promise<T>, ms: number, timedOut: () => Error): Promise<T> {
  const answer = await withTimeoutOr(work, ms, TIMED_OUT);
  if (answer === TIMED_OUT) throw timedOut();
  return answer;
}

/**
 * `each(item)` for every item, the groups (`groupOf`: an account) side by side and each group's
 * items one after another in the order given, so one slow account never holds up another, and an
 * account's runs keep their order (its pace, its fences).
 */
export async function eachByGroup<T>(items: readonly T[], groupOf: (item: T) => string, each: (item: T) => Promise<void>): Promise<void> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = groupOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  await Promise.all([...groups.values()].map(async (group) => {
    for (const item of group) await each(item);
  }));
}

/**
 * A pass run every `intervalMs`, never two at once (a tick while one runs is answered by it), and
 * stopped within `stopWaitMs`: what is still in flight then is left to its leases, and said so.
 */
export class PeriodicPass<S> {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<S> | null = null;

  constructor(
    private readonly pass: () => Promise<S>,
    private readonly o: { name: string; log: PassLog; stopWaitMs: number },
  ) {}

  /** One pass. A pass already running is answered by that pass, so two never overlap. */
  tick(): Promise<S> {
    this.inFlight ??= this.pass().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  start(intervalMs: number): void {
    if (this.timer) return;
    // A pass never throws; the catch is the last resort, so a bug can never be an unhandled rejection.
    this.timer = setInterval(() => {
      this.tick().catch((err: unknown) => this.o.log.error({ err }, `${this.o.name} pass threw; the next pass runs as usual`));
    }, intervalMs);
    this.timer.unref?.();
  }

  /** No new pass from here; resolves when the pass in flight has finished, or after `stopWaitMs`. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const inFlight = this.inFlight;
    if (!inFlight) return;
    const how = await withTimeoutOr(inFlight.then(() => 'done' as const, () => 'done' as const), this.o.stopWaitMs, 'waited' as const);
    if (how === 'waited') {
      this.o.log.warn({ waitedMs: this.o.stopWaitMs }, `${this.o.name} stopped with a pass still in flight; its unfinished runs lapse to their lease`);
    }
  }
}
