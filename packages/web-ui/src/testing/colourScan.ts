import ts from 'typescript';

/**
 * The colour-literal scanner the "no colour of its own" guards share (B29, docs/theming.md §3):
 * `packages/web-ui/test/noColourLiterals.test.ts`, `apps/super-admin/src/__tests__/noColourLiterals.test.ts`
 * and `apps/console/src/__tests__/colourLiterals.test.ts`. Each guard walks its own `src/` (CI
 * scopes a suite by what it reads) and asks this module what in a file is a colour literal; the
 * allow-lists stay with each guard. Test code only: no app imports it.
 *
 * A colour literal is:
 * - a hex colour (`#3fcf9e`), `rgb()`/`rgba()`, `hsl()`/`hsla()`, anywhere in a CSS value or in a
 *   string in code (`'1px solid #ddd'`, a template string), and so a gradient, a glow or a
 *   `color-mix()` built with one, and a token's literal fallback (`var(--danger, #d64545)`);
 * - a named colour (`white`, `black`, ...) as a word of a CSS value, and in code where a string is
 *   a colour: the value of a colour key (`color: 'white'`, `fill="black"`,
 *   `el.style.borderColor = '1px solid white'`), or a colour property inside a CSS string
 *   (`` `color: white;` ``);
 * - any of these inside a data URI, which is decoded first (`fill='%236b6b84'` in an inline SVG).
 *
 * CSS is read with its comments out. Code is read with the TypeScript parser, so comments,
 * regular expressions (`/['"]/`), JSX text (`<p>http://x</p>`) and URLs are what they are and
 * never confuse it with a string; only string and template literal contents are scanned.
 */

export const NAMED_COLOURS = [
  'white', 'black', 'red', 'green', 'blue', 'yellow', 'orange', 'purple', 'violet', 'pink', 'gray',
  'grey', 'silver', 'gold', 'navy', 'teal', 'cyan', 'magenta', 'lime', 'olive', 'maroon', 'indigo',
  'aqua', 'fuchsia', 'brown',
] as const;

export interface ColourHit {
  /** 1-based line of the value or string the literal is in. */
  readonly line: number;
  /** The literal, normalised ({@link normaliseLiteral}). */
  readonly literal: string;
  /** The declaration value or the source line it was found in, whitespace collapsed. */
  readonly context: string;
}

const HEX = /(?<![\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi;
const FN = /\b(?:rgba?|hsla?)\([^)]*\)/gi;
/* A name as a value word: not part of an identifier, a custom property (`--teal`), a class
   (`.white`), an id or a property name (`white-space`). */
const NAMED = new RegExp(`(?<![\\w.#-])(?:${NAMED_COLOURS.join('|')})(?![\\w-])`, 'gi');
/** CSS properties whose value is (or carries) a colour. */
const COLOUR_PROP = /^(?:--[\w-]+|(?:[a-z-]*-)?(?:color|background|border|outline|shadow|fill|stroke|caret|decoration|column-rule)(?:-[a-z-]+)?)$/i;
/** Code keys (style objects, SVG and JSX attributes, assignments) whose string value is a colour. */
const COLOUR_KEY = /^(?:colou?r|background(?:Color|Image)?|border(?:(?:Top|Right|Bottom|Left|Block|Inline)?(?:Color)?)|outline(?:Color)?|(?:box|text)Shadow|fill|stroke|stopColor|stop-color|floodColor|lightingColor|caretColor|textDecorationColor|columnRuleColor|accentColor)$/;

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Lower-case, whitespace collapsed, `rgba( 1 ,2 )` as `rgba(1, 2)`: how literals are compared. */
export function normaliseLiteral(literal: string): string {
  return collapse(literal.toLowerCase()).replace(/\(\s*/g, '(').replace(/\s*\)/g, ')').replace(/\s*,\s*/g, ', ');
}

/** CSS comments out, line breaks kept. */
export function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));
}

/** Data URIs decoded (`%23` → `#`), so a colour baked into an inline SVG is visible. */
export function decodeDataUris(text: string): string {
  const decode = (uri: string) => {
    try {
      return decodeURIComponent(uri);
    } catch {
      return uri;
    }
  };
  return text
    .replace(/url\(\s*(["'])(data:[\s\S]*?)\1\s*\)/g, (_m, q: string, uri: string) => `url(${q}${decode(uri)}${q})`)
    .replace(/url\(\s*(data:[^)]*)\)/g, (_m, uri: string) => `url(${decode(uri)})`)
    .replace(/^data:[\s\S]*$/, decode);
}

export interface CssDeclaration {
  readonly line: number;
  /** Lower-cased. */
  readonly prop: string;
  readonly value: string;
}

/**
 * Each declaration in `css` (comments already out) with the line its value starts on; selectors
 * and at-rule preludes are left out.
 */
export function cssDeclarations(css: string): CssDeclaration[] {
  const out: CssDeclaration[] = [];
  for (const m of css.matchAll(/([a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)/g)) {
    // A selector such as `a:hover {` matches too; it is followed by `{`, so skip it.
    const after = css.slice(m.index + m[0].length).trimStart();
    if (after.startsWith('{')) continue;
    const line = css.slice(0, m.index + m[0].indexOf(m[2]!)).split('\n').length;
    out.push({ line, prop: m[1]!.toLowerCase(), value: m[2]! });
  }
  return out;
}

/** Named colours in a value, outside `url()` and quoted strings (a font's name). */
function namedIn(value: string): string[] {
  const bare = value.replace(/url\([^)]*\)/g, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '');
  return [...bare.matchAll(NAMED)].map((m) => m[0]);
}

function literalsInValue(value: string, named: boolean): string[] {
  const text = decodeDataUris(value);
  // A colour function whose channels are interpolated (`rgba(${r}, …)`) is computed, not written.
  const found = [...text.matchAll(HEX), ...text.matchAll(FN)].map((m) => m[0]).filter((l) => !l.includes('${'));
  if (named) found.push(...namedIn(text));
  return found;
}

/**
 * Every colour literal in a stylesheet: hex and colour functions in any value, named colours in
 * any value (outside `url()` and quotes).
 */
export function cssColourLiterals(css: string): ColourHit[] {
  const text = decodeDataUris(stripCssComments(css));
  return cssDeclarations(text).flatMap(({ line, value }) =>
    literalsInValue(value, true).map((l) => ({ line, literal: normaliseLiteral(l), context: collapse(value) })),
  );
}

/** Named colours in the colour properties of a CSS fragment held in a string. */
function namedInCssString(text: string): string[] {
  return cssDeclarations(text)
    .filter(({ prop }) => COLOUR_PROP.test(prop))
    .flatMap(({ value }) => namedIn(value));
}

/** The name a string is the value of: an object key, a JSX attribute, an assigned property. */
function keyOf(node: ts.Node): string | undefined {
  let at: ts.Node = node;
  // `color: cond ? 'white' : 'black'`, `fill={'white'}`, `color: ('white')`
  while (
    at.parent &&
    (ts.isConditionalExpression(at.parent) ||
      ts.isParenthesizedExpression(at.parent) ||
      ts.isJsxExpression(at.parent) ||
      ts.isBinaryExpression(at.parent) && at.parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
  ) {
    at = at.parent;
  }
  const p = at.parent;
  if (!p) return undefined;
  if (ts.isPropertyAssignment(p) && p.initializer === at) {
    return ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
  }
  if (ts.isJsxAttribute(p)) return p.name.getText();
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === at) {
    return ts.isPropertyAccessExpression(p.left) ? p.left.name.text : undefined;
  }
  return undefined;
}

/**
 * Every colour literal in a TS/TSX file's string and template literal contents (see the module
 * comment for what counts). `fileName` picks the parser's flavour (`.tsx` reads JSX).
 */
export function codeColourLiterals(source: string, fileName = 'file.tsx'): ColourHit[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const lines = source.split('\n');
  const hits: ColourHit[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const text = decodeDataUris(node.text);
      const key = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? keyOf(node) : undefined;
      const found = literalsInValue(text, key !== undefined && COLOUR_KEY.test(key));
      if (text.includes(':')) found.push(...namedInCssString(text));
      if (found.length) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const context = collapse(lines[line - 1] ?? '');
        for (const l of new Set(found.map(normaliseLiteral))) hits.push({ line, literal: l, context });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** A file's colour literals by its extension: `.css` as a stylesheet, anything else as code. */
export function colourLiterals(fileName: string, source: string): ColourHit[] {
  return fileName.endsWith('.css') ? cssColourLiterals(source) : codeColourLiterals(source, fileName);
}
