/**
 * Read-only: finds records whose lists of objects hold something else, such as plain text, and tries
 * whether this version could save them. Mongoose 8 ignored such entries. Mongoose 9 refuses to save
 * the record, so run this before moving to version 9. It prints only counts and ids, and changes nothing.
 *
 * Usage, from the folder with your .env:  node scripts/checkListFields.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

/** Every list of objects in a model, also those inside other objects, as [path, path of its parent list]. */
function objectLists(schema, prefix = '') {
  const found = [];
  schema.eachPath((name, type) => {
    if (type.$isMongooseDocumentArray) found.push(prefix + name);
    if (type.schema) found.push(...objectLists(type.schema, `${prefix}${name}.`));
  });
  return found;
}

async function main() {
  const dir = path.join(__dirname, '..', 'models');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) require(path.join(dir, file));

  await mongoose.connect(process.env.CONNECTION_STRING, {
    dbName: process.env.MONGODB_DB_NAME || 'KhanaConnect_ProdDB',
    serverSelectionTimeoutMS: 15000,
    autoIndex: false,
    autoCreate: false,
  });

  let lists = 0;
  let handled = 0;
  let problems = 0;
  for (const name of mongoose.modelNames().sort()) {
    const model = mongoose.model(name);
    for (const field of objectLists(model.schema)) {
      lists += 1;
      const odd = [{ $exists: true, $not: { $type: ['object', 'null', 'array'] } }, { $type: 'array' }];
      const query = { $or: odd.map((entry) => ({ [field]: { $elemMatch: entry } })) };
      const blocked = [];
      for await (const raw of model.collection.find(query, { projection: { [field]: 1 } })) {
        // Load it the way the server does. This only checks: nothing is saved.
        const errors = Object.keys(model.hydrate(raw).validateSync()?.errors || {});
        const here = errors.map((path) => path.replace(/\.\d+/g, ''));
        if (here.some((path) => path.startsWith(field) || field.startsWith(path))) blocked.push(raw._id);
        else handled += 1;
      }
      if (!blocked.length) continue;
      problems += blocked.length;
      console.log(`${name}.${field}: ${blocked.length} record(s), for example ${blocked.slice(0, 5).join(', ')}`);
    }
  }
  if (handled) console.log(`${handled} record(s) hold something else, but can be saved.`);
  console.log(`Checked ${lists} lists. ${problems ? `${problems} record(s) need fixing first.` : 'All fine.'}`);
}

main()
  .catch((err) => {
    console.error('The check did not finish:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
