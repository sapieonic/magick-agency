/** The persona table, the mailbox, the preload's egress guard and the run's target and decoder guards. */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { E2E_ROOT } from '../src/env.js';
import { assertAudioDecoders } from '../src/infra.js';
import { normaliseNumber, personaFor, type Persona } from '../src/sim/voicelink.js';
import { LONG_RING_MS, planFor, runSeed } from '../src/sim/personas.js';
import { Mailbox } from '../src/sim/vendors.js';

describe('personas', () => {
  it('pick the outcome from the last two digits of the national number', () => {
    const none = new Map<string, Persona>();
    expect(personaFor('9876500101', none).name).toBe('answer');
    expect(personaFor('+91 98765 00102', none).name).toBe('busy');
    expect(personaFor('919876500103', none).name).toBe('no_answer');
    expect(personaFor('9876500104', none).name).toBe('failed');
    expect(personaFor('9876500105', none).name).toBe('answer_then_hangup');
    expect(personaFor('9876500199', none).name).toBe('answer');
  });

  it('name 10 a switched-off phone, which the carrier reports as such', () => {
    const none = new Map<string, Persona>();
    expect(personaFor('9876500110', none).name).toBe('switched_off');
    expect(planFor({ name: 'switched_off' }, '9876500110', 1)).toMatchObject({ outcome: 'switched_off', talkMs: null });
  });

  it('name the predictive personas 07 random, 08 long ring and 09 on cue', () => {
    const none = new Map<string, Persona>();
    expect(personaFor('9876500107', none).name).toBe('random');
    expect(personaFor('9876500108', none).name).toBe('long_ring');
    expect(personaFor('9876500109', none).name).toBe('on_cue');
    expect(planFor({ name: 'long_ring' }, '9876500108', 1)).toMatchObject({ outcome: 'answer', ringMs: LONG_RING_MS });
    expect(planFor({ name: 'on_cue' }, '9876500109', 1)).toMatchObject({ outcome: 'cue' });
  });

  it('draw a random customer from the seed and the number alone', () => {
    const random: Persona = { name: 'random', answerProbability: 0.3, minRingMs: 500, ringMs: 4000 };
    const numbers = Array.from({ length: 400 }, (_, i) => `98${String(i).padStart(6, '0')}07`);
    const plans = numbers.map((n) => planFor(random, n, 42));
    // The same seed and number: the same call, in any order and with a country code or not.
    expect(numbers.map((n) => planFor(random, `+91${n}`, 42)).reverse()).toEqual([...plans].reverse());
    // About the asked share answers, every ring inside the asked range.
    const answered = plans.filter((p) => p.outcome === 'answer').length / plans.length;
    expect(answered).toBeGreaterThan(0.22);
    expect(answered).toBeLessThan(0.38);
    expect(plans.every((p) => p.ringMs >= 500 && p.ringMs <= 4000)).toBe(true);
    // Another seed: other draws.
    expect(numbers.map((n) => planFor(random, n, 43))).not.toEqual(plans);
  });

  it('read E2E_SIM_SEED, or draw a seed', () => {
    expect(runSeed('12345')).toBe(12345);
    expect(Number.isSafeInteger(runSeed(undefined))).toBe(true);
    expect(() => runSeed('abc')).toThrow(/E2E_SIM_SEED/);
  });

  it('let an override win for that number only', () => {
    const o = new Map<string, Persona>([[normaliseNumber('+919876500101'), { name: 'busy' }]]);
    expect(personaFor('9876500101', o).name).toBe('busy');
    expect(personaFor('9876500201', o).name).toBe('answer');
  });
});

describe('mailbox', () => {
  it('records Mailjet sends by recipient', () => {
    const box = new Mailbox();
    const res = { writeHead: () => res, end: () => res } as never;
    box.handleSend(JSON.stringify({ Messages: [{ To: [{ Email: 'A@x.test' }], Subject: 'Hi', TextPart: 'link http://localhost/join/abc' }] }), res);
    expect(box.to('a@x.test')).toHaveLength(1);
    expect(box.to('a@x.test')[0]!.text).toContain('/join/abc');
  });
});

describe('server preload', () => {
  const run = (code: string) =>
    spawnSync(process.execPath, ['--import', join(E2E_ROOT, 'src', 'server-preload.mjs'), '--input-type=module', '-e', code], {
      env: { ...process.env, E2E_SIM_ORIGIN: 'http://127.0.0.1:9' },
      encoding: 'utf8',
    });

  it('refuses a request to any host but loopback and the redirected vendors', () => {
    const r = run(`try { await fetch('https://api.openai.com/v1/models'); console.log('REACHED'); } catch (e) { console.log(String(e.message)); }`);
    expect(r.stdout).toContain('refused a request to api.openai.com');
    expect(r.stdout).not.toContain('REACHED');
  });

  it('refuses outside hosts on node:http and node:https too (the AWS SDK and firebase-admin use them)', () => {
    const r = run([
      `import https from 'node:https'; import { request } from 'node:https'; import { get } from 'node:http';`,
      `for (const go of [() => https.request('https://s3.amazonaws.com/x'), () => request({ hostname: 'oauth2.googleapis.com', path: '/' }), () => get({ host: 'metadata.google.internal:80' })]) {`,
      `  try { go(); console.log('REACHED'); } catch (e) { console.log(String(e.message)); }`,
      `}`,
    ].join('\n'));
    expect(r.stdout).toContain('refused a request to s3.amazonaws.com');
    expect(r.stdout).toContain('refused a request to oauth2.googleapis.com');
    expect(r.stdout).toContain('refused a request to metadata.google.internal');
    expect(r.stdout).not.toContain('REACHED');
  });

  it('sends Mailjet, Plivo and the recording host to the simulator', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => { seen.push(req.url ?? ''); res.end('ok'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const code = `for (const u of ['https://api.mailjet.com/v3.1/send', 'https://api.plivo.com/v1/Account/X/Call/', 'https://recording.e2e.invalid/a.wav']) console.log((await fetch(u)).status);`;
      const child = spawn(process.execPath, ['--import', join(E2E_ROOT, 'src', 'server-preload.mjs'), '--input-type=module', '-e', code], {
        env: { ...process.env, E2E_SIM_ORIGIN: origin },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += String(d); });
      await new Promise((r) => child.on('exit', r));
      expect(out.trim().split('\n')).toEqual(['200', '200', '200']);
      expect(seen).toEqual(['/mailjet/v3.1/send', '/plivo/v1/Account/X/Call/', '/recordings/a.wav']);
    } finally {
      server.close();
    }
  });
});

describe('target guards', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const guard = async () => {
    vi.resetModules();
    const mod = await import('../src/env.js');
    return () => mod.assertSafeTargets();
  };

  it('accept the defaults', async () => {
    expect(await guard()).not.toThrow();
  });
  it('refuse a database that is not an e2e one', async () => {
    process.env['E2E_DB_NAME'] = 'magick_agency';
    expect(await guard()).toThrow(/magick_agency_e2e/);
  });
  it('refuse the dev and integration Redis dbs and other stacks\' ports', async () => {
    process.env['E2E_REDIS_DB'] = '3';
    expect(await guard()).toThrow(/Redis db 3/);
    process.env['E2E_REDIS_DB'] = '14';
    expect(await guard()).toThrow(/Redis db 14/);
    process.env['E2E_REDIS_DB'] = '15';
    process.env['E2E_PG_PORT'] = '5432';
    expect(await guard()).toThrow(/5432/);
  });
  it('refuse a Postgres or Redis that is not on this machine', async () => {
    process.env['E2E_PG_HOST'] = 'db.example.com';
    expect(await guard()).toThrow(/Postgres host "db.example.com"/);
    delete process.env['E2E_PG_HOST'];
    process.env['E2E_REDIS_HOST'] = '10.0.0.7';
    expect(await guard()).toThrow(/Redis host "10.0.0.7"/);
  });
});

describe('audio decoder guard', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  /** A PATH entry holding the named files, executable or not. */
  const binDir = (files: Record<string, { exec: boolean }>) => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-decoders-'));
    dirs.push(dir);
    for (const [name, { exec }] of Object.entries(files)) {
      writeFileSync(join(dir, name), '#!/bin/sh\n', { mode: exec ? 0o755 : 0o644 });
    }
    return dir;
  };
  const both = { 'sndfile-convert': { exec: true }, mpg123: { exec: true } };

  it('accepts a PATH with both decoders, across its entries', () => {
    expect(() => assertAudioDecoders(binDir(both))).not.toThrow();
    const a = binDir({ 'sndfile-convert': { exec: true } });
    const b = binDir({ mpg123: { exec: true } });
    expect(() => assertAudioDecoders(['', a, b].join(delimiter))).not.toThrow();
  });
  it('names each missing decoder and the package that has it', () => {
    expect(() => assertAudioDecoders(binDir({}))).toThrow(
      'sndfile-convert and mpg123 not found on PATH: the server decodes uploaded recordings with them. Install sndfile-programs mpg123 (apt) or libsndfile mpg123 (brew).',
    );
    expect(() => assertAudioDecoders(binDir({ 'sndfile-convert': { exec: true } }))).toThrow(/^mpg123 not found on PATH.*Install mpg123 \(apt\)/);
    expect(() => assertAudioDecoders('')).toThrow(/sndfile-convert and mpg123 not found/);
  });
  it('does not count a file that is not executable, or a directory of that name', () => {
    expect(() => assertAudioDecoders(binDir({ 'sndfile-convert': { exec: false }, mpg123: { exec: true } }))).toThrow(/^sndfile-convert not found/);
    const dir = binDir({ mpg123: { exec: true } });
    mkdirSync(join(dir, 'sndfile-convert'));
    expect(() => assertAudioDecoders(dir)).toThrow(/^sndfile-convert not found/);
  });
});
