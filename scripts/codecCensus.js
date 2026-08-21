/**
 * Report which video codec every indexed clip actually uses.
 *
 * Browsers differ sharply here: H.264 plays everywhere, while HEVC/H.265 is
 * refused outright by Firefox and by Chrome on Linux. A library full of iPhone
 * .MOV files is mostly HEVC, so this answers "is it slow, or does it simply
 * not play" before anyone spends days transcoding.
 *
 * Usage: node scripts/codecCensus.js [--limit N]
 */
const { execFile } = require('child_process');
const mongoose = require('mongoose');
const ffmpegPath = require('ffmpeg-static');
require('dotenv').config();

const File = require('../models/File');

const PROBE_TIMEOUT_MS = 20000;
const CONCURRENCY = 3;

const argOf = (name) => {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : null;
};

/**
 * ffmpeg reports the stream layout on stderr and exits non-zero when given no
 * output file, so read stderr and ignore the exit code.
 */
function probe(filePath) {
  return new Promise((resolve) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-i', filePath],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (_error, _stdout, stderr) => {
        const videoLine = (stderr || '')
          .split('\n')
          .find((l) => /Stream #\d+:\d+.*Video:/i.test(l));

        if (!videoLine) return resolve(null);

        // Parse the two fields separately: the pixel-format field in between
        // carries its own commas ("yuv420p(tv, bt2020nc/bt2020/...)"), so a
        // single comma-counting pattern misses almost every real file.
        const codec = /Video:\s*([a-z0-9]+)/i.exec(videoLine);
        const resolution = /\b(\d{2,5}x\d{2,5})\b/.exec(videoLine);

        if (!codec) return resolve(null);

        resolve({
          codec: codec[1].toLowerCase(),
          resolution: resolution ? resolution[1] : 'unknown'
        });
      }
    );
  });
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);

  const limit = parseInt(argOf('--limit') || '0', 10);
  const query = File.find({ fileType: 'video' }).select('path size originalName');
  const videos = await (limit > 0 ? query.limit(limit) : query).lean();

  console.log(`Probing ${videos.length} video(s)...\n`);

  const byCodec = new Map();
  let done = 0;
  let unreadable = 0;

  const worker = async (queue) => {
    while (queue.length > 0) {
      const video = queue.pop();
      const info = await probe(video.path);

      if (!info) {
        unreadable++;
      } else {
        const entry = byCodec.get(info.codec) || { count: 0, bytes: 0, resolutions: new Map() };
        entry.count++;
        entry.bytes += video.size || 0;
        entry.resolutions.set(info.resolution, (entry.resolutions.get(info.resolution) || 0) + 1);
        byCodec.set(info.codec, entry);
      }

      done++;
      if (done % 25 === 0) process.stdout.write(`\r  ${done}/${videos.length}   `);
    }
  };

  const queue = [...videos];
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(queue)));

  console.log(`\r  ${done}/${videos.length}   \n`);

  // Chrome/Edge play HEVC only with OS support, never on Linux; Firefox never does.
  const PLAYS_EVERYWHERE = new Set(['h264', 'vp8', 'vp9', 'av1']);

  const rows = [...byCodec.entries()].sort((a, b) => b[1].count - a[1].count);

  console.log('codec      files      size     browser support');
  console.log('-------------------------------------------------------------');

  for (const [codec, entry] of rows) {
    const support = PLAYS_EVERYWHERE.has(codec)
      ? 'plays everywhere'
      : 'NOT in Firefox, NOT in Chrome on Linux';

    console.log(
      `${codec.padEnd(10)} ${String(entry.count).padStart(5)}  ${(entry.bytes / 1073741824).toFixed(1).padStart(6)} GB   ${support}`
    );

    const top = [...entry.resolutions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    console.log(`           ${top.map(([r, n]) => `${r} x${n}`).join(', ')}`);
  }

  if (unreadable > 0) console.log(`\n${unreadable} file(s) could not be probed`);

  const risky = rows
    .filter(([codec]) => !PLAYS_EVERYWHERE.has(codec))
    .reduce((sum, [, entry]) => sum + entry.count, 0);

  console.log(
    `\n${risky} of ${videos.length} clip(s) (${Math.round((risky / videos.length) * 100)}%) will not play in a browser without HEVC support.`
  );

  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error('Census failed:', error);
  await mongoose.disconnect();
  process.exit(1);
});
