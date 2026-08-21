/**
 * Build the 360p playback copies, one clip at a time.
 *
 * Playback falls back to the original until a clip's copy exists, so this can
 * be stopped and restarted freely - it skips whatever is already done.
 *
 * This is slow by nature: a 4K HEVC source encodes at roughly a tenth of real
 * time on this hardware. Expect the full library to take well over a day of
 * background CPU. Run it overnight, Ctrl-C when you need the machine back.
 *
 * Usage:
 *   node scripts/transcodeVideos.js                  # everything outstanding
 *   node scripts/transcodeVideos.js --limit 20       # just the next 20
 *   node scripts/transcodeVideos.js --email a@b.com  # one user
 *   node scripts/transcodeVideos.js --smallest       # quickest wins first
 */
const mongoose = require('mongoose');
require('dotenv').config();

const File = require('../models/File');
const UserDetails = require('../models/UserDetails');
const { hasVideo360, generateVideo360, getVideo360Path } = require('../utils/videoVariants');

const argOf = (name) => {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : null;
};
const hasFlag = (name) => process.argv.includes(name);

const mb = (bytes) => (bytes / 1048576).toFixed(0);
const hms = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

let stopping = false;
process.on('SIGINT', () => {
  console.log('\n\nStopping after the current clip. Re-run to carry on.');
  stopping = true;
});

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);

  const query = { fileType: 'video' };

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

  // Smallest first turns the list green sooner; largest are the slow tail.
  const videos = await File.find(query)
    .select('path size originalName')
    .sort({ size: hasFlag('--smallest') ? 1 : -1 })
    .lean();

  const outstanding = [];
  for (const video of videos) {
    if (!(await hasVideo360(video._id))) outstanding.push(video);
  }

  const limit = parseInt(argOf('--limit') || '0', 10);
  const queue = limit > 0 ? outstanding.slice(0, limit) : outstanding;

  console.log(`${videos.length} video(s), ${videos.length - outstanding.length} already done`);
  console.log(`${queue.length} to build now\n`);

  let done = 0;
  let failed = 0;
  let bytesIn = 0;
  let bytesOut = 0;
  const startedAt = Date.now();

  for (const video of queue) {
    if (stopping) break;

    const clipStart = Date.now();
    const result = await generateVideo360(video);
    const took = (Date.now() - clipStart) / 1000;

    if (result) {
      const { size } = await require('fs-extra').stat(getVideo360Path(video._id));
      bytesIn += video.size || 0;
      bytesOut += size;
      done++;
      console.log(
        `  ${done + failed}/${queue.length}  ${video.originalName.slice(0, 32).padEnd(32)} ` +
        `${mb(video.size).padStart(5)}MB -> ${mb(size).padStart(4)}MB  ${took.toFixed(0)}s`
      );
    } else {
      failed++;
      console.log(`  ${done + failed}/${queue.length}  ${video.originalName.slice(0, 32).padEnd(32)} FAILED`);
    }

    const elapsed = (Date.now() - startedAt) / 1000;
    const remaining = queue.length - done - failed;
    if (remaining > 0 && done + failed > 0) {
      console.log(`      ~${hms((elapsed / (done + failed)) * remaining)} left`);
    }
  }

  console.log(`\nBuilt ${done}, failed ${failed}, in ${hms((Date.now() - startedAt) / 1000)}`);
  if (bytesIn > 0) {
    console.log(`  ${mb(bytesIn)}MB of source -> ${mb(bytesOut)}MB of 360p`);
  }
  if (stopping || (limit > 0 && outstanding.length > queue.length)) {
    console.log(`  ${outstanding.length - done - failed} still outstanding - re-run to continue`);
  }

  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error('Transcode run failed:', error);
  await mongoose.disconnect();
  process.exit(1);
});
