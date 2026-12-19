import ts from 'typescript';

/**
 * The colour-literal scanner the "no colour of its own" guards share (B29, docs/theming.md §3):
 * `packages/web-ui/test/noColourLiterals.test.ts`, `apps/super-admin/src/__tests__/noColourLiterals.test.ts`
 * and `apps/console/src/__tests__/colourLiterals.test.ts`. Each guard walks its own `src/` (CI
 * scopes a suite by what it reads) and asks this module what in a file is a colour literal, and
 * which corners are fixed ({@link cssFixedRadii}); the allow-lists stay with each guard. Test code
 * only: no app imports it.
 *
 * A colour literal is:
 * - a hex colour (`#3fcf9e`) or a colour function (`rgb()`/`rgba()`, `hsl()`/`hsla()`, `hwb()`,
 *   `lab()`, `lch()`, `oklab()`, `oklch()`, `color()`), anywhere in a CSS value or in a string in
 *   code (`'1px solid #ddd'`, a template string), and so a gradient, a glow or a `color-mix()`
 *   built with one, and a token's literal fallback (`var(--danger, #d64545)`). A colour function
 *   is computed, not written, only when every colour channel is (`` `rgba(${r}, ${g}, ${b}, 0.2)` ``,
 *   `rgb(var(--r) …)`); one written channel makes it a literal (`` `rgba(0, 0, 0, ${a})` ``,
 *   `` `hsl(${h} 70% 50%)` ``). A template is read whole, and so is a string concatenation
 *   (`'rgba(0, 0, 0, ' + a + ')'`), its other operands as computed;
 * - a named colour ({@link NAMED_COLOURS}: every CSS named colour, and the CSS system colours) as a
 *   word of a CSS value, and in code where a string is a colour: the value of a colour key
 *   (`color: 'white'`, `fill="black"`, `el.style.borderColor = '1px solid white'`,
 *   `ctx.fillStyle = 'red'`, `style.setProperty('color', 'red')`), a colour property inside a CSS
 *   string (`` `color: white;` ``), or a `var()` fallback in any string (`'var(--x, red)'`);
 * - any of these inside a data URI, which is decoded first (`fill='%236b6b84'` in an inline SVG,
 *   `;charset=utf-8,` and `;utf8,` included, a textual `;base64,` decoded too), a named colour
 *   there when it is an SVG paint attribute (`fill='red'`) or a colour property of a `style`.
 *
 * CSS is read with its comments out. Code is read with the TypeScript parser, so comments,
 * regular expressions (`/['"]/`), JSX text (`<p>http://x</p>`) and URLs are what they are and
 * never confuse it with a string; only string and template literal contents are scanned. Words in
 * prose, identifiers and the keywords `transparent`, `currentColor` and `inherit` are never colours.
 */

/** Every CSS named colour (CSS Color 4, 148 with the `grey` spellings). */
export const CSS_NAMED_COLOURS = [
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure', 'beige', 'bisque', 'black', 'blanchedalmond',
  'blue', 'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse', 'chocolate', 'coral', 'cornflowerblue',
  'cornsilk', 'crimson', 'cyan', 'darkblue', 'darkcyan', 'darkgoldenrod', 'darkgray', 'darkgreen', 'darkgrey',
  'darkkhaki', 'darkmagenta', 'darkolivegreen', 'darkorange', 'darkorchid', 'darkred', 'darksalmon',
  'darkseagreen', 'darkslateblue', 'darkslategray', 'darkslategrey', 'darkturquoise', 'darkviolet', 'deeppink',
  'deepskyblue', 'dimgray', 'dimgrey', 'dodgerblue', 'firebrick', 'floralwhite', 'forestgreen', 'fuchsia',
  'gainsboro', 'ghostwhite', 'gold', 'goldenrod', 'gray', 'green', 'greenyellow', 'grey', 'honeydew', 'hotpink',
  'indianred', 'indigo', 'ivory', 'khaki', 'lavender', 'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue',
  'lightcoral', 'lightcyan', 'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightgrey', 'lightpink',
  'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray', 'lightslategrey', 'lightsteelblue',
  'lightyellow', 'lime', 'limegreen', 'linen', 'magenta', 'maroon', 'mediumaquamarine', 'mediumblue',
  'mediumorchid', 'mediumpurple', 'mediumseagreen', 'mediumslateblue', 'mediumspringgreen', 'mediumturquoise',
  'mediumvioletred', 'midnightblue', 'mintcream', 'mistyrose', 'moccasin', 'navajowhite', 'navy', 'oldlace',
  'olive', 'olivedrab', 'orange', 'orangered', 'orchid', 'palegoldenrod', 'palegreen', 'paleturquoise',
  'palevioletred', 'papayawhip', 'peachpuff', 'peru', 'pink', 'plum', 'powderblue', 'purple', 'rebeccapurple',
  'red', 'rosybrown', 'royalblue', 'saddlebrown', 'salmon', 'sandybrown', 'seagreen', 'seashell', 'sienna',
  'silver', 'skyblue', 'slateblue', 'slategray', 'slategrey', 'snow', 'springgreen', 'steelblue', 'tan', 'teal',
  'thistle', 'tomato', 'turquoise', 'violet', 'wheat', 'white', 'whitesmoke', 'yellow', 'yellowgreen',
] as const;

/**
 * The CSS system colours (CSS Color 4, the deprecated ones too), lower-cased. All but the
 * deprecated `Background`, which is also a property name (`transition: background 0.2s`).
 */
export const CSS_SYSTEM_COLOURS = [
  'accentcolor', 'accentcolortext', 'activetext', 'buttonborder', 'buttonface', 'buttontext', 'canvas',
  'canvastext', 'field', 'fieldtext', 'graytext', 'highlight', 'highlighttext', 'linktext', 'mark', 'marktext',
  'selecteditem', 'selecteditemtext', 'visitedtext',
  'activeborder', 'activecaption', 'appworkspace', 'buttonhighlight', 'buttonshadow', 'captiontext',
  'inactiveborder', 'inactivecaption', 'inactivecaptiontext', 'infobackground', 'infotext', 'menu', 'menutext',
  'scrollbar', 'threeddarkshadow', 'threedface', 'threedhighlight', 'threedlightshadow', 'threedshadow', 'window',
  'windowframe', 'windowtext',
] as const;

/** Every word that names a colour in CSS: the named colours and the system colours. */
export const NAMED_COLOURS: readonly string[] = [...CSS_NAMED_COLOURS, ...CSS_SYSTEM_COLOURS];

export interface ColourHit {
  /** 1-based line of the value or string the literal is in. */
  readonly line: number;
  /** The literal, normalised ({@link normaliseLiteral}). */
  readonly literal: string;
  /** The declaration value or the source line it was found in, whitespace collapsed. */
  readonly context: string;
}

const HEX = /(?<![\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi;
const FN_NAMES = 'rgba?|hsla?|hwb|lab|lch|oklab|oklch|color';
/** A colour function, closed. */
const FN = new RegExp(`(?<![\\w-])(?:${FN_NAMES})\\([^)]*\\)`, 'gi');
/** In code, also one left open at the end of a string (`'rgba(0, 0, 0, '`, joined later). */
const FN_OPEN = new RegExp(`(?<![\\w-])(?:${FN_NAMES})\\([^)]*(?:\\)|$)`, 'gi');
/* A name as a value word: not part of an identifier, a custom property (`--teal`), a class
   (`.white`), an id, a property name (`white-space`) or a function (`tan(…)`). Longest first, so
   `darkgreen` is one word. */
const NAMED = new RegExp(
  `(?<![\\w.#$-])(?:${[...NAMED_COLOURS].sort((a, b) => b.length - a.length).join('|')})(?![\\w(-])`,
  'gi',
);
/** CSS properties whose value is (or carries) a colour. */
const COLOUR_PROP = /^(?:--[\w-]+|(?:[a-z-]*-)?(?:color|background|border|outline|shadow|fill|stroke|caret|decoration|column-rule)(?:-[a-z-]+)?)$/i;
/** Code keys (style objects, SVG and JSX attributes, assignments, canvas) whose string value is a colour. */
const COLOUR_KEY = /^(?:colou?r|background(?:Color|Image)?|border(?:(?:Top|Right|Bottom|Left|Block|Inline)?(?:Color)?)|outline(?:Color)?|(?:box|text)Shadow|fill|stroke|stopColor|stop-color|floodColor|flood-color|lightingColor|lighting-color|caretColor|textDecorationColor|columnRuleColor|accentColor|fillStyle|strokeStyle|shadowColor)$/;
/** Calls whose first argument names what their second sets: `style.setProperty('color', …)`. */
const SETTERS = new Set(['setProperty', 'setAttribute', 'setAttributeNS']);

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Lower-case, whitespace collapsed, `rgba( 1 ,2 )` as `rgba(1, 2)`: how literals are compared. */
export function normaliseLiteral(literal: string): string {
  return collapse(literal.toLowerCase()).replace(/\(\s*/g, '(').replace(/\s*\)/g, ')').replace(/\s*,\s*/g, ', ');
}

/** CSS comments out, line breaks kept. */
export function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));
}

/** Media types whose base64 payload is text worth reading. */
const TEXTUAL = /^(?:image\/svg\+xml|text\/[\w.+-]+|application\/(?:xml|json|[\w.+-]*\+xml))$/i;

/** One data URI as its text: percent-decoded, a textual base64 payload decoded; else as it is. */
function decodeDataUri(uri: string): string {
  const b64 = /^data:([^,;]*)((?:;[^,;]*)*);base64,([\s\S]*)$/i.exec(uri);
  if (b64) {
    if (!TEXTUAL.test(b64[1]!.trim())) return uri;
    try {
      return `data:${b64[1]}${b64[2]},${atob(b64[3]!.replace(/\s+/g, ''))}`;
    } catch {
      return uri;
    }
  }
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

/** Each data URI in `text`, in `url(…)` (quoted or not) or as the whole of it, decoded. */
function dataUris(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/url\(\s*(["'])(data:[\s\S]*?)\1\s*\)/g)) out.push(decodeDataUri(m[2]!));
  for (const m of text.matchAll(/url\(\s*(data:[^)]*)\)/g)) out.push(decodeDataUri(m[1]!));
  if (/^data:/.test(text)) out.push(decodeDataUri(text));
  return out;
}

/** Data URIs decoded (`%23` → `#`, textual base64 read), so a colour baked into an inline SVG is visible. */
export function decodeDataUris(text: string): string {
  return text
    .replace(/url\(\s*(["'])(data:[\s\S]*?)\1\s*\)/g, (_m, q: string, uri: string) => `url(${q}${decodeDataUri(uri)}${q})`)
    .replace(/url\(\s*(data:[^)]*)\)/g, (_m, uri: string) => `url(${decodeDataUri(uri)})`)
    .replace(/^data:[\s\S]*$/, decodeDataUri);
}

export interface CssDeclaration {
  readonly line: number;
  /** Lower-cased. */
  readonly prop: string;
  readonly value: string;
}

/**
 * Each declaration in `css` (comments already out) with the line its value starts on; selectors
 * and at-rule preludes are left out. A `;` or brace inside quotes or brackets (`url("data:…;utf8,…")`)
 * does not end a declaration.
 */
export function cssDeclarations(css: string): CssDeclaration[] {
  const out: CssDeclaration[] = [];
  const emit = (start: number, end: number) => {
    const seg = css.slice(start, end);
    const m = /^\s*([a-zA-Z0-9_-]+)\s*:\s*/.exec(seg);
    if (!m) return;
    const value = seg.slice(m[0].length).trimEnd();
    if (!value) return;
    const line = css.slice(0, start + m[0].length).split('\n').length;
    out.push({ line, prop: m[1]!.toLowerCase(), value });
  };
  let start = 0;
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth > 0) depth--;
    else if (depth === 0 && (c === ';' || c === '}')) {
      emit(start, i);
      start = i + 1;
    } else if (depth === 0 && c === '{') {
      // A selector (`a:hover {`) or an at-rule prelude: not a declaration.
      start = i + 1;
    }
  }
  emit(start, css.length);
  return out;
}

/** Named colours in a value, outside `url()` and quoted strings (a font's name). */
function namedIn(value: string): string[] {
  const bare = value.replace(/url\((["'])[\s\S]*?\1\s*\)|url\([^)]*\)/g, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '');
  return [...bare.matchAll(NAMED)].map((m) => m[0]);
}

/** Named colours in the `var()` fallbacks of a string (`var(--x, red)`). */
function namedInFallbacks(text: string): string[] {
  return [...text.matchAll(/var\(\s*--[\w-]+\s*,((?:[^()]|\([^()]*\))*)\)/g)].flatMap((m) => namedIn(m[1]!));
}

/** Named colours a decoded data URI paints with: SVG paint attributes and colour properties in it. */
function namedInDataUri(text: string): string[] {
  const attrs = [...text.matchAll(/(?<![\w-])(?:fill|stroke|stop-color|flood-color|lighting-color|color)\s*=\s*(["']?)([a-zA-Z]+)\1/g)]
    .map((m) => m[2]!)
    .filter((w) => NAMED_COLOURS.includes(w.toLowerCase()));
  const styles = [...text.matchAll(/style\s*=\s*(["'])([\s\S]*?)\1/g)].flatMap((m) => namedInCssString(m[2]!));
  const sheets = [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].flatMap((m) => namedInCssString(m[1]!));
  return [...attrs, ...styles, ...sheets];
}

/**
 * Whether a colour function is computed: each of its channels (the first three arguments, after
 * `color()`'s colour space) a substitution or a `var()`.
 */
function isComputed(fn: string): boolean {
  const name = fn.slice(0, fn.indexOf('(')).toLowerCase();
  const inner = fn.slice(fn.indexOf('(') + 1).replace(/\)$/, '');
  // Relative colour syntax from a token (`rgb(from var(--accent) r g b / 50%)`) is the token's.
  if (/^\s*from\s+(?:var\(|currentcolor\b)/i.test(inner)) return true;
  const args = inner.split(/[\s,/]+/).filter(Boolean);
  const channels = (name === 'color' ? args.slice(1) : args).slice(0, 3);
  return channels.every((c) => c.includes('${') || /^var\(/i.test(c));
}

function literalsInValue(value: string, named: boolean, code = false): string[] {
  const text = decodeDataUris(value);
  // A written channel is a number (`lab(s)` in prose is not a colour).
  const fns = [...text.matchAll(code ? FN_OPEN : FN)].map((m) => m[0]).filter((l) => /\d/.test(l.slice(l.indexOf('('))) && !isComputed(l));
  const found = [...[...text.matchAll(HEX)].map((m) => m[0]), ...fns];
  if (named) found.push(...namedIn(text));
  found.push(...namedInFallbacks(text));
  for (const uri of dataUris(value)) found.push(...namedInDataUri(uri));
  return found;
}

/**
 * Every colour literal in a stylesheet: hex and colour functions in any value, named colours in
 * any value (outside `url()` and quotes), and what a data URI in a value paints with.
 */
export function cssColourLiterals(css: string): ColourHit[] {
  const text = stripCssComments(css);
  return cssDeclarations(text).flatMap(({ line, value }) =>
    [...new Set(literalsInValue(value, true).map(normaliseLiteral))].map((literal) => ({ line, literal, context: collapse(value) })),
  );
}

/** Named colours in the colour properties of a CSS fragment held in a string. */
function namedInCssString(text: string): string[] {
  return cssDeclarations(text)
    .filter(({ prop }) => COLOUR_PROP.test(prop))
    .flatMap(({ value }) => namedIn(value));
}

const isColourKey = (key: string) => COLOUR_KEY.test(key) || COLOUR_PROP.test(key);

const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** The name a string is the value of: an object key, a JSX attribute, an assigned property, a setter's first argument. */
function keyOf(node: ts.Node): string | undefined {
  let at: ts.Node = node;
  // `color: cond ? 'white' : 'black'`, `fill={'white'}`, `color: ('white')`, `color: c ?? 'white'`
  while (
    at.parent &&
    (ts.isConditionalExpression(at.parent) ||
      ts.isParenthesizedExpression(at.parent) ||
      ts.isJsxExpression(at.parent) ||
      ts.isAsExpression(at.parent) ||
      (ts.isBinaryExpression(at.parent) && at.parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken))
  ) {
    at = at.parent;
  }
  const p = at.parent;
  if (!p) return undefined;
  if (ts.isPropertyAssignment(p) && p.initializer === at) {
    return ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNoSubstitutionTemplateLiteral(p.name) ? p.name.text : undefined;
  }
  if (ts.isJsxAttribute(p)) return p.name.getText();
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === at) {
    if (ts.isPropertyAccessExpression(p.left)) return p.left.name.text;
    if (ts.isElementAccessExpression(p.left) && ts.isStringLiteralLike(p.left.argumentExpression)) return p.left.argumentExpression.text;
    return undefined;
  }
  if (ts.isCallExpression(p) && p.arguments[1] === at) {
    const callee = ts.isPropertyAccessExpression(p.expression) ? p.expression.name.text : undefined;
    const first = p.arguments[0];
    if (callee && SETTERS.has(callee) && first && ts.isStringLiteralLike(first)) return first.text;
  }
  return undefined;
}

/** A template's text with each substitution as `${}`. */
function templateText(node: ts.TemplateExpression): string {
  return node.head.text + node.templateSpans.map((s) => '${}' + s.literal.text).join('');
}

/** A `+` chain's operands, left to right. */
function plusOperands(node: ts.Expression): ts.Expression[] {
  return isPlus(node) ? [...plusOperands(node.left), ...plusOperands(node.right)] : [node];
}

/** A string-ish node's text: a string, a template (substitutions as `${}`), or a `+` chain of them. */
function textOf(node: ts.Expression): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return templateText(node);
  if (isPlus(node)) {
    const ops = plusOperands(node);
    if (!ops.some((o) => ts.isStringLiteralLike(o) || ts.isTemplateExpression(o))) return undefined;
    return ops
      .map((o) =>
        ts.isStringLiteral(o) || ts.isNoSubstitutionTemplateLiteral(o)
          ? o.text
          : ts.isTemplateExpression(o)
            ? templateText(o)
            : ts.isNumericLiteral(o)
              ? o.text
              : '${}',
      )
      .join('');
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
    // A string or template inside a `+` chain is read with the chain, at its root.
    const inChain = node.parent !== undefined && isPlus(node.parent);
    const text = ts.isExpression(node) && !inChain ? textOf(node) : undefined;
    if (text !== undefined) {
      const key = keyOf(node);
      const found = literalsInValue(text, key !== undefined && isColourKey(key), true);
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

/**
 * Fixed-size `border-radius` values (any `border-*-radius` too) of 4px or more in a stylesheet:
 * corners come from the palette's radius scale (`--radius`, `-lg`, `-xl`, `-2xl`, or `calc()` of
 * them). Pills (`999px`, `9999px`), circles (`50%`) and hairline caps (up to 3px) are shapes, not
 * a palette's character, and pass. `literal` is the size (`12px`), once per occurrence.
 */
export function cssFixedRadii(css: string): ColourHit[] {
  return cssDeclarations(stripCssComments(css))
    .filter(({ prop }) => /^border(-[a-z]+)*-radius$/.test(prop))
    .flatMap(({ line, value }) => {
      const context = collapse(value);
      return [...context.matchAll(/(?<![\w.-])(\d+(?:\.\d+)?)px\b/g)]
        .filter((m) => {
          const px = Number(m[1]);
          return px >= 4 && px !== 999 && px !== 9999;
        })
        .map((m) => ({ line, literal: m[0], context }));
    });
}
