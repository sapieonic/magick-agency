import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Three things the automation screens got wrong on a real screen. happy-dom applies no stylesheet, so
 * this reads the sheets.
 *
 *  - The Rule filter lost its arrow: the filter's `background` shorthand took away the one web-ui's
 *    global.css draws as a `background-image`, and its left padding was made for an icon it has not.
 *  - A phone number broke in its middle in a narrow Customer column.
 *  - A rule's outcomes to tick: each box was stretched as a text field is, over its own words.
 */
const sheet = (file: string): string => readFileSync(resolve(__dirname, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The body of the one rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel = '']) => sel.trim() === selector);
  expect(found, selector).toHaveLength(1);
  return found[0]![2]!;
}

describe('the Automations tab on a real screen', () => {
  const spine = sheet('../../components/agency/SpineListLayout.module.css');

  it('a filter dropdown keeps its arrow, with room for it', () => {
    expect(rule(sheet('../../../../../packages/web-ui/src/global.css'), 'select')).toMatch(/background-image:/);
    const field = rule(spine, '.fieldInput');
    expect(field).toMatch(/background-color:/);
    expect(field).not.toMatch(/background(-image)?:/);
    expect(rule(spine, 'select.fieldInput')).toMatch(/padding-right:\s*32px/);
  });

  it('a filter dropdown with no icon in front has the normal left padding', () => {
    expect(rule(spine, 'select.fieldInput:not(.inputIcon ~ *)')).toMatch(/padding-left:\s*10px/);
  });

  it('a phone number stays on one line', () => {
    expect(rule(sheet('../../components/agency/automations/AutomationRunsTable.module.css'), '.numeric')).toMatch(/white-space:\s*nowrap/);
  });

  it('a rule’s tick boxes are not stretched as its text fields are', () => {
    const css = sheet('../../components/agency/automations/AutomationRules.module.css');
    expect(css).not.toMatch(/\.field input\s*[,{]/);
    expect(css).toMatch(/\.field input:where\(:not\(\[type='checkbox'\]\)\)\s*\{/);
  });
});
