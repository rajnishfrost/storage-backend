/**
 * Pre-generate thumbnails so the first browse is instant.
 *
 * Thumbnails are built lazily on first request, which is fine for a handful of
 * files but leaves a large imported library filling in tile by tile. Run this
 * once after a big scan.
 *
 * Usage:
 *   node scripts/warmThumbnails.js                  # every image and video
 *   node scripts/warmThumbnails.js --email a@b.com  # one user only
 *   node scripts/warmThumbnails.js --type video     # image | video
 *   node scripts/warmThumbnails.js --variant preview   # viewer-sized copies
 */
const mongoose = require('mongoose');
require('dotenv').config();

const File = require('../models/File');
const UserDetails = require('../models/UserDetails');
const { getOrCreateDerivative } = require('../utils/thumbnails');

const argOf = (name) => {
  const index = process.argv.indexOf(name);
  return index !== -1 ? process.argv[index + 1] : null;
};

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);

  // Only images have a viewer-sized copy; video playback streams the file.
  const variant = argOf('--variant') === 'preview' ? 'preview' : 'thumb';
  const query = { fileType: variant === 'preview' ? 'image' : { $in: ['image', 'video'] } };

  const type = argOf('--type');
  if (type) query.fileType = type;

  const email = argOf('--email');
  if (email) {
    const user = await UserDetails.findOne({ email });
    if (!user) {
      console.error(`No user with email ${email}`);
      await mongoose.disconnect();
      process.exit(1);
    }
    query.owner = user.externalUserId;
  }

  const total = await File.countDocuments(query);
  console.log(`${total} file(s) to warm (${variant})\n`);

  let done = 0;
  let built = 0;
  let failed = 0;
  const startedAt = Date.now();

  // The util caps real concurrency itself; this only controls how many are
  // handed to it at a time so we never hold every document in memory.
  const BATCH = 8;
  const cursor = File.find(query).cursor();
  let batch = [];

  const flush = async () => {
    const results = await Promise.all(batch.map((file) => getOrCreateDerivative(file, variant)));

    results.forEach((result) => (result ? built++ : failed++));
    done += batch.length;
    batch = [];

    const elapsed = (Date.now() - startedAt) / 1000;
    const rate = done / Math.max(elapsed, 0.001);
    const eta = Math.round((total - done) / Math.max(rate, 0.001));

    process.stdout.write(
      `\r  ${done}/${total}  built ${built}  skipped/failed ${failed}  ~${eta}s left   `
    );
  };

  for await (const file of cursor) {
    batch.push(file);
    if (batch.length >= BATCH) await flush();
  }
  if (batch.length > 0) await flush();

  console.log(`\n\nDone in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  console.log(`  ${built} thumbnail(s) ready, ${failed} without a preview`);

  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error('\nWarm failed:', error);
  await mongoose.disconnect();
  process.exit(1);
});
