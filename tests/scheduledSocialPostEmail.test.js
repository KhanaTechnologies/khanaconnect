/**
 * Offline tests: a scheduled social post that fails or only partly posts is emailed
 * to the error inbox. No database, no network, no test runner:
 *   node tests/scheduledSocialPostEmail.test.js
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const abs = (p) => path.join(ROOT, p);

// ---------------------------------------------------------------- fakes
let currentPost = null;
let publishResult = null; // object to return, or Error to throw
const emails = [];

function makePost(overrides = {}) {
  return {
    _id: 'post1',
    client_id: 'client1',
    status: 'scheduled',
    destinations: ['facebook', 'instagram'],
    mediaType: 'IMAGE',
    caption: 'Banana bread <b>Saturday</b>',
    imageUrls: ['https://example.test/a.png'],
    scheduledFor: new Date('2026-11-13T00:00:00Z'),
    async save() {},
    ...overrides,
  };
}

const stubs = {
  [abs('models/SaasSocialPost.js')]: { findOne: async () => currentPost },
  [abs('services/saas/MetaAdsService.js')]: {
    publishSocialPost: async () => {
      if (publishResult instanceof Error) throw publishResult;
      return publishResult;
    },
  },
  [abs('helpers/failureEmail.js')]: {
    sendErrorEmail: async (msg) => {
      emails.push(msg);
      return { ok: true };
    },
  },
};

const realLoad = Module._load;
Module._load = function stubbedLoad(request, parent, isMain) {
  try {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (stubs[resolved]) return stubs[resolved];
  } catch {
    /* fall through */
  }
  return realLoad.apply(this, arguments);
};

const { processScheduledSocialPost } = require(abs('jobs/handlers/processScheduledSocialPost.js'));

async function run(name, fn) {
  emails.length = 0;
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n${err.stack}`);
    process.exitCode = 1;
  }
}

(async () => {
  await run('partial post (Instagram ok, Facebook failed) sends one email with the error', async () => {
    currentPost = makePost();
    publishResult = {
      facebook: null,
      instagram: { id: 'ig1' },
      errors: [{ platform: 'facebook', message: '(#200) pages_manage_posts are not available' }],
    };
    await processScheduledSocialPost({ clientId: 'client1', postId: 'post1' });
    assert.strictEqual(currentPost.status, 'partial');
    assert.strictEqual(emails.length, 1);
    assert.match(emails[0].subject, /partly posted/);
    assert.match(emails[0].html, /pages_manage_posts/);
    assert.match(emails[0].html, /Posted to:<\/strong> instagram/);
    assert.match(emails[0].html, /&lt;b&gt;Saturday/, 'caption is HTML-escaped');
    assert.strictEqual(emails[0].dedupeKey, 'scheduled-social-post:post1:partial');
  });

  await run('fully published post sends no email', async () => {
    currentPost = makePost();
    publishResult = { facebook: { id: 'fb1' }, instagram: { id: 'ig1' }, errors: [] };
    await processScheduledSocialPost({ clientId: 'client1', postId: 'post1' });
    assert.strictEqual(currentPost.status, 'published');
    assert.strictEqual(emails.length, 0);
  });

  await run('full failure on the first try (will be retried) sends no email', async () => {
    currentPost = makePost();
    publishResult = new Error('facebook: token expired | instagram: token expired');
    await assert.rejects(
      processScheduledSocialPost({ clientId: 'client1', postId: 'post1' }, { isLastAttempt: false })
    );
    assert.strictEqual(currentPost.status, 'failed');
    assert.strictEqual(emails.length, 0);
  });

  await run('full failure on the last try sends one email and still throws', async () => {
    currentPost = makePost();
    publishResult = new Error('facebook: token expired | instagram: token expired');
    await assert.rejects(
      processScheduledSocialPost({ clientId: 'client1', postId: 'post1' }, { isLastAttempt: true })
    );
    assert.strictEqual(emails.length, 1);
    assert.match(emails[0].subject, /failed/);
    assert.match(emails[0].html, /<li>instagram: token expired<\/li>/);
  });

  await run('a broken mailer does not change the post outcome', async () => {
    const real = stubs[abs('helpers/failureEmail.js')].sendErrorEmail;
    stubs[abs('helpers/failureEmail.js')].sendErrorEmail = async () => {
      throw new Error('smtp down');
    };
    try {
      currentPost = makePost();
      publishResult = { facebook: null, instagram: { id: 'ig1' }, errors: [{ platform: 'facebook', message: 'x' }] };
      const out = await processScheduledSocialPost({ clientId: 'client1', postId: 'post1' });
      assert.strictEqual(currentPost.status, 'partial');
      assert.ok(out.instagram);
    } finally {
      stubs[abs('helpers/failureEmail.js')].sendErrorEmail = real;
    }
  });
})();
