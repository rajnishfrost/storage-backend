// Media keys: stable credentials for <img>/<video> addresses.
//
// Image and video tags cannot send an Authorization header, so their URLs used
// to carry the login token. That had two costs:
//   - every new login changed every URL, so the browser re-downloaded every
//     thumbnail it had already cached;
//   - every thumbnail request was checked by calling the Lackoff API, an extra
//     network round trip per tile.
//
// A media key names the user (id + email) and an expiry, signed with a server
// secret. It is checked locally, is the same for a whole week whatever login
// it came from (so URLs - and the browser cache - stay put), and is accepted
// only on the read-only media routes. File and share access checks still run
// on every request, so removing a share or a file cuts access immediately.
const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');

const WEEK = 7 * 24 * 60 * 60 * 1000;

// Secret: MEDIA_KEY_SECRET if set, otherwise a random one kept next to the
// thumbnail cache (outside git) so keys survive restarts.
let secret = null;
function getSecret() {
  if (secret) return secret;
  if (process.env.MEDIA_KEY_SECRET) {
    secret = process.env.MEDIA_KEY_SECRET;
    return secret;
  }
  const file = path.join(process.env.THUMBNAIL_PATH || './.thumbnails', '.media-key-secret');
  try {
    secret = fs.readFileSync(file, 'utf8').trim();
  } catch {
    /* first run */
  }
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    fs.ensureDirSync(path.dirname(file));
    fs.writeFileSync(file, secret, { mode: 0o600 });
  }
  return secret;
}

const b64 = (s) => Buffer.from(s).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url').toString();
const sign = (payload) => crypto.createHmac('sha256', getSecret()).update(payload).digest('base64url').slice(0, 32);

/**
 * Key for a user. Everyone gets the same key for the same calendar week, and
 * it stays valid one more week after that - so a key fetched on a Sunday
 * night still works Monday morning, and URLs change at most once a week.
 */
function issueMediaKey(user) {
  const weekEnd = (Math.floor(Date.now() / WEEK) + 1) * WEEK;
  const expiresAt = weekEnd + WEEK;
  const payload = b64(`${user._id}|${String(user.email || '').toLowerCase()}|${expiresAt}`);
  return { key: `${payload}.${sign(payload)}`, expiresAt };
}

/** { _id, email } for a valid, unexpired key; otherwise null. */
function verifyMediaKey(key) {
  if (typeof key !== 'string' || key.length > 512) return null;
  const [payload, sig] = key.split('.');
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const [id, email, exp] = unb64(payload).split('|');
  if (!id || !exp || Date.now() > Number(exp)) return null;
  return { _id: id, email, viaMediaKey: true };
}

// Read-only media routes that may use a key instead of a login token.
const MEDIA_ROUTE = /^\/api\/(files\/(thumbnail|preview|view|download)\/[^/?]+|shares\/[^/?]+\/system\/(thumb|preview|file)|shares\/(view|download)\/[^/?]+)(\?|$)/;
const isMediaRoute = (req) => req.method === 'GET' && MEDIA_ROUTE.test(req.originalUrl);

/**
 * Cache-Control for a thumbnail/preview. With a media key the URL is stable and
 * specific to one user, so shared caches (nginx on the public server) may keep
 * it too; with a login token it stays private to the browser.
 */
const mediaCacheControl = (req, maxAgeSeconds) =>
  req.user?.viaMediaKey
    ? `public, max-age=${maxAgeSeconds}, s-maxage=${Math.min(maxAgeSeconds, 24 * 3600)}, immutable`
    : `private, max-age=${maxAgeSeconds}, immutable`;

module.exports = { issueMediaKey, verifyMediaKey, isMediaRoute, mediaCacheControl };
