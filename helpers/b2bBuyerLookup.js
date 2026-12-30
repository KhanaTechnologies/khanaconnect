const { findByEmail } = require('./emailLookup');

/** The buyer with this email, with the password hash for signing in. */
function findB2BBuyerByEmail(B2BBuyer, clientID, email) {
  return findByEmail(B2BBuyer, clientID, email, { select: '+passwordHash' });
}

module.exports = { findB2BBuyerByEmail };
