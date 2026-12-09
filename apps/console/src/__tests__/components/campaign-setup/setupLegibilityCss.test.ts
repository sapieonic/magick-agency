import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Words that carry meaning are never faded, and small links keep a finger's target on a phone.
 * jsdom applies no stylesheet, so the rules are read as written (comments stripped).
 */

function css(file: string): string {
  return readFileSync(resolve(__dirname, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Every rule's selector with its body. */
function rules(text: string): Array<{ selector: string; body: string }> {
  return Array.from(text.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({ selector: m[1]!.trim(), body: m[2]! }));
}

describe('ChoiceCardGroup: a disabled card', () => {
  const cards = rules(css('../../../components/campaign-setup/ChoiceCardGroup.module.css'));

  it('never fades the whole card, so its reason line and a chosen read-only card stay legible', () => {
    const whole = cards.filter((r) => r.selector.split(',').some((s) => s.trim() === ".card[data-disabled='true']"));
    expect(whole.length).toBeGreaterThan(0);
    for (const rule of whole) expect(rule.body).not.toMatch(/opacity/);
  });

  it('fades only an unchosen card’s control, icon, title and description, never the reason', () => {
    const faded = cards.filter((r) => /opacity/.test(r.body));
    for (const rule of faded) {
      for (const selector of rule.selector.split(',')) {
        expect(selector).toMatch(/:not\(\[data-selected='true'\]\)/);
        expect(selector).not.toMatch(/\.reason/);
      }
    }
    const reason = cards.find((r) => r.selector === '.reason');
    expect(reason?.body).toMatch(/color:\s*var\(--text-secondary\)/);
  });
});

describe('The message picker’s link buttons', () => {
  it('keep the 44px touch floor on a phone or a touch screen', () => {
    const text = css('../../../pages/campaigns/agency/setup/DiallingModeBlock.module.css');
    const media = text.match(/@media[^{]*\(pointer:\s*coarse\)[^{]*\{([\s\S]*?\})\s*\}/);
    expect(media).not.toBeNull();
    expect(media![0]).toMatch(/max-width:\s*768px/);
    expect(media![1]).toMatch(/\.linkButton\s*\{[^}]*min-height:\s*44px/);
  });
});
