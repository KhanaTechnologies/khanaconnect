/**
 * Offline checks for posts approved in Deskmate: the posting key, "exactly what was approved",
 * one approval = one post, cancelling, and publishing at most once.
 * No database, no network, no Meta, no uploads: node tests/approvedPosts.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const express = require('express');
const FormData = require('form-data');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const abs = (p) => path.join(__dirname, '..', p);
function stubModule(rel, exportsObj) {
  const file = require.resolve(abs(rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}

// ---------------------------------------------------------------- a tiny collection
function matches(row, filter) {
  return Object.entries(filter).every(([k, want]) => {
    if (k === '$or') return want.some((f) => matches(row, f));
    const v = row[k];
    if (want === null) return v == null;
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      return Object.entries(want).every(([op, x]) => {
        if (op === '$in') return x.includes(v);
        if (v == null) return false;
        if (op === '$gt') return v > x;
        if (op === '$lt') return v < x;
        throw new Error(`op ${op}`);
      });
    }
    return String(v) === String(want);
  });
}
function collection(uniqueKey) {
  const rows = [];
  let n = 0;
  const doc = (row) =>
    row &&
    Object.assign(
      Object.create({
        async save() {
          Object.assign(row, this, { updatedAt: new Date() });
        },
        toObject() {
          return { ...row };
        },
      }),
      row
    );
  const query = (value) => {
    const q = Promise.resolve(value);
    return Object.assign(q, { lean: () => q, select: () => q, sort: () => q, limit: () => q });
  };
  const change = (f, u) => {
    const row = rows.find((r) => matches(r, f));
    if (row) Object.assign(row, u.$set, { updatedAt: new Date() });
    return row;
  };
  return {
    rows,
    findOne: (f) => query(doc(rows.find((r) => matches(r, f)))),
    findById: (id) => query(doc(rows.find((r) => r._id === String(id)))),
    find: (f) => query(rows.filter((r) => matches(r, f)).map(doc)),
    countDocuments: async (f) => rows.filter((r) => matches(r, f)).length,
    async create(data) {
      const key = uniqueKey(data);
      if (key && rows.some((r) => uniqueKey(r) === key)) {
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      }
      n += 1;
      const row = { _id: String(n).padStart(24, 'a'), createdAt: new Date(), updatedAt: new Date(), ...data };
      rows.push(row);
      return doc(row);
    },
    findOneAndUpdate: (f, u) => query(doc(change(f, u))),
    updateOne: async (f, u) => change(f, u),
  };
}

const posts = collection((r) => r.approvalId && `${r.client_id}/${r.approvalId}`);
const keys = collection((r) => r.keyHash);
const clients = [
  {
    clientID: 'KHANA',
    role: 'admin',
    companyName: 'Khana',
    metaAds: { pageId: '1', pageName: 'Khana Technologies', instagramUserId: '2', instagramUsername: 'khana' },
  },
  { clientID: 'SHOP', role: 'client', metaAds: {} },
];
stubModule('models/SaasSocialPost.js', posts);
stubModule('models/PostingKey.js', keys);
stubModule('models/client.js', {
  findOne: (f) => {
    const q = Promise.resolve(clients.find((c) => c.clientID === f.clientID));
    return Object.assign(q, { select: () => q, lean: () => q });
  },
});

let uploads = 0;
let uploadHook = null;
stubModule('helpers/publicAssetUpload.js', {
  uploadPublicAsset: async () => {
    uploads += 1;
    if (uploadHook) await uploadHook();
    return { url: `https://cdn.test/${uploads}.jpg` };
  },
});

let jobs = [];
stubModule('config/agenda.js', {
  JOB_NAMES: { SOCIAL_POST: 'meta-social:publish' },
  isAgendaReady: () => true,
  isSchedulerDisabled: () => false,
  getAgenda: () => ({
    create: (name, data) => {
      const job = {
        name,
        data,
        attrs: { _id: crypto.randomUUID() },
        schedule: (when) => Object.assign(job, { when }),
        save: async () => jobs.push(job),
      };
      return job;
    },
  }),
  cancelJobs: async (name, data) => {
    jobs = jobs.filter((j) => j.name !== name || j.data.postId !== data.postId);
  },
});

let publishResult = null;
let publishCalls = 0;
stubModule('services/saas/MetaAdsService.js', {
  publishSocialPost: async () => {
    publishCalls += 1;
    if (publishResult instanceof Error) throw publishResult;
    return publishResult;
  },
});
const emails = [];
require(abs('helpers/failureEmail.js')).sendErrorEmail = async (m) => {
  emails.push(m);
  return { ok: true };
};
stubModule('helpers/teamAuth.js', {
  resolveSessionFromToken: async (d) => ({
    client: clients.find((c) => c.clientID === d.clientID),
    member: d.memberId ? { _id: d.memberId } : null,
    platformAdmin: d.clientID === 'KHANA' && d.memberId === 'owner',
    isApiToken: !d.memberId,
  }),
});

const authJwt = require(abs('helpers/jwt.js'));
const { approvalHash, sha256, MAX_PER_DAY } = require(abs('helpers/approvedPost.js'));
const { processScheduledSocialPost } = require(abs('jobs/handlers/processScheduledSocialPost.js'));

// The same layers as app.js, in the same order.
const app = express();
app.use(express.json());
app.use('/api/v1', authJwt());
app.use('/api/v1/posting-keys', require(abs('routes/postingKeys.js')));
app.use('/api/v1/approved-posts', require(abs('routes/approvedPosts.js')));
app.get('/api/v1/orders', (_req, res) => res.json({ secret: 'orders' }));
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ ok: false, message: err.message }));

let base = '';
function call(method, url, { token, headers = {}, body, form } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (body) h['content-type'] = 'application/json';
    if (form) Object.assign(h, form.getHeaders());
    const req = http.request(base + url, { method, headers: h, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => {
        text += c;
      });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') }));
    });
    req.on('error', reject);
    if (form) form.pipe(req);
    else req.end(body ? JSON.stringify(body) : undefined);
  });
}

const MIN = 60 * 1000;
const iso = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d+Z$/, 'Z');
const newId = () => crypto.randomBytes(16).toString('hex');
const picture = (w, h, kind = 'jpeg') => sharp({ create: { width: w, height: h, channels: 3, background: '#1b2559' } })[kind]().toBuffer();
let jpeg;
let KEY = '';

function send(id, over = {}, { files = [jpeg], hash, token = KEY } = {}) {
  const post = {
    destinations: ['facebook', 'instagram'],
    scheduledFor: iso(5 * MIN),
    caption: 'Booked while you slept.\n\nkhanatechnologies.co.za',
    ...over,
  };
  const form = new FormData();
  form.append('destinations', post.destinations.join(','));
  form.append('scheduledFor', post.scheduledFor);
  form.append('caption', post.caption);
  form.append('approvedHash', hash || approvalHash({ ...post, imageHashes: files.map(sha256) }));
  files.forEach((f, i) => form.append('images', f, { filename: `${i + 1}.jpg`, contentType: 'image/jpeg' }));
  return call('POST', '/api/v1/approved-posts', { token, headers: { 'idempotency-key': id }, form });
}
const rowOf = (id) => posts.rows.find((r) => r.approvalId === id);
const view = async (id) => (await call('GET', `/api/v1/approved-posts/${id}`, { token: KEY })).body.data;
const cancel = (id) => call('POST', `/api/v1/approved-posts/${id}/cancel`, { token: KEY });
const runJob = (id) => processScheduledSocialPost({ clientId: 'KHANA', postId: rowOf(id)._id });
const OK = { facebook: { postId: '1_99' }, instagram: { mediaId: '7', instagramUsername: 'khana' }, errors: [] };

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- the key
const login = (claims) => jwt.sign(claims, process.env.JWT_SECRET);
const owner = () => login({ clientID: 'KHANA', memberId: 'owner', loginType: 'team' });

test('only the Khana owner can make, see or switch off keys', async () => {
  const others = [
    undefined,
    login({ clientID: 'KHANA', memberId: 'staff', loginType: 'team' }),
    login({ clientID: 'KHANA' }), // public storefront token
    login({ clientID: 'SHOP', memberId: 'owner' }),
  ];
  for (const token of others) {
    for (const [m, u, body] of [['GET', ''], ['POST', '', { name: 'x' }], ['DELETE', `/${'a'.repeat(24)}`]]) {
      const r = await call(m, `/api/v1/posting-keys${u}`, { token, body });
      assert.ok([401, 403].includes(r.status), `${m} ${r.status}`);
    }
  }
  assert.strictEqual(keys.rows.length, 0);
});

test('a key is shown once and stored only as a hash', async () => {
  const made = await call('POST', '/api/v1/posting-keys', { token: owner(), body: { name: 'Deskmate' } });
  assert.strictEqual(made.status, 201);
  KEY = made.body.data.token;
  assert.match(KEY, /^kpk_[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(keys.rows).includes(KEY.slice(4)));
  const list = JSON.stringify((await call('GET', '/api/v1/posting-keys', { token: owner() })).body);
  assert.ok(list.includes(KEY.slice(-4)) && !list.includes('kpk_') && !list.includes('sha256'));
});

test('a key opens approved posts and nothing else', async () => {
  assert.strictEqual((await call('GET', '/api/v1/orders', { token: KEY })).status, 401);
  assert.strictEqual((await call('GET', '/api/v1/posting-keys', { token: KEY })).status, 401);
  const r = await call('GET', '/api/v1/approved-posts/account', { token: KEY });
  assert.deepStrictEqual(r.body.data.accounts, {
    facebook: { name: 'Khana Technologies' },
    instagram: { name: '@khana' },
  });
});

test('no key, a made-up key, a dashboard login and an expired key are refused', async () => {
  const expired = `kpk_${'b'.repeat(64)}`;
  keys.rows.push({ _id: 'x', client_id: 'KHANA', keyHash: `sha256:${sha256(expired)}`, expiresAt: new Date(Date.now() - 1000) });
  for (const token of ['', 'kpk_x', `kpk_${'0'.repeat(64)}`, owner(), expired]) {
    assert.strictEqual((await send(newId(), {}, { token })).status, 401);
  }
  assert.strictEqual(posts.rows.length, 0);
});

// ---------------------------------------------------------------- scheduling
test('an approved post is scheduled for its time, with no automatic second try', async () => {
  const id = newId();
  const r = await send(id);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.data.status, 'scheduled');
  assert.strictEqual(jobs.length, 1);
  assert.strictEqual(jobs[0].data._attempt, 2);
  assert.strictEqual(jobs[0].when.getTime(), new Date(rowOf(id).scheduledFor).getTime());
  assert.strictEqual(rowOf(id).mediaType, 'IMAGE');
});

test('several pictures make a carousel, in the approved order', async () => {
  const id = newId();
  const second = await picture(1080, 1080);
  assert.strictEqual((await send(id, {}, { files: [jpeg, second] })).status, 201);
  assert.strictEqual(rowOf(id).mediaType, 'CAROUSEL');
  assert.strictEqual(rowOf(id).imageUrls.length, 2);
  const hash = approvalHash({ destinations: ['facebook'], scheduledFor: iso(5 * MIN), caption: 'x', imageHashes: [jpeg, second].map(sha256) });
  assert.strictEqual((await send(newId(), { destinations: ['facebook'], caption: 'x' }, { files: [second, jpeg], hash })).status, 400);
});

test('the same request again is the same post: no second upload or job', async () => {
  const id = newId();
  const at = { scheduledFor: iso(6 * MIN) };
  await send(id, at);
  const before = [uploads, jobs.length, posts.rows.length];
  const again = await send(id, at);
  assert.deepStrictEqual([again.status, again.body.data.status], [200, 'scheduled']);
  assert.deepStrictEqual([uploads, jobs.length, posts.rows.length], before);
});

test('two identical requests at the same moment make one post', async () => {
  const id = newId();
  const at = { scheduledFor: iso(6 * MIN) };
  const before = jobs.length;
  const both = await Promise.all([send(id, at), send(id, at)]);
  assert.ok(both.some((r) => r.status === 201));
  assert.ok(both.every((r) => [200, 201, 409].includes(r.status)));
  assert.strictEqual(jobs.length, before + 1);
  assert.strictEqual(posts.rows.filter((r) => r.approvalId === id).length, 1);
});

test('an approval can not be used for another post', async () => {
  const id = newId();
  await send(id);
  assert.strictEqual((await send(id, { caption: 'Something else entirely.' })).status, 409);
  assert.match(rowOf(id).caption, /Booked while you slept/);
});

test('anything changed after the approval is refused', async () => {
  const good = { destinations: ['facebook'], scheduledFor: iso(5 * MIN), caption: 'One.' };
  const hash = approvalHash({ ...good, imageHashes: [sha256(jpeg)] });
  const other = await picture(1080, 1080);
  const count = posts.rows.length;
  for (const [over, files] of [
    [{ ...good, caption: 'Two.' }, [jpeg]],
    [{ ...good, destinations: ['facebook', 'instagram'] }, [jpeg]],
    [{ ...good, scheduledFor: iso(9 * MIN) }, [jpeg]],
    [good, [other]],
    [good, [jpeg, jpeg]],
  ]) {
    const r = await send(newId(), over, { files, hash });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.message, /exactly what was approved/);
  }
  assert.strictEqual(posts.rows.length, count);
});

test('line breaks changed by the sender are still the same caption', async () => {
  const at = { scheduledFor: iso(5 * MIN), destinations: ['facebook', 'instagram'] };
  const hash = approvalHash({ ...at, caption: 'One.\n\nTwo.', imageHashes: [sha256(jpeg)] });
  const id = newId();
  assert.strictEqual((await send(id, { ...at, caption: 'One.\r\n\r\nTwo.' }, { hash })).status, 201);
  assert.strictEqual(rowOf(id).caption, 'One.\n\nTwo.');
});

test('a bad time, a wrong picture and an unconnected account are refused', async () => {
  assert.strictEqual((await send(newId(), { scheduledFor: iso(MIN / 2) })).body.code, 'too_late');
  assert.strictEqual((await send(newId(), { scheduledFor: iso(90 * 24 * 60 * MIN) })).body.code, 'too_far');
  assert.match((await send(newId(), {}, { files: [await picture(1080, 1350, 'png')] })).body.message, /JPEG/);
  assert.match((await send(newId(), {}, { files: [await picture(1080, 1920)] })).body.message, /1080x1920/);
  assert.match((await send(newId(), {}, { files: [Buffer.from('not a picture')] })).body.message, /not a picture/);
  const meta = clients[0].metaAds;
  clients[0].metaAds = { ...meta, instagramUserId: '' };
  try {
    assert.strictEqual((await send(newId())).body.code, 'not_connected');
  } finally {
    clients[0].metaAds = meta;
  }
});

test('a failed upload schedules nothing, and the same approval can finish later', async () => {
  const id = newId();
  const at = { scheduledFor: iso(5 * MIN) };
  const before = jobs.length;
  uploadHook = async () => {
    throw new Error('cdn down');
  };
  const r = await send(id, at);
  uploadHook = null;
  assert.deepStrictEqual([r.status, rowOf(id).status, jobs.length], [502, 'draft', before]);
  assert.strictEqual((await send(id, at)).status, 201);
  assert.strictEqual(jobs.length, before + 1);
});

// ---------------------------------------------------------------- cancelling
test('cancel stops a scheduled post for good', async () => {
  const id = newId();
  const at = { scheduledFor: iso(5 * MIN) };
  await send(id, at);
  assert.strictEqual((await cancel(id)).body.data.status, 'cancelled');
  assert.ok(!jobs.some((j) => j.data.postId === rowOf(id)._id));
  publishCalls = 0;
  assert.ok((await runJob(id)).skipped);
  assert.strictEqual(publishCalls, 0);
  assert.strictEqual((await send(id, at)).body.data.status, 'cancelled');
});

test('cancel during the upload wins', async () => {
  const id = newId();
  const before = jobs.length;
  uploadHook = async () => {
    uploadHook = null;
    await cancel(id);
  };
  assert.strictEqual((await send(id)).body.data.status, 'cancelled');
  assert.strictEqual(jobs.length, before);
});

test('cancel before the request arrives keeps it from ever being scheduled', async () => {
  const id = newId();
  assert.strictEqual((await cancel(id)).body.data.status, 'cancelled');
  assert.strictEqual((await send(id)).body.data.status, 'cancelled');
});

test('cancel after posting says so instead of pretending', async () => {
  const id = newId();
  await send(id);
  publishResult = OK;
  await runJob(id);
  const r = await cancel(id);
  assert.deepStrictEqual([r.status, r.body.data.status], [409, 'published']);
});

// ---------------------------------------------------------------- publishing
test('it goes out once, however often the job runs, and the links come back', async () => {
  const id = newId();
  await send(id);
  publishResult = OK;
  publishCalls = 0;
  await Promise.all([runJob(id), runJob(id)]);
  await runJob(id);
  assert.strictEqual(publishCalls, 1);
  const data = await view(id);
  assert.strictEqual(data.status, 'published');
  assert.strictEqual(data.platforms.facebook.link, 'https://www.facebook.com/1_99');
  assert.strictEqual(data.platforms.instagram.link, 'https://www.instagram.com/khana/');
});

test('partly posted: each platform shows its own result', async () => {
  const id = newId();
  await send(id);
  publishResult = { facebook: { postId: '5' }, instagram: null, errors: [{ platform: 'instagram', message: 'aspect ratio' }] };
  emails.length = 0;
  await runJob(id);
  const data = await view(id);
  assert.deepStrictEqual([data.status, data.outcomeUnknown], ['partial', false]);
  assert.deepStrictEqual([data.platforms.facebook.ok, data.platforms.instagram.ok], [true, false]);
  assert.strictEqual(data.platforms.instagram.error, 'aspect ratio');
  assert.strictEqual(emails.length, 1);
});

test('a lost connection is "may have gone out", and is not tried again', async () => {
  const id = newId();
  await send(id);
  publishResult = new Error('facebook: timeout of 30000ms exceeded | instagram: token expired');
  publishCalls = 0;
  await assert.rejects(runJob(id));
  assert.ok((await runJob(id)).skipped);
  assert.strictEqual(publishCalls, 1);
  const data = await view(id);
  assert.deepStrictEqual([data.status, data.outcomeUnknown], ['failed', true]);
});

test('a server that stopped half way through does not post again', async () => {
  const id = newId();
  await send(id);
  Object.assign(rowOf(id), { status: 'publishing', updatedAt: new Date(Date.now() - 31 * MIN) });
  publishCalls = 0;
  emails.length = 0;
  await runJob(id);
  assert.strictEqual(publishCalls, 0);
  assert.deepStrictEqual([rowOf(id).status, rowOf(id).outcomeUnknown, emails.length], ['failed', true, 1]);
});

test('a post whose time passed while the server was down stays unposted', async () => {
  const id = newId();
  await send(id);
  rowOf(id).scheduledFor = new Date(Date.now() - 120 * MIN);
  publishCalls = 0;
  await runJob(id);
  assert.deepStrictEqual([publishCalls, rowOf(id).status], [0, 'failed']);
});

test('dashboard posts publish as before', async () => {
  const p = await posts.create({ client_id: 'KHANA', status: 'failed', destinations: ['facebook'], imageUrls: ['https://x.test/a.jpg'], caption: 'x' });
  publishResult = OK;
  await processScheduledSocialPost({ clientId: 'KHANA', postId: p._id });
  assert.strictEqual(posts.rows.find((r) => r._id === p._id).status, 'published');
});

// ---------------------------------------------------------------- limits
test('there is a daily limit, and a switched-off key stops at once', async () => {
  for (let i = 0; i < MAX_PER_DAY; i += 1) assert.strictEqual((await send(newId())).status, 201);
  assert.strictEqual((await send(newId())).status, 429);
  const row = (await call('GET', '/api/v1/posting-keys', { token: owner() })).body.data.find((k) => k.last4 === KEY.slice(-4));
  assert.strictEqual((await call('DELETE', `/api/v1/posting-keys/${row.id}`, { token: owner() })).status, 200);
  assert.strictEqual((await call('GET', '/api/v1/approved-posts/account', { token: KEY })).status, 401);
});

test('Deskmate and the server work out the same approval hash', () => {
  // The same example is in Deskmate's tests/test_plugins_marketing_publish.py.
  assert.strictEqual(
    approvalHash({
      destinations: ['instagram', 'facebook'],
      scheduledFor: '2026-12-16T07:30:00Z',
      imageHashes: [sha256('a'), sha256('b')],
      caption: 'Môre.\n\nReël 2',
    }),
    'f9ace5f05922136b75486a1592085a1cf197ba022fb5905a033d7407ab7606f0'
  );
});

(async () => {
  jpeg = await picture(1080, 1350);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const loud = console.error;
  console.error = (m, ...rest) => (String(m).startsWith('[approved') ? undefined : loud(m, ...rest));
  let passed = 0;
  for (const t of tests) {
    for (const r of posts.rows) r.createdAt = new Date(0); // the daily limit has its own test
    try {
      await t.fn();
      passed += 1;
      console.log(`  ok  ${t.name}`);
    } catch (err) {
      loud(`  FAIL ${t.name}\n       ${err && err.stack}`);
      process.exitCode = 1;
    }
  }
  server.close();
  console.log(`\n${passed}/${tests.length} passed`);
})();
