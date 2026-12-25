/**
 * Calls worked to an outcome at a real station: the reports, Insights and coaching specs need
 * calls that happened, not rows. The customer hangs up (persona 05) or the agent does.
 */
import type { Page } from '@playwright/test';
import { signIn } from './test.js';
import type { WorldUser } from './world.js';
import { Station } from '../pages/station.js';

/** Sign the agent in, start work and file `outcomes` in turn, a call each; they end on a break. */
export async function workCalls(page: Page, agent: WorldUser, outcomes: string[], opts: { talkMs?: number } = {}): Promise<Station> {
  // A page from `newUserPage` is signed in already.
  if (!page.url().includes('/t/')) await signIn(page, agent);
  const station = new Station(page);
  await station.startWork();
  for (const [i, label] of outcomes.entries()) {
    const onCall = page.getByText('On call', { exact: true });
    await onCall.waitFor({ timeout: 60_000 });
    // How long they talk is the point of the wait: analysis reads calls of 3 s and more.
    if (opts.talkMs) await page.waitForTimeout(opts.talkMs);
    if (await onCall.isVisible()) await station.endCall();
    await station.expectWrapUp();
    await station.fileOutcome(label, i === outcomes.length - 1 ? 'break' : 'next');
  }
  return station;
}
