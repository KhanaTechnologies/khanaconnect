/**
 * Older campaigns can have plain links in media.gallery. They must load as normal entries and stay
 * savable, or a pledge on such a campaign fails.
 * Run: node tests/campaignGallery.test.js
 */
const assert = require('assert');
const mongoose = require('mongoose');
const Campaign = require('../models/Campaign');

const load = (media) => Campaign.hydrate({ _id: new mongoose.Types.ObjectId(), name: 'Test', media });
const urls = (doc) => doc.toObject().media.gallery.map((entry) => entry.url);
const galleryErrors = (doc) =>
  Object.keys(doc.validateSync()?.errors || {}).filter((path) => path.startsWith('media.gallery'));

const a = 'https://pictures.test/a.jpg';
const b = 'https://pictures.test/b.jpg';

for (const [name, gallery, expected] of [
  ['plain links', [a, b], [a, b]],
  ['a plain link next to a normal entry', [{ url: a, caption: 'Front' }, b], [a, b]],
  ['a list inside the list', [[a, b]], [a, b]],
  ['entries that are not pictures', [5, null, { url: a }], [a]],
  ['an empty gallery', [], []],
]) {
  const doc = load({ gallery });
  assert.deepStrictEqual(urls(doc), expected, name);
  assert.deepStrictEqual(galleryErrors(doc), [], `${name}: can be saved`);
  assert.deepStrictEqual(doc.modifiedPaths(), [], `${name}: loading changes nothing`);
  console.log(`ok - ${name}`);
}

const normal = { _id: new mongoose.Types.ObjectId(), url: a, publicId: 'p1', caption: 'Front' };
const [kept] = load({ gallery: [normal] }).media.gallery;
assert.deepStrictEqual(
  [String(kept._id), kept.url, kept.publicId, kept.caption],
  [String(normal._id), a, 'p1', 'Front']
);
console.log('ok - a normal entry stays the same');

for (const media of [undefined, {}, { coverImage: a }]) assert.deepStrictEqual(galleryErrors(load(media)), []);
console.log('ok - a campaign without a gallery');

const pledged = load({ gallery: [a] });
pledged.set('name', 'Changed');
assert.deepStrictEqual(pledged.modifiedPaths(), ['name']);
console.log('ok - saving something else leaves the stored gallery alone');

console.log('All campaign gallery checks passed.');
process.exit(0);
