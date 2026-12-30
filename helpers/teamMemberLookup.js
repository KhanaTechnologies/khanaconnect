const TeamMember = require('../models/teamMember');
const { findByEmail } = require('./emailLookup');

function normalizeTeamEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function findTeamMemberByEmail(clientID, email, { selectPasswordHash = false } = {}) {
  return findByEmail(TeamMember, clientID, email, { select: selectPasswordHash ? '+passwordHash' : undefined });
}

async function teamMemberEmailExists(clientID, email, excludeMemberId = null) {
  return !!(await findByEmail(TeamMember, clientID, email, { exceptId: excludeMemberId }));
}

module.exports = {
  normalizeTeamEmail,
  findTeamMemberByEmail,
  teamMemberEmailExists,
};
