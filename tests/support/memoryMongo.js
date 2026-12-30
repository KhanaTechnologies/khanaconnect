/**
 * A small stand-in for MongoDB, in memory, so the tests can run the real models, hooks and routes
 * without a database. It sits under mongoose, in place of the driver's collection.
 *
 * It knows the filters and updates this API uses, not all of MongoDB: something it doesn't know
 * throws, and aggregate() always answers with no rows.
 *
 * `reads` counts what was asked: { calls, docs }.
 */
const mongoose = require('mongoose');
const Collection = require('mongoose/lib/drivers/node-mongodb-native/collection');

const store = new Map(); // collection name -> documents
const reads = { calls: 0, docs: 0 };

const plain = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !v._bsontype && !(v instanceof RegExp);
const clone = (v) => {
  if (Array.isArray(v)) return Array.from(v, clone);
  if (v instanceof Date) return new Date(v);
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [k, clone(x)]));
  if (!plain(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, clone(x)]));
};
const key = (v) => {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.getTime();
  if (v._bsontype === 'ObjectId') return `id:${v}`;
  return plain(v) || Array.isArray(v) ? JSON.stringify(v) : v;
};
const same = (a, b) => key(a) === key(b);

/** Every value a dotted path reaches; arrays are entered, as MongoDB does. */
function valuesAt(doc, path) {
  let now = [doc];
  for (const part of path.split('.')) {
    now = now.flatMap((v) => {
      if (Array.isArray(v)) return /^\d+$/.test(part) ? [v[part]] : v.map((x) => x?.[part]);
      return [v?.[part]];
    });
  }
  return now.flatMap((v) => (Array.isArray(v) ? [v, ...v] : [v]));
}

const compare = {
  $gt: (a, b) => a > b,
  $gte: (a, b) => a >= b,
  $lt: (a, b) => a < b,
  $lte: (a, b) => a <= b,
};
function test(values, op, want) {
  if (op in compare) return values.some((v) => v !== null && v !== undefined && compare[op](key(v), key(want)));
  switch (op) {
    case '$eq': return values.some((v) => same(v, want));
    case '$ne': return !values.some((v) => same(v, want));
    case '$in': return want.some((w) => (w instanceof RegExp ? values.some((v) => w.test(v)) : values.some((v) => same(v, w))));
    case '$nin': return !want.some((w) => values.some((v) => same(v, w)));
    case '$exists': return values.some((v) => v !== undefined) === !!want;
    case '$elemMatch': return values.some((v) => plain(v) && matches(v, want));
    case '$regex': return values.some((v) => typeof v === 'string' && new RegExp(want).test(v));
    case '$options': return true;
    case '$size': return values.some((v) => Array.isArray(v) && v.length === want);
    default: throw new Error(`memoryMongo: unknown operator ${op}`);
  }
}
function matches(doc, filter) {
  return Object.entries(filter || {}).every(([path, want]) => {
    if (path === '$or') return want.some((f) => matches(doc, f));
    if (path === '$and') return want.every((f) => matches(doc, f));
    if (path === '$nor') return !want.some((f) => matches(doc, f));
    const values = valuesAt(doc, path);
    if (want instanceof RegExp) return values.some((v) => typeof v === 'string' && want.test(v));
    if (plain(want) && Object.keys(want).some((k) => k.startsWith('$'))) {
      return Object.entries(want).every(([op, w]) => test(values, op, w));
    }
    return test(values, '$eq', want);
  });
}

function put(doc, path, value) {
  const parts = path.split('.');
  const last = parts.pop();
  let at = doc;
  for (const part of parts) at = at[part] = at[part] && typeof at[part] === 'object' ? at[part] : {};
  if (value === undefined) delete at[last];
  else at[last] = value;
}
function apply(doc, update, filter, isNew) {
  const arrayIndex = (path) => {
    if (!path.includes('.$.')) return path;
    const field = path.split('.$.')[0];
    const want = filter[field]?.$elemMatch
      || Object.fromEntries(Object.entries(filter).filter(([k]) => k.startsWith(`${field}.`)).map(([k, v]) => [k.slice(field.length + 1), v]));
    return path.replace('$', doc[field].findIndex((item) => matches(item, want)));
  };
  for (const [op, fields] of Object.entries(update)) {
    for (const [rawPath, value] of Object.entries(fields)) {
      const path = arrayIndex(rawPath);
      const old = valuesAt(doc, path)[0];
      if (op === '$set' || (op === '$setOnInsert' && isNew)) put(doc, path, clone(value));
      else if (op === '$unset') put(doc, path, undefined);
      else if (op === '$inc') put(doc, path, (old || 0) + value);
      else if (op === '$push' || op === '$addToSet') {
        const items = plain(value) && value.$each ? value.$each : [value];
        put(doc, path, [...(old || []), ...items.map(clone)]);
      } else if (op === '$pull') put(doc, path, (old || []).filter((v) => !(plain(value) ? matches(v, value) : same(v, value))));
      else if (op !== '$setOnInsert') throw new Error(`memoryMongo: unknown update ${op}`);
    }
  }
}

function project(doc, projection) {
  const entries = Object.entries(projection || {});
  const wanted = entries.filter(([, on]) => on && typeof on !== 'object');
  if (!wanted.length || (wanted.length === 1 && wanted[0][0] === '_id')) {
    const copy = clone(doc);
    for (const [path, on] of entries) if (!on) put(copy, path, undefined);
    return copy;
  }
  const out = projection._id === 0 ? {} : { _id: doc._id };
  for (const [path] of wanted) {
    const root = path.split('.')[0];
    if (doc[root] !== undefined) out[root] = clone(doc[root]); // the whole field: near enough for a test
  }
  return out;
}

const docsOf = (c) => {
  if (!store.has(c.name)) store.set(c.name, []);
  return store.get(c.name);
};
function search(c, filter, { sort, skip = 0, limit = 0 } = {}) {
  let found = docsOf(c).filter((d) => matches(d, filter));
  const order = sort instanceof Map ? [...sort] : Array.isArray(sort) ? sort : Object.entries(sort || {});
  for (const [path, dir] of order.reverse()) {
    found = found
      .map((d, i) => [d, i, key(valuesAt(d, path)[0])])
      .sort((a, b) => (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0) * (Number(dir) || (dir === 'desc' ? -1 : 1)) || a[1] - b[1])
      .map(([d]) => d);
  }
  return found.slice(skip, limit ? skip + limit : undefined);
}
function read(c, filter, options = {}) {
  const found = search(c, filter, options);
  reads.calls += 1;
  reads.docs += found.length;
  return found.map((d) => project(d, options.projection));
}
function write(c, filter, update, { upsert } = {}, many = false) {
  const found = search(c, filter, many ? {} : { limit: 1 });
  const isNew = !found.length && upsert;
  if (isNew) {
    const doc = { _id: new mongoose.Types.ObjectId() };
    for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && !plain(v)) put(doc, k, clone(v));
    docsOf(c).push(doc);
    found.push(doc);
  }
  for (const doc of found) apply(doc, update, filter, isNew);
  return {
    acknowledged: true,
    matchedCount: isNew ? 0 : found.length,
    modifiedCount: isNew ? 0 : found.length,
    upsertedCount: isNew ? 1 : 0,
    doc: found[0],
  };
}

const methods = {
  find(filter, options) {
    let rows;
    const all = () => (rows = rows || read(this, filter, options));
    return {
      toArray: async () => all(),
      next: async () => all().shift() || null,
      close: async () => {},
      async *[Symbol.asyncIterator]() { yield* all(); },
    };
  },
  async findOne(filter, options) { return read(this, filter, { ...options, limit: 1 })[0] || null; },
  async insertOne(doc) { docsOf(this).push(clone(doc)); return { acknowledged: true, insertedId: doc._id }; },
  async insertMany(docs) {
    docs.forEach((d) => docsOf(this).push(clone(d)));
    return { acknowledged: true, insertedCount: docs.length, insertedIds: docs.map((d) => d._id) };
  },
  async updateOne(filter, update, options) { return write(this, filter, update, options); },
  async updateMany(filter, update, options) { return write(this, filter, update, options, true); },
  async findOneAndUpdate(filter, update, options = {}) {
    const before = search(this, filter, { ...options, limit: 1 }).map(clone)[0] || null;
    if (!before && !options.upsert) return null;
    const { doc } = write(this, filter, update, options);
    return options.returnDocument === 'after' || options.returnOriginal === false ? project(doc, options.projection) : before;
  },
  async bulkWrite(ops) {
    for (const op of ops) {
      if (op.updateOne) write(this, op.updateOne.filter, op.updateOne.update, op.updateOne);
      else if (op.insertOne) docsOf(this).push(clone(op.insertOne.document));
      else throw new Error('memoryMongo: unknown bulk write');
    }
    return { ok: 1 };
  },
  async deleteOne(filter) {
    const [doc] = search(this, filter, { limit: 1 });
    if (doc) docsOf(this).splice(docsOf(this).indexOf(doc), 1);
    return { deletedCount: doc ? 1 : 0 };
  },
  async deleteMany(filter) {
    const gone = search(this, filter);
    store.set(this.name, docsOf(this).filter((d) => !gone.includes(d)));
    return { deletedCount: gone.length };
  },
  async findOneAndDelete(filter) {
    const [doc] = search(this, filter, { limit: 1 });
    if (doc) docsOf(this).splice(docsOf(this).indexOf(doc), 1);
    return doc || null;
  },
  async countDocuments(filter) { reads.calls += 1; return search(this, filter).length; },
  async distinct(path, filter) {
    reads.calls += 1;
    const found = search(this, filter).flatMap((d) => valuesAt(d, path)).filter((v) => v !== undefined && !Array.isArray(v));
    return [...new Map(found.map((v) => [key(v), v])).values()];
  },
  aggregate() {
    reads.calls += 1;
    return { toArray: async () => [], next: async () => null, close: async () => {}, async *[Symbol.asyncIterator]() {} };
  },
  async createIndex() { return 'ok'; },
};
methods.estimatedDocumentCount = async function estimated() { return docsOf(this).length; };

/** Call before the models are used. mongoose.connect() then does nothing. */
function install() {
  for (const [name, fn] of Object.entries(methods)) Collection.prototype[name] = fn;
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  mongoose.connect = () => new Promise(() => {}); // never "connected", so no timers or jobs start
}

module.exports = {
  install,
  reads,
  docs: (Model) => docsOf(Model.collection),
  seed: (Model, rows) => docsOf(Model.collection).push(...rows.map(clone)),
  clear: () => store.clear(),
};
