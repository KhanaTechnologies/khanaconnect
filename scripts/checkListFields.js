/**
 * Read-only: counts records whose lists of objects hold plain text or numbers instead.
 * Mongoose 8 ignored such entries. Mongoose 9 refuses to save the record until they are fixed,
 * so run this before moving to version 9. It prints only counts and ids, and changes nothing.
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
  let problems = 0;
  for (const name of mongoose.modelNames().sort()) {
    const model = mongoose.model(name);
    for (const field of objectLists(model.schema)) {
      lists += 1;
      const query = { [field]: { $elemMatch: { $exists: true, $not: { $type: ['object', 'null', 'array'] } } } };
      const count = await model.collection.countDocuments(query);
      if (!count) continue;
      problems += count;
      const some = await model.collection.find(query, { projection: { _id: 1 } }).limit(5).toArray();
      console.log(`${name}.${field}: ${count} record(s), for example ${some.map((d) => d._id).join(', ')}`);
    }
  }
  console.log(`Checked ${lists} lists. ${problems ? `${problems} record(s) need fixing first.` : 'All fine.'}`);
}

main()
  .catch((err) => {
    console.error('The check did not finish:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
