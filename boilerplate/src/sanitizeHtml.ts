/**
 * Allow-list HTML sanitizer for product rich descriptions.
 *
 * The description is typed by the business in the dashboard, but anyone with product access
 * (or a stolen team login) could save a <script> or onerror= handler, and the shop page is
 * where shoppers type card details on the way to PayFast. Web-skimming ("Magecart") attacks
 * work exactly like that, so only formatting tags survive here. The CSP in public/.htaccess
 * is the second layer.
 */
const ALLOWED_TAGS = new Set([
  'P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'SMALL', 'SUB', 'SUP', 'MARK',
  'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'HR', 'SPAN', 'DIV',
  'A', 'IMG', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'CODE', 'PRE',
]);
/** Removed with everything inside them. */
const DROP_WITH_CONTENT = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'MATH', 'FORM', 'TEXTAREA', 'SELECT', 'BUTTON', 'INPUT', 'LINK', 'META', 'BASE']);
const ALLOWED_ATTRS: Record<string, string[]> = {
  A: ['href', 'title'],
  IMG: ['src', 'alt', 'title', 'width', 'height'],
  TD: ['colspan', 'rowspan'],
  TH: ['colspan', 'rowspan'],
};

export function isSafeUrl(value: string, kind: 'href' | 'src'): boolean {
  const v = value.trim();
  if (!v) return false;
  if (kind === 'href' && /^(#|\/(?!\/))/.test(v)) return true; // in-page or same-site path
  try {
    const u = new URL(v, 'https://placeholder.invalid');
    if (kind === 'src') return u.protocol === 'https:' && u.hostname !== 'placeholder.invalid';
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:' || u.protocol === 'tel:';
  } catch {
    return false;
  }
}

function clean(node: Node, doc: Document): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.COMMENT_NODE) {
      child.remove();
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as Element;
    const tag = el.tagName.toUpperCase();
    if (DROP_WITH_CONTENT.has(tag)) {
      el.remove();
      continue;
    }
    clean(el, doc);
    if (!ALLOWED_TAGS.has(tag)) {
      // Unknown wrapper: keep its (already cleaned) text and children, drop the tag.
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    const allowed = ALLOWED_ATTRS[tag] || [];
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (!allowed.includes(name)) {
        el.removeAttribute(attr.name);
      } else if ((name === 'href' || name === 'src') && !isSafeUrl(attr.value, name)) {
        el.removeAttribute(attr.name);
      }
    }
    if (tag === 'A' && el.hasAttribute('href')) {
      el.setAttribute('rel', 'noopener noreferrer nofollow');
      if (/^https?:/i.test(el.getAttribute('href') || '')) el.setAttribute('target', '_blank');
    }
  }
}

export function sanitizeHtml(html: string): string {
  if (!html) return '';
  // DOMParser documents are inert: nothing in them loads or runs while we clean them.
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${html}`, 'text/html');
  clean(doc.body, doc);
  return doc.body.innerHTML;
}
