/**
 * How the server names what an automation's step sends (docs/integrations.md MV167, MV169): the
 * summary of what an automation does (`automation-summary.ts`) and the run log's line of what a run
 * did (`automation-run-line.ts`) say the same step the same way.
 */
import { AGENCY_AUTOMATION_STANDARD_DETAILS } from '@magick-agency/contracts/agency';

/** One channel's words: its name ("Sends WhatsApp"), and one or several of its messages. */
export interface ChannelWords {
  name: string;
  one: string;
  many: string;
}

const WHATSAPP: ChannelWords = { name: 'WhatsApp', one: 'WhatsApp message', many: 'WhatsApp messages' };
const WHATSAPP_BUSINESS: ChannelWords = { name: 'WhatsApp Business', one: 'WhatsApp Business message', many: 'WhatsApp Business messages' };
const CHANNELS = new Map<string, ChannelWords>([
  ['whatsapp_personal', WHATSAPP],
  ['whatsapp', WHATSAPP],
  ['email', { name: 'email', one: 'email', many: 'emails' }],
  ['telegram', { name: 'Telegram', one: 'Telegram message', many: 'Telegram messages' }],
]);
/** A channel this build does not know. */
const MESSAGE: ChannelWords = { name: 'message', one: 'message', many: 'messages' };

/**
 * The words of each channel among `channels` (one automation's sends). Both kinds of WhatsApp are
 * "WhatsApp"; "WhatsApp Business" is said only where one automation uses both and they must be told apart.
 */
export function channelWordsFor(channels: ReadonlyArray<string | null>): (channel: string | null) => ChannelWords {
  const both = channels.includes('whatsapp') && channels.includes('whatsapp_personal');
  return (channel) => (both && channel === 'whatsapp' ? WHATSAPP_BUSINESS : CHANNELS.get(channel ?? '') ?? MESSAGE);
}

/** The most of a name MagickVoice gave (a sender, a template, a detail) one line says. */
const NAME_CHARS = 80;

/**
 * A name as a line says it: one line of text, trimmed and cut, or null when there is none. Never half
 * an emoji (a lone surrogate): Postgres refuses one in JSON, and the write that carries it.
 */
export function plainName(name: string | null | undefined): string | null {
  const line = (name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\p{Cs}/gu, '').replace(/\s+/g, ' ').trim();
  if (line === '') return null;
  return line.length > NAME_CHARS ? `${line.slice(0, NAME_CHARS - 1).replace(/\p{Cs}$/u, '')}…` : line;
}

export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * What people call the detail a message had no value for (MV169): the standard one's label; a numbered
 * blank of the message's own template as "blank 2 of the template “payment_reminder”", whether
 * MagickVoice names it by its place ("2") or by the detail it made for it ("payment_reminder_2"); else
 * the name as MagickVoice sent it.
 */
export function blankWords(name: string, template: string | null): string {
  const standard = AGENCY_AUTOMATION_STANDARD_DETAILS.find((d) => d.name === name)?.label;
  if (standard !== undefined) return standard;
  const of = template === null ? '' : ` of the template “${template}”`;
  if (/^\d+$/.test(name)) return `blank ${name}${of}`;
  const [, made, part, number] = /^(.+?)(_header)?_(\d+)$/.exec(name) ?? [];
  // The detail MagickVoice's editor makes for a numbered blank: the template's name as a variable's, then the number.
  const base = template?.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (base && (made === base || made === `template_${base}`)) return `blank ${number}${part ? ' (header)' : ''}${of}`;
  return plainName(name) ?? 'one of its details';
}
