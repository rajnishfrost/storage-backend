// Is anyone using Storage right now?
//
// The laptop serving this site is old: a background video conversion or a
// thumbnail backlog takes every core and the disk, and pages then hang. So
// background media work only runs once nobody has made a request for a while,
// and stops again the moment someone comes back.
const QUIET_MS = Number(process.env.MEDIA_QUIET_MS) || 2 * 60 * 1000;

let lastRequestAt = 0;

/** Express middleware: every API request counts as someone using the app. */
const trackActivity = (req, _res, next) => {
  lastRequestAt = Date.now();
  next();
};

/** True when nobody has used the app for QUIET_MS. */
const isQuiet = () => Date.now() - lastRequestAt >= QUIET_MS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolves once the app has been quiet for QUIET_MS. */
async function waitForQuiet(pollMs = 5000) {
  while (!isQuiet()) await sleep(pollMs);
}

module.exports = { trackActivity, isQuiet, waitForQuiet, QUIET_MS };
