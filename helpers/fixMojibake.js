/**
 * Repairs "mojibake": UTF-8 text that was decoded as Windows-1252 somewhere and saved that way,
 * e.g. "scope chat â€” we" instead of "scope chat — we", or "cafÃ©" instead of "café".
 *
 * Only sequences that look exactly like a UTF-8 lead byte followed by continuation bytes
 * (as Windows-1252 shows them) are touched, and only when they decode to valid UTF-8, so
 * ordinary accented text ("Crème", "Señor") is left alone.
 */

// Windows-1252 0x80–0x9F, the only bytes whose characters are not U+0080–U+009F.
const CP1252_HIGH = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86,
  0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c,
  0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

// A continuation byte (0x80–0xBF) as Windows-1252 shows it.
const CONT = '[\\u0080-\\u00BF\\u20AC\\u201A\\u0192\\u201E\\u2026\\u2020\\u2021\\u02C6\\u2030\\u0160\\u2039\\u0152\\u017D\\u2018\\u2019\\u201C\\u201D\\u2022\\u2013\\u2014\\u02DC\\u2122\\u0161\\u203A\\u0153\\u017E\\u0178]';
// 2-, 3- and 4-byte UTF-8 sequences: lead byte Â–ß, à–ï, ð–ô.
const SEQUENCE = new RegExp(
  `[\\u00C2-\\u00DF]${CONT}|[\\u00E0-\\u00EF]${CONT}{2}|[\\u00F0-\\u00F4]${CONT}{3}`,
  'g'
);

function toByte(ch) {
  const code = ch.codePointAt(0);
  return code <= 0xff ? code : CP1252_HIGH[code];
}

function repairSequence(seq) {
  const bytes = [...seq].map(toByte);
  if (bytes.some((b) => b === undefined)) return seq;
  const decoded = Buffer.from(bytes).toString('utf8');
  return decoded.includes('�') ? seq : decoded;
}

/** Repair one string. Runs twice to undo text that was mangled twice. */
function fixMojibake(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (let i = 0; i < 2; i += 1) {
    const next = out.replace(SEQUENCE, repairSequence);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Repair every string inside plain objects and arrays. Returns a new value; input is untouched. */
function fixMojibakeDeep(value) {
  if (typeof value === 'string') return fixMojibake(value);
  if (Array.isArray(value)) return value.map(fixMojibakeDeep);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fixMojibakeDeep(v);
    return out;
  }
  return value;
}

/** Text fields an admin edits; repaired if they were saved as mojibake ("â€”" for "—"). */
const PRICING_TEXT_FIELDS = ['billingNote', 'vatNote', 'tiers', 'addOns', 'faqs', 'comparisonFeatures', 'foundingOffer'];

/**
 * Fix mojibake in a saved pricing config (Mongoose doc or plain object) in place. Returns true when something changed.
 * A save once stored FAQ text like "Request an estimate â€” we will…"; this repairs it on the
 * next read and on every admin save, so it can't come back from an old copy.
 */
function repairConfigText(doc) {
  let changed = false;
  for (const key of PRICING_TEXT_FIELDS) {
    const current = typeof doc.get === 'function' ? doc.get(key) : doc[key];
    if (current === undefined || current === null) continue;
    const plain = current && typeof current.toObject === 'function' ? current.toObject() : current;
    const plainArray = Array.isArray(plain)
      ? plain.map((v) => (v && typeof v.toObject === 'function' ? v.toObject() : v))
      : plain;
    const fixed = fixMojibakeDeep(plainArray);
    if (JSON.stringify(fixed) !== JSON.stringify(plainArray)) {
      doc[key] = fixed;
      if (typeof doc.markModified === 'function') doc.markModified(key);
      changed = true;
    }
  }
  return changed;
}

module.exports = { fixMojibake, fixMojibakeDeep, repairConfigText, PRICING_TEXT_FIELDS };
