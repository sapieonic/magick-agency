/**
 * What the Playwright side (`env.ts`, the specs) reads of the simulator's MagickVoice v1 API, kept
 * import-free: Playwright's loader cannot follow the server's own `.js` imports (the server is not
 * an ES module package), and `integrations-messaging.ts` and `integrations.ts` take MagickVoice's
 * rules from the server's fake transport. Type-only imports of those files are fine (they are erased).
 */

/** Where the simulator mounts MagickVoice's API: the server's base URL is `<sim>` + this. */
export const INTEGRATIONS_API_PREFIX = '/mv';

export type SimChannel = 'whatsapp' | 'whatsapp_personal';

export interface SimConnection {
  id: string;
  channel: SimChannel;
  name: string;
  status: 'active' | 'inactive';
  phone_number: string | null;
  created_at: string;
  updated_at: string;
}

/** A UUID-shaped id from a prefix and a number (`c0000000-0000-4000-8000-000000000001`). */
export const simUuid = (prefix: string, n: number): string => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The connection a key starts with unless the spec scripts its own: one active WhatsApp Business number. */
export const SIM_DEFAULT_CONNECTION: Readonly<SimConnection> = Object.freeze({
  id: simUuid('c0000000', 1),
  channel: 'whatsapp',
  name: 'Collections WhatsApp',
  status: 'active',
  phone_number: '+919800000001',
  created_at: '2026-01-01T00:00:01.000Z',
  updated_at: '2026-01-01T00:00:01.000Z',
});
