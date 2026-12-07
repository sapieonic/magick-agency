/**
 * The definitions page and the standard notes of each report kind: what every printed figure
 * means, in British English, final copy (the renderer prints it as is). Each text states the
 * numerator, the denominator and the floor where the figure has them, as the source read
 * computes it (docs/reports.md "Datasets"). RP9: agent rows and bands use the roster's floor
 * (20 first dials), campaign and account figures Insights' (25); both are named.
 */
import { AGENCY_ROSTER_MIN_RATE_DENOMINATOR } from '@magick-agency/contracts/agency';
import { AGENCY_INSIGHTS_MIN_RATE_DENOMINATOR, AGENCY_INSIGHTS_CALLBACK_ON_TIME_MINUTES } from '@magick-agency/contracts/api/agency/insights';
import type { ReportDefinition, ReportDefinitionKey } from '@magick-agency/contracts/reports';

/** A key outside `REPORT_DEFINITION_KEYS` fails `tsc`; the per-kind list is held by a unit test. */
const d = (key: ReportDefinitionKey, label: string, text: string): ReportDefinition => ({ key, label, text });

const ROSTER_FLOOR = AGENCY_ROSTER_MIN_RATE_DENOMINATOR;
const INSIGHTS_FLOOR = AGENCY_INSIGHTS_MIN_RATE_DENOMINATOR;
const ON_TIME = AGENCY_INSIGHTS_CALLBACK_ON_TIME_MINUTES;

/** RP17: what a call taken is, for the agent review (its own figures) and the agents tables. */
const CALLS_TAKEN_AGENT = 'Predictive calls put through to the agent when a customer answered. A predictive campaign rings customers for the whole team and picks a free agent only when one answers, so these are calls the agent took, not dials placed for them: they count in connected calls, successes, talk time and handle time, and not in dials or the connect rate.';
const CALLS_TAKEN_TEAM = 'In the agents table: predictive calls put through to each agent when a customer answered. They are in the campaign\'s dials, but not in an agent\'s own dials or connect rate, which count only the dials placed for that agent; an agent who only took predictive calls has no connect rate, shown as a dash.';

/** The callback classes (IN4), shared by the agent review and the campaign report. */
const CALLBACK_DEFINITIONS: ReportDefinition[] = [
  d('callbacks_booked', 'Callbacks booked', 'Calls in the window that ended with a callback time set, counted at the dial that booked them.'),
  d('callbacks_on_time', 'Callbacks kept on time', `Of the callbacks due in the window, those whose follow-up call was dialled no later than ${ON_TIME} minutes after the booked time (an early call counts as on time).`),
  d('callbacks_late', 'Callbacks kept late', `Callbacks due in the window whose follow-up call was dialled more than ${ON_TIME} minutes after the booked time.`),
  d('callbacks_missed', 'Callbacks missed', 'Callbacks due in the window that were never dialled because the contact was closed first or the campaign ended.'),
  d('callbacks_pending', 'Callbacks pending', 'Callbacks due in the window that have not been dialled yet: upcoming while the booked time is still ahead, overdue once it has passed.'),
];

/** The agent review's definitions, in print order. `self` leaves out the comparison and analysis. */
export function agentDefinitions(audience: 'supervisor' | 'self'): ReportDefinition[] {
  const out: ReportDefinition[] = [
    d('dials', 'Dials', 'Every call placed for the agent in the window (the agent was reserved before it was dialled), wrap-up redials included. A predictive call put through to the agent when the customer answered is not one of their dials: see Calls taken.'),
    d('calls_taken', 'Calls taken', CALLS_TAKEN_AGENT),
    d('first_dials', 'First dials', 'Dials that were not wrap-up redials: the connect rate\'s denominator.'),
    d('connected', 'Connected', 'Calls bridged to the agent, counted once per conversation: a wrap-up redial chain is one conversation, counted at the call that carries its outcome.'),
    d('connect_rate', 'Connect rate', `People reached ÷ first dials, over the dials placed for the agent. A person is reached when a conversation is closed with an outcome other than voicemail or "no outcome". Shown in words below ${ROSTER_FLOOR} first dials; an agent who only took predictive calls has no connect rate, shown as a dash.`),
    d('successes', 'Successes', 'Conversations closed with an outcome the campaign marks as a success, by each campaign\'s current outcome list.'),
    d('success_rate', 'Success rate', `Successes ÷ conversations (connected calls, predictive calls taken included). Shown in words below ${ROSTER_FLOOR} connected calls.`),
    d('talk_time', 'Talk time', 'The agent\'s leg of each connected call: from the moment it was bridged to the agent until it ended. Calls the system closed after a fault are left out.'),
    d('wrapup_time', 'Wrap-up time', 'Measured wrap-up: from the end of the call until the agent submitted an outcome, returned early or was returned automatically. Wrap-ups ended by a supervisor, by the agent leaving or by the campaign stopping are left out.'),
    d('aht', 'Average handle time', '(Talk time + wrap-up time) ÷ connected calls.'),
    d('outcome_talk', 'Average talk by outcome', 'The agent\'s leg of the call that carries each conversation\'s outcome ÷ conversations with that outcome. For a wrap-up redial chain only the redial\'s leg counts here, while talk time above counts every leg, so the outcome table can account for less talk than the talk time.'),
    d('logged_in_time', 'Logged-in time', 'Time in any state but offline, taken from the recorded state changes of the agent\'s sessions in this account, campaign and soft phone. Reserved time (a call being connected) counts as available. Logged in means joined to a campaign or the soft phone: signing in to the console or the app without joining is not recorded, so it does not count.'),
    d('occupancy', 'Occupancy (handling)', '(Talk time + wrap-up time) ÷ logged-in time, breaks included. This is the figure compared with the floor.'),
    d('on_call_share', 'On-call share', 'Time in the on-call state ÷ logged-in time, breaks included.'),
    d('on_call_share_excl_break', 'On-call share excluding breaks', 'Time in the on-call state ÷ logged-in time with break time taken out.'),
    d('days_worked', 'Days worked', 'Days with any logged-in time.'),
    d('first_in_last_out', 'First in, last out', 'The first and last logged-in moment of each day; a shift running through midnight is split there.'),
    d('drops', 'Dropped calls', 'Calls reserved to the agent that ended because their station disconnected mid-call.'),
    d('break_overruns', 'Breaks over their limit', "Breaks that ran past their reason's time limit, counted when each break ended, and the time past the limit in all. The limit is the one set for the reason when the break ended. Soft-phone time and the app's own pauses never count."),
    d('callbacks_booked', 'Callbacks booked', 'The agent\'s calls in the window that ended with a callback time set.'),
    d('callbacks_on_time', 'Callbacks kept on time', `Of the callbacks the agent booked that were due in the window, those whose follow-up call was dialled no later than ${ON_TIME} minutes after the booked time (an early call counts as on time), whoever dialled it.`),
    d('callbacks_late', 'Callbacks kept late', `Callbacks the agent booked, due in the window, whose follow-up call was dialled more than ${ON_TIME} minutes after the booked time.`),
    d('callbacks_missed', 'Callbacks missed', 'Callbacks the agent booked, due in the window, that were never dialled because the contact was closed first or the campaign ended.'),
    d('callbacks_pending', 'Callbacks pending', 'Callbacks the agent booked, due in the window, that have not been dialled yet: upcoming while the booked time is still ahead, overdue once it has passed.'),
    d('redials', 'Wrap-up redials', 'Redials the agent placed from wrap-up, and how many of them connected.'),
    d('agent_retries', 'Agent retries', 'Dials the agent asked for themselves: contacts they reopened and numbers they dialled by hand.'),
    d('overrides', 'Overrides used', 'Dials that used an outcome override (an extra attempt, an early retry or calling outside hours).'),
    d('dnc_marked', 'Do Not Call marks', 'Numbers the agent added to the Do Not Call list.'),
    d('softphone_calls', 'Soft-phone calls', 'Calls the agent placed on the soft phone, counted when the call was started; one started just before the end of the window counts in it even if it was dialled after. They are outside every campaign figure above.'),
  ];
  if (audience === 'supervisor') {
    out.push(
      d('floor_comparison', 'Floor comparison', `The agent's figures against the middle half (25th to 75th percentile) of the account's agents who dialled in the same window. Only agents with at least ${ROSTER_FLOOR} first dials are compared; for the success rate and handle time they also need ${ROSTER_FLOOR} connected calls.`),
      d('sentiment', 'Call sentiment', 'The overall sentiment the call analysis gave each analysed call: positive, neutral, negative or mixed, each counted on its own. Calls that were not analysed are not counted.'),
    );
  }
  return out;
}

/** The campaign report's definitions, in print order. */
export function campaignDefinitions(): ReportDefinition[] {
  return [
    d('dials', 'Dials', 'Every call placed in the window, wrap-up redials included.'),
    d('calls_taken', 'Calls taken', CALLS_TAKEN_TEAM),
    d('first_dials', 'First dials', 'Dials that were not wrap-up redials: the connect rate\'s denominator.'),
    d('connected', 'Connected', 'Calls answered and bridged to an agent, not counting wrap-up redials.'),
    d('conversations', 'Conversations', 'Calls an agent spoke on, a wrap-up redial chain once: the success rate\'s denominator.'),
    d('connect_rate', 'Connect rate', `The dialler's: people reached ÷ first dials. A person is reached when a conversation is closed with an outcome other than voicemail or "no outcome". Soft-phone calls are not in it (see Soft-phone calls). Shown in words below ${INSIGHTS_FLOOR} first dials.`),
    d('success_rate', 'Success rate', `Successes ÷ conversations, by the campaign's current outcome list. Shown in words below ${INSIGHTS_FLOOR} conversations.`),
    d('abandonment_rate', 'Abandonment rate', `Answered calls that reached no agent ÷ answered calls. Shown in words below ${INSIGHTS_FLOOR} answered calls.`),
    d('talk_time', 'Talk time', 'The agent\'s leg of each connected call, from the bridge to the end of the call; calls the system closed after a fault are left out.'),
    d('wrapup_time', 'Wrap-up time', 'Measured wrap-up, over wrap-ups that ended with a submitted outcome, an early return or an automatic return.'),
    ...CALLBACK_DEFINITIONS,
    d('agents_online_peak', 'Agents online (peak)', 'The most agents logged in to the campaign at the same moment in the day.'),
    d('best_hours', 'Best hours', 'Dials and people reached by the hour of day in each contact\'s own time zone (the campaign\'s when the contact has none).'),
    d('stalls', 'Stalled minutes', 'Minutes in which at least half of the dialler\'s checks on the running campaign placed no call, by the main reason.'),
    d('predial_blocks', 'Blocked before dialling', 'Contacts the dialler skipped because they were on the Do Not Call list, had an invalid number, or were outside calling hours.'),
    d('recording_share', 'Recording share', 'Connected calls with a recording ÷ connected calls.'),
    d('softphone_calls', 'Soft-phone calls', `Calls agents placed on the soft phone and logged to this campaign, counted when the call was started: placed (the call was dialled), connected (it ended connected) and people reached (closed with an outcome other than voicemail or "no outcome"). Their connect rate is people reached ÷ placed, shown in words below ${INSIGHTS_FLOOR} placed. They are outside every dialler figure above; soft-phone calls logged to no campaign are in no campaign report. They show only when the window holds a soft-phone call, and the dialler's rate is then labelled Dialler connect rate. The soft-phone counts are read when the report is made and the dialler's from the Insights rollup, usually seconds behind.`),
    d('outbound_connect_rate', 'Outbound connect rate', `The dialler and the soft phone together: every person reached ÷ first dials and soft-phone calls placed. Shown in words below ${INSIGHTS_FLOOR}, and only when the window holds a soft-phone call. Inbound calls are never in it: a customer who rings us always connects from their end.`),
    d('inbound_calls', 'Inbound calls', `Calls customers made to us that are filed under this campaign, counted when the call arrived, once it has ended: received, answered (an agent took the call) and missed (the call reached nobody). Calls we turned away unserved are not counted. Missed calls still to follow up are the campaign's missed calls nobody has called back or marked handled when the report was made, whatever the window, so they can be more than the window's missed calls. The answer rate is answered ÷ calls that arrived in open hours, shown in words below ${INSIGHTS_FLOOR}. They show when the window holds an inbound call, or while the campaign has missed calls still to follow up.`),
    d('calls_by_type', 'Calls by type', 'The campaign\'s calls by how each was made: Dialler (the campaign dialled), Soft phone (an agent dialled by hand and logged the call to this campaign) and Inbound (the customer rang us). All calls adds them. Each call is counted once, under its own type: a missed call and the call back to it are two calls, and marking a missed call handled is not a call. A dial we stopped because the customer rang us is a dialler call that reached nobody; the conversation is counted once, under Inbound. Calls, connected, people reached and talk time add up. Rates are never added together.'),
  ];
}

/** The account report's connect rate: the campaign's text without its pointer to Soft-phone calls (SR8). */
const ACCOUNT_CONNECT_RATE = d('connect_rate', 'Connect rate', `The dialler's: people reached ÷ first dials. A person is reached when a conversation is closed with an outcome other than voicemail or "no outcome". Soft-phone calls are not in it. Shown in words below ${INSIGHTS_FLOOR} first dials.`);

/** The account report's definitions, in print order. */
export function accountDefinitions(): ReportDefinition[] {
  return [
    // `softphone_calls` and the by-type keys: the account report does not show the soft phone's or
    // inbound's campaign figures yet (SR8, CL29).
    ...campaignDefinitions()
      .filter((x) => !['best_hours', 'agents_online_peak', 'stalls', 'callbacks_on_time', 'callbacks_late', 'callbacks_missed', 'callbacks_pending', 'softphone_calls', 'outbound_connect_rate', 'inbound_calls', 'calls_by_type'].includes(x.key))
      // The campaign text points at Soft-phone calls, which this report leaves out.
      .map((x) => (x.key === 'connect_rate' ? ACCOUNT_CONNECT_RATE : x)),
    d('totals', 'Account totals', 'Each figure summed over the covered campaigns; every rate of the totals is worked out again from the summed counts, never averaged across campaigns.'),
    d('agent_rates', 'Agent rates', `Each agent's connect rate (people reached ÷ first dials, over the dials placed for the agent; a dash for an agent who only took predictive calls), success rate (successes ÷ connected calls) and handle time ((talk + wrap-up) ÷ connected calls) over all the account's campaigns. Shown in words below ${ROSTER_FLOOR} first dials.`),
    d('occupancy', 'Occupancy (handling)', '(Talk time + wrap-up time) ÷ logged-in time, breaks included, from the recorded state changes.'),
    d('floor_comparison', 'Floor comparison', `The middle half (25th to 75th percentile) of the account's agents who dialled in the window, over agents with at least ${ROSTER_FLOOR} first dials.`),
  ];
}
