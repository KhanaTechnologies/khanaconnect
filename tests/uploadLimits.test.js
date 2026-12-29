/** Run: node tests/uploadLimits.test.js — uploads still work, and bad field names are refused. No database, no internet. */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { FIELD_NAME_LIMITS } = require('../helpers/uploadLimits');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { ...FIELD_NAME_LIMITS, fileSize: 1024 } });
app.post('/one', upload.single('image'), (req, res) =>
  res.json({ body: req.body, file: req.file && { name: req.file.originalname, type: req.file.mimetype, size: req.file.buffer.length } }));
app.post('/any', upload.any(), (req, res) => res.json({ body: req.body, files: req.files.map((f) => f.fieldname) }));
app.use((err, req, res, next) => res.status(400).json({ code: err.code, isMulter: err instanceof multer.MulterError }));

const server = http.createServer(app).listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (url, fields, files = []) => {
    const form = new FormData();
    for (const [k, v] of fields) form.append(k, v);
    for (const [k, bytes, name] of files) form.append(k, new Blob([bytes], { type: 'image/png' }), name);
    const r = await fetch(base + url, { method: 'POST', body: form, signal: AbortSignal.timeout(10000) });
    return { status: r.status, ...(await r.json()) };
  };
  try {
    let r = await send('/one', [['name', 'Blue mug'], ['price', '120'], ['sizes', '["S","M"]']], [['image', 'abcd', 'mug.png']]);
    assert.deepStrictEqual(r, { status: 200, body: { name: 'Blue mug', price: '120', sizes: '["S","M"]' }, file: { name: 'mug.png', type: 'image/png', size: 4 } });

    r = await send('/any', [['tags[0]', 'a'], ['tags[1]', 'b'], ['address[city]', 'Durban']], [['images[0]', 'a', 'a.png'], ['images[1]', 'b', 'b.png']]);
    assert.deepStrictEqual(r, { status: 200, body: { tags: ['a', 'b'], address: { city: 'Durban' } }, files: ['images[0]', 'images[1]'] });

    r = await send('/one', [], [['image', 'x'.repeat(2000), 'big.png']]);
    assert.deepStrictEqual(r, { status: 400, code: 'LIMIT_FILE_SIZE', isMulter: true });
    r = await send('/one', [], [['photo', 'x', 'x.png']]);
    assert.deepStrictEqual(r, { status: 400, code: 'LIMIT_UNEXPECTED_FILE', isMulter: true });

    r = await send('/any', [[`a${'[b]'.repeat(11)}`, 'x']]);
    assert.deepStrictEqual(r, { status: 400, code: 'LIMIT_FIELD_NESTING', isMulter: true });
    r = await send('/any', [['a[1001]', 'x']]);
    assert.deepStrictEqual(r, { status: 400, code: 'LIMIT_FIELD_ARRAY_INDEX', isMulter: true });

    r = await send('/one', [['name', 'still working']]);
    assert.strictEqual(r.status, 200);

    // Every upload in the app uses the limits.
    const dir = path.join(__dirname, '..', 'routes');
    let seen = 0;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
      const code = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of code.matchAll(/\bmulter\(\{/g)) {
        seen += 1;
        assert(code.slice(m.index, m.index + 200).includes('...FIELD_NAME_LIMITS'), `${f}: an upload without FIELD_NAME_LIMITS`);
      }
    }
    assert(seen >= 11, `expected at least 11 uploads, found ${seen}`);
    console.log(`uploadLimits: all passed (${seen} uploads checked)`);
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
