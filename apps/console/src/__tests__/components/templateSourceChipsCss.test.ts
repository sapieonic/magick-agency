import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * New campaign's Review shows where each section came from in a chip (`section-source-chip`,
 * `data-source`): the account template, the organisation's, the built-in default or the campaign
 * itself, side by side. When the accent's text colour and its hover were near one blue, the
 * campaign's chip (accent tint, hover text) read as the account template's (accent tint, accent
 * text). happy-dom applies no stylesheet, so this reads the sheet: each source has a look of its
 * own, and none wears the live colour (a label is not something in motion, B29).
 */

const SHEET = '../../components/agency/campaignTemplates/CampaignTemplates.module.css';

function sourceRule(source: string): Record<string, string> {
  const css = readFileSync(resolve(__dirname, SHEET), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const m = css.match(new RegExp(`\\.source\\[data-source='${source}'\\]\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`no rule for .source[data-source='${source}']`);
  return Object.fromEntries(
    m[1]!
      .split(';')
      .map((d) => d.split(':').map((p) => p.trim().replace(/\s+/g, ' ')))
      .filter((p): p is [string, string] => p.length === 2 && p[0] !== ''),
  );
}

const SOURCES = ['account', 'organisation', 'builtin', 'campaign'] as const;

describe('the section source chips on Review', () => {
  it('give each source its own ground, text or outline', () => {
    const looks = SOURCES.map((s) => {
      const r = sourceRule(s);
      return [r['background'] ?? '', r['color'] ?? '', r['box-shadow'] ?? '', r['border'] ?? ''].join(' | ');
    });
    expect(new Set(looks).size).toBe(SOURCES.length);
  });

  it('do not draw the campaign’s chip in the account template’s accent', () => {
    const campaign = sourceRule('campaign');
    expect(campaign['background']).not.toMatch(/--accent/);
    expect(campaign['color']).not.toMatch(/--accent/);
  });

  it('never use the live colour', () => {
    for (const s of SOURCES) expect(Object.values(sourceRule(s)).join(' '), s).not.toMatch(/--live|--on-live/);
  });
});
