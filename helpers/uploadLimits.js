/**
 * Limits on the names of form fields, for every upload route (multer 2.3+).
 *
 * multer turns names like `a[b][c]` and `a[3]` into nested objects and lists. It only refuses
 * very deep names or very high numbers when these two limits are set, so spread them into the
 * `limits` of every multer() call. They are far above what any form here sends.
 */
const FIELD_NAME_LIMITS = Object.freeze({ fieldNestingDepth: 10, fieldArrayIndexLimit: 1000 });

module.exports = { FIELD_NAME_LIMITS };
