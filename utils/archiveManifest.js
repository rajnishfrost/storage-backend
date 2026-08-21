const crypto = require('crypto');

/**
 * Short-lived record of "what the user asked to download".
 *
 * A zip download has to be a plain navigation so the browser streams it
 * straight to disk - fetching it with XHR would buffer the whole archive in
 * memory, which is exactly the problem this replaces. A navigation only
 * carries a URL, and a selection can run to thousands of ids, so the
 * selection is posted first (authenticated, ownership checked) and the
 * browser then navigates to the short id this hands back.
 */
const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 200;

const manifests = new Map();

const sweep = () => {
  const now = Date.now();
  for (const [id, entry] of manifests) {
    if (entry.expiresAt <= now) manifests.delete(id);
  }
};

function createManifest(payload) {
  sweep();

  // Backstop against a client that posts and never downloads.
  if (manifests.size >= MAX_ENTRIES) {
    const oldest = [...manifests.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
    if (oldest) manifests.delete(oldest[0]);
  }

  const id = crypto.randomBytes(16).toString('hex');
  manifests.set(id, { ...payload, expiresAt: Date.now() + TTL_MS });

  return id;
}

/**
 * One-shot read: an archive id is spent once it has been used, so a URL that
 * leaks from history cannot be replayed.
 */
function consumeManifest(id, ownerId) {
  sweep();

  const entry = manifests.get(id);
  if (!entry) return null;
  if (String(entry.ownerId) !== String(ownerId)) return null;

  manifests.delete(id);

  return entry;
}

module.exports = { createManifest, consumeManifest, TTL_MS };
