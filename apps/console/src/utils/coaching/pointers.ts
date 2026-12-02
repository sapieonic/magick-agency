import type { TalkingStyleFacetKey } from '@magick-agency/contracts/api/agency/coaching';

/**
 * The pointer catalog (`docs/talking-style.md` §7.3, TS17): what the console says for each judged
 * facet when it is a pointer. The server sends codes and numbers only; these words are ours, never
 * the model's. Console only in this release (B23: it moves to `packages/web-ui` when a second app
 * needs it).
 *
 * Every judged facet has a title, what good looks like, a drill and example lines in three
 * languages (D10, TS33): English, Hindi written in Latin letters, and Hindi in Devanagari. The
 * Devanagari is written by hand, never transliterated by code. No Marathi lines in this release.
 * No ₹ in any line: a promised amount carries no currency sign (PT5), and the lines state none.
 *
 * The Hindi lines avoid a first-person verb that would fix the agent's gender ("bol raha hoon"):
 * they say "mera naam … hai", "hum check kar lete hain", so one line serves every agent.
 *
 * `{name}` is filled with the agent's first name and `{company}` with the organisation's name
 * ({@link fillExample}). A test scans this file for the words a coaching sentence must never use.
 */

/** The facets that can be a pointer: every judged facet of the catalog (TS9). */
export type PointerFacetKey = Exclude<TalkingStyleFacetKey, 'pace_wpm' | 'long_pauses' | 'mood_shift'>;

/** One line in the three languages of D10. */
export interface StyleExampleLines {
  /** English. */
  en: string;
  /** Hindi in Latin letters. */
  hiLatn: string;
  /** Hindi in Devanagari, written by hand. */
  hiDeva: string;
}

/** What fills a pointer's figures into its words. */
export interface PointerContext {
  /** The talk-share band of the campaign's converting calls, as fractions (§6.2); null when the read has none. */
  band?: { low: number; high: number } | null;
  /** "a promise", "a success", "Will pay": what a converting call ended in. */
  resultSingle?: string;
}

export interface StylePointerEntry {
  /** The pointer's heading, an instruction: "Ask one open question early". */
  title: string;
  /** What good looks like. */
  good: (ctx: PointerContext) => string;
  /** A customer's line the example answers (objections only). */
  customer?: StyleExampleLines;
  /** The example line the agent can say. */
  example: StyleExampleLines;
  /** A short drill. */
  drill: string;
}

const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

export const STYLE_POINTERS: Readonly<Record<PointerFacetKey, StylePointerEntry>> = {
  opening_complete: {
    title: 'Open with who you are and why you are calling',
    good: () => 'Greeting, your name, the company and the reason, inside 30 seconds.',
    example: {
      en: 'Good afternoon, this is {name} from {company}. I am calling about your loan EMI for this month.',
      hiLatn: 'Namaste, mera naam {name} hai, {company} se. Aapke loan ki is mahine ki EMI ke baare mein call kiya hai.',
      hiDeva: 'नमस्ते, मेरा नाम {name} है, {company} से। आपके लोन की इस महीने की EMI के बारे में कॉल किया है।',
    },
    drill: 'Say your opening aloud five times before the first call of the day.',
  },
  right_party: {
    title: 'Check you have the right person first',
    good: () => 'The customer’s name confirmed before any account detail.',
    example: {
      en: 'Am I speaking with Mr Suresh Patil?',
      hiLatn: 'Kya meri baat Suresh Patil ji se ho rahi hai?',
      hiDeva: 'क्या मेरी बात सुरेश पाटिल जी से हो रही है?',
    },
    drill: 'Never mention the loan before the name is confirmed.',
  },
  talk_share: {
    title: 'Let the customer speak',
    good: ({ band, resultSingle }) =>
      band
        ? `On calls that ended in ${resultSingle ?? 'the result'}, the agent usually spoke ${percent(band.low)} to ${percent(band.high)} of the time.`
        : 'The customer speaks for a good part of the call.',
    example: {
      en: 'Please tell me, I am listening.',
      hiLatn: 'Ji, aap bataiye, hum sun rahe hain.',
      hiDeva: 'जी, आप बताइए, हम सुन रहे हैं।',
    },
    drill: 'After every question, count two seconds before speaking again.',
  },
  longest_stretch: {
    title: 'Break up long explanations',
    good: () => 'No stretch over about 45 seconds without checking in.',
    example: {
      en: 'Is that clear so far?',
      hiLatn: 'Yahan tak theek hai?',
      hiDeva: 'यहाँ तक ठीक है?',
    },
    drill: 'After two sentences of explanation, ask a short check question.',
  },
  open_question_early: {
    title: 'Ask one open question early',
    good: () => 'A question the customer cannot answer with yes or no, in the first two minutes.',
    example: {
      en: 'What happened with this month’s payment?',
      hiLatn: 'Is mahine ki payment mein kya dikkat aayi?',
      hiDeva: 'इस महीने की पेमेंट में क्या दिक्कत आई?',
    },
    drill: 'Write three open questions on a card; use one on every call.',
  },
  acknowledged: {
    title: 'Show you heard them before you answer',
    good: () => 'The reply starts from what the customer just said.',
    example: {
      en: 'I understand, your salary came late this month.',
      hiLatn: 'Ji, samajh aaya, is mahine salary late aayi hai.',
      hiDeva: 'जी, समझ आया, इस महीने सैलरी लेट आई है।',
    },
    drill: 'Repeat the customer’s main point in five words before your reply.',
  },
  empathy_shown: {
    title: 'When they tell you about a difficulty, acknowledge it',
    good: () => 'One sentence about their situation before returning to the EMI.',
    example: {
      en: 'I am sorry to hear about your father’s health. Let us see what can be managed.',
      hiLatn: 'Aapke pitaji ki tabiyat ka sun kar dukh hua. Dekhte hain kya ho sakta hai.',
      hiDeva: 'आपके पिताजी की तबीयत का सुनकर दुख हुआ। देखते हैं क्या हो सकता है।',
    },
    drill: 'Never follow a hardship with “but”.',
  },
  objections_answered: {
    title: 'Answer the objection before you repeat the ask',
    good: () => 'The reply deals with what the customer raised, then asks again.',
    customer: {
      en: 'I already paid.',
      hiLatn: 'Maine to pichhle hafte hi payment kar diya tha.',
      hiDeva: 'मैंने तो पिछले हफ़्ते ही पेमेंट कर दिया था।',
    },
    example: {
      en: 'Thank you. Could you tell me the date and how you paid, so I can check?',
      hiLatn: 'Dhanyavaad. Kis tareekh ko aur kaise payment kiya, bata dijiye, hum check kar lete hain.',
      hiDeva: 'धन्यवाद। किस तारीख़ को और कैसे पेमेंट किया, बता दीजिए, हम चेक कर लेते हैं।',
    },
    drill: 'List this campaign’s five common objections and write one answer for each.',
  },
  language_match: {
    title: 'Speak the language the customer is using',
    good: () => 'Switch when the customer switches.',
    example: {
      en: 'I can speak in Hindi if that is easier for you.',
      hiLatn: 'Aapko Hindi mein aasaani ho to Hindi mein baat karte hain.',
      hiDeva: 'आपको हिंदी में आसानी हो तो हिंदी में बात करते हैं।',
    },
    drill: 'If the customer answers in Marathi or Hindi twice, switch.',
  },
  commitment_asked: {
    title: 'Ask for a date and an amount',
    good: () => 'A specific ask, not “please pay soon”.',
    example: {
      en: 'Can you pay the full EMI by Friday, 5 December?',
      hiLatn: 'Kya aap poori EMI shukravaar, 5 December tak bhar sakte hain?',
      hiDeva: 'क्या आप पूरी EMI शुक्रवार, 5 दिसंबर तक भर सकते हैं?',
    },
    drill: 'End every call with a date in your question.',
  },
  next_step_confirmed: {
    title: 'Say back what was agreed',
    good: () => 'The date, the amount and what happens next, repeated before goodbye.',
    example: {
      en: 'So, the EMI by Friday the 5th, through UPI. I will call you on Saturday morning to confirm.',
      hiLatn: 'To pakka, shukravaar 5 tareekh tak UPI se. Shanivaar subah confirm karne ke liye hamari taraf se call aayega.',
      hiDeva: 'तो पक्का, शुक्रवार 5 तारीख़ तक UPI से। शनिवार सुबह कन्फ़र्म करने के लिए हमारी तरफ़ से कॉल आएगा।',
    },
    drill: 'Use the same three-part recap on every call: date, amount, next call.',
  },
};

/** The three languages, in the order the page shows them, with their `lang` attribute and label. */
export const EXAMPLE_LANGUAGES: ReadonlyArray<{ key: keyof StyleExampleLines; lang: string; label: string }> = [
  { key: 'en', lang: 'en-IN', label: 'English' },
  { key: 'hiLatn', lang: 'hi-Latn', label: 'Hindi' },
  { key: 'hiDeva', lang: 'hi', label: 'हिंदी' },
];

/** Is this facet one the catalog holds a pointer for. */
export function isPointerFacet(facet: TalkingStyleFacetKey): facet is PointerFacetKey {
  return Object.hasOwn(STYLE_POINTERS, facet);
}

/** An example line with `{name}` and `{company}` filled in; a missing company reads "our company". */
export function fillExample(line: string, fill: { name: string; company: string | null }): string {
  return line.replaceAll('{name}', fill.name).replaceAll('{company}', fill.company?.trim() || 'our company');
}
