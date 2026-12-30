/** An error that wrapRoute answers with this status and message. `extra` goes onto the error (e.g. { code }). */
function httpError(message, status = 400, extra = {}) {
  return Object.assign(new Error(String(message || 'Request failed')), { status }, extra);
}

module.exports = { httpError };
