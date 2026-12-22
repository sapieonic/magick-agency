/** Whoever a list of people shows. */
interface SearchedPerson {
  display_name?: string | null;
  email?: string | null;
  /** The mobile number they sign in with, E.164 (docs/mobile-number-sign-in.md). */
  phone_e164?: string | null;
}

/** Digits and the marks people write between them: a number, not the start of an email address. */
export function looksLikeNumber(value: string): boolean {
  return /\d/.test(value) && /^[\d\s()+.-]+$/.test(value);
}

/**
 * Whether a typed search finds this person: part of the name or email address, or part of the
 * number however it is written (`98765 44821`, `098765-44821`, `+91 98765 44821`).
 */
export function personMatches(person: SearchedPerson, search: string): boolean {
  const text = search.trim().toLowerCase();
  if (!text) return true;
  if (person.display_name?.toLowerCase().includes(text) || person.email?.toLowerCase().includes(text)) return true;
  if (!person.phone_e164 || !looksLikeNumber(text)) return false;
  const digits = text.replace(/\D/g, '').replace(/^0+/, '');
  return digits !== '' && person.phone_e164.includes(digits);
}
