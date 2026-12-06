/**
 * A small TwiML reader for the mock Twilio carrier: enough XML to follow the documents our
 * answer callbacks return (docs/twilio.md §2.4, §2.10). It reads elements, attributes (single or
 * double quoted, entities unescaped) and text, skips the XML declaration and comments, and
 * refuses anything that is not one well-formed `<Response>` root, as Twilio refuses a document it
 * cannot parse (its error 12100, after which the call is hung up).
 */

export interface TwimlNode {
  name: string;
  attrs: Record<string, string>;
  /** The element's own text, entities unescaped, trimmed. */
  text: string;
  children: TwimlNode[];
}

export type TwimlParse = { ok: true; root: TwimlNode } | { ok: false; error: string };

export const xmlUnescape = (s: string): string => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&amp;/g, '&');

const TOKEN = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|(<)/g;
const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function parseTwiml(xml: string): TwimlParse {
  const stack: TwimlNode[] = [];
  let root: TwimlNode | null = null;
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(xml); m; m = TOKEN.exec(xml)) {
    if (m[6]) return { ok: false, error: `unparseable markup at offset ${m.index}` };
    if (m[5] !== undefined) {
      const text = m[5];
      if (stack.length === 0) {
        if (text.trim() !== '') return { ok: false, error: 'text outside the root element' };
        continue;
      }
      const top = stack[stack.length - 1]!;
      top.text = `${top.text}${xmlUnescape(text)}`;
      continue;
    }
    const name = m[2];
    if (!name) continue; // declaration or comment
    if (m[1]) {
      const open = stack.pop();
      if (!open || open.name !== name) return { ok: false, error: `</${name}> closes ${open ? `<${open.name}>` : 'nothing'}` };
      open.text = open.text.trim();
      if (stack.length === 0) root = open;
      continue;
    }
    const attrs: Record<string, string> = {};
    ATTR.lastIndex = 0;
    for (let a = ATTR.exec(m[3] ?? ''); a; a = ATTR.exec(m[3] ?? '')) attrs[a[1]!] = xmlUnescape(a[2] ?? a[3] ?? '');
    const node: TwimlNode = { name, attrs, text: '', children: [] };
    if (stack.length === 0 && root) return { ok: false, error: 'more than one root element' };
    if (stack.length > 0) stack[stack.length - 1]!.children.push(node);
    if (m[4]) {
      if (stack.length === 0) root = node;
    } else {
      stack.push(node);
    }
  }
  if (stack.length > 0) return { ok: false, error: `<${stack[stack.length - 1]!.name}> is never closed` };
  if (!root) return { ok: false, error: 'no root element' };
  if (root.name !== 'Response') return { ok: false, error: `the root is <${root.name}>, not <Response>` };
  return { ok: true, root };
}
