/**
 * The simulator's small vendors: a Mailjet mailbox, the recording host, and the two AI
 * endpoints (an OpenAI-compatible chat completion for post-call analysis, Gemini for
 * transcription). Each answers the shape the server's client reads and records what it got.
 */
import type { ServerResponse } from 'node:http';

export interface SentMail {
  to: string[];
  subject: string;
  text: string;
  html: string;
  at: number;
}

export class Mailbox {
  readonly sent: SentMail[] = [];

  reset(): void {
    this.sent.length = 0;
  }

  /** `POST /mailjet/v3.1/send` (the preload redirects api.mailjet.com here). */
  handleSend(body: string, res: ServerResponse): void {
    let parsed: { Messages?: Array<{ To?: Array<{ Email?: string }>; Subject?: string; TextPart?: string; HTMLPart?: string }> } = {};
    try { parsed = JSON.parse(body); } catch { /* answered as an empty send */ }
    const results = (parsed.Messages ?? []).map((m) => {
      const to = (m.To ?? []).map((t) => String(t.Email ?? '').toLowerCase());
      this.sent.push({ to, subject: m.Subject ?? '', text: m.TextPart ?? '', html: m.HTMLPart ?? '', at: Date.now() });
      return { Status: 'success', To: to.map((Email, i) => ({ Email, MessageUUID: `e2e-${Date.now()}-${i}`, MessageID: Date.now() + i })) };
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ Messages: results }));
  }

  to(email: string): SentMail[] {
    const key = email.toLowerCase();
    return this.sent.filter((m) => m.to.includes(key));
  }
}

/** A short 8 kHz mono WAV of a quiet tone: what a "recording" download returns. */
export function recordingWav(seconds = 12): Buffer {
  const rate = 8000;
  const n = rate * seconds;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** What every analysed call's `common` says unless a spec scripts it ({@link Ai.answer}). */
export const CANNED_COMMON = {
  overall_sentiment: { label: 'positive', score: 0.6 },
  turn_sentiments: [
    { turn_index: 0, role: 'assistant', sentiment: { label: 'neutral', score: 0 } },
    { turn_index: 1, role: 'user', sentiment: { label: 'positive', score: 0.6 } },
  ],
  key_topics: ['offer', 'follow-up'],
  conversation_quality: { coherence: 0.9, resolution_achieved: true, effectiveness_score: 0.8 },
  summary: 'E2E simulated call: the customer asked about the offer and agreed to a follow-up.',
};

type Schema = { type?: string | string[]; enum?: unknown[]; properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[] };

/** The plainest value a JSON Schema allows: the first of an enum, `true`, 1, a short text. */
export function valueFor(schema: Schema, key = ''): unknown {
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return valueFor(schema.anyOf[0]!, key);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case 'object': return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, valueFor(v, k)]));
    case 'array': return [];
    case 'boolean': return true;
    // A cited line: the first turn is the agent's in the simulated transcript.
    case 'number': case 'integer': return key === 'turn_index' ? 0 : 1;
    default: return `e2e ${key}`.trim();
  }
}

/** One request an AI vendor received. */
export interface AiRequest { vendor: 'openai' | 'gemini'; at: number; prompt: string }

/** The analysis endpoint: answers the schema the server asked for, and what a spec scripts over it. */
export class Ai {
  readonly requests: AiRequest[] = [];
  private script: { common?: Record<string, unknown>; custom?: Record<string, unknown>; style?: Record<string, unknown> } = {};

  reset(): void {
    this.requests.length = 0;
    this.script = {};
  }

  /** Merge into every analysis answered from now on (until the test ends). */
  answer(script: Ai['script']): void {
    this.script = script;
  }

  /** `POST /openai/v1/chat/completions`. */
  handleChatCompletion(body: string, res: ServerResponse): void {
    let messages: Array<{ role: string; content: string }> = [];
    try { messages = (JSON.parse(body) as { messages?: typeof messages }).messages ?? []; } catch { /* answered with the canned analysis */ }
    this.requests.push({ vendor: 'openai', at: Date.now(), prompt: messages.map((m) => m.content).join('\n\n') });
    // `json_object` mode: the schema is the last line of the system message.
    const system = messages.find((m) => m.role === 'system')?.content ?? '';
    const line = system.slice(system.lastIndexOf('\n') + 1);
    let answer: Record<string, unknown> = {};
    try { answer = valueFor(JSON.parse(line) as Schema) as Record<string, unknown>; } catch { /* no schema */ }
    const merged = {
      ...answer,
      common: { ...CANNED_COMMON, ...this.script.common },
      custom: { ...(answer['custom'] as object | undefined), ...this.script.custom },
      ...(answer['style'] ? { style: { ...(answer['style'] as object), ...this.script.style } } : {}),
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `chatcmpl-e2e-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'e2e-sim',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(merged) } }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    }));
  }
}

/** The vendors a spec can make fail (`POST /_sim/faults`). */
export const FAULT_VENDORS = ['mail', 's3', 'openai', 'gemini', 'recordings', 'integrations', 'firebase'] as const;
export type FaultVendor = (typeof FAULT_VENDORS)[number];

/** Requests a spec makes a vendor refuse: the next `times`, each answered `status`. */
export class Faults {
  private readonly left = new Map<FaultVendor, { status: number; times: number }>();
  /** How many requests each vendor refused this way since the last clear. */
  private readonly hits = new Map<FaultVendor, number>();

  set(vendor: FaultVendor, status: number, times: number): void {
    this.left.set(vendor, { status, times });
  }

  clear(): void {
    this.left.clear();
    this.hits.clear();
  }

  hitsOf(vendor: FaultVendor): number {
    return this.hits.get(vendor) ?? 0;
  }

  /** Answers the request with the vendor's fault, if one is left. */
  take(vendor: FaultVendor, res: ServerResponse): boolean {
    const f = this.left.get(vendor);
    if (!f || f.times <= 0) return false;
    f.times -= 1;
    this.hits.set(vendor, this.hitsOf(vendor) + 1);
    res.writeHead(f.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: f.status, message: `e2e: ${vendor} was made to fail` } }));
    return true;
  }
}

/**
 * `/gemini/...`: the Files API upload (resumable start + upload), file get/delete, and
 * generateContent, answering a two-turn transcript.
 */
export function handleGemini(method: string, url: URL, simOrigin: string, res: ServerResponse): void {
  const json = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
  };
  const file = { name: 'files/e2e-recording', uri: `${simOrigin}/gemini/v1beta/files/e2e-recording`, mimeType: 'audio/wav', state: 'ACTIVE', sizeBytes: '1000' };
  if (url.pathname.includes('/upload/') && method === 'POST' && !url.searchParams.has('upload_id')) {
    json(200, {}, { 'x-goog-upload-url': `${simOrigin}/gemini/upload/v1beta/files?upload_id=e2e`, 'x-goog-upload-status': 'active' });
    return;
  }
  if (url.pathname.includes('/upload/')) {
    json(200, { file }, { 'x-goog-upload-status': 'final' });
    return;
  }
  if (url.pathname.includes('/files/')) {
    if (method === 'DELETE') return json(200, {});
    return json(200, file);
  }
  if (url.pathname.endsWith(':generateContent')) {
    const transcript = {
      detected_language: 'English',
      turns: [
        { speaker: 'agent', text: 'Hello, this is the e2e agent calling about your offer.', start_seconds: 0, end_seconds: 3 },
        { speaker: 'customer', text: 'Yes, please call me back tomorrow.', start_seconds: 3, end_seconds: 6 },
        { speaker: 'agent', text: 'Of course. Shall I call at eleven?', start_seconds: 6, end_seconds: 8 },
        { speaker: 'customer', text: 'Eleven is fine, thank you.', start_seconds: 8, end_seconds: 11 },
      ],
    };
    json(200, {
      candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(transcript) }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
    });
    return;
  }
  json(404, { error: { code: 404, message: `e2e sim: no Gemini route ${url.pathname}` } });
}
