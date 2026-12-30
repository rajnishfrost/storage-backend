const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const ffmpegPath = require('ffmpeg-static');

// Playback copy: 360p H.264 + AAC.
//
// Two reasons, not one. Bandwidth - the originals here are 4K at tens of
// Mbps and a home uplink cannot serve that. And reach - 81% of this library
// is HEVC, which Firefox and Chrome-on-Linux refuse outright, while H.264
// plays everywhere.
const HEIGHT = 360;
const CRF = 30;
const AUDIO_BITRATE = '64k';

// Generous: a 4K HEVC source encodes at roughly a tenth of real time on this
// hardware, so a long clip legitimately takes many minutes. Counted only while
// the conversion is actually running, not while it is paused.
const TIMEOUT_MS = 60 * 60 * 1000;

// Two threads, not all four cores: even when it runs, the laptop stays usable.
const THREADS = 2;

// The conversion running now, so it can be paused (SIGSTOP) the moment
// someone uses the app and resumed (SIGCONT) when they leave.
let current = null; // { child, paused }

function pauseConversion() {
  if (!current || current.paused) return false;
  try {
    process.kill(current.child.pid, 'SIGSTOP');
    current.paused = true;
    return true;
  } catch {
    return false;
  }
}

function resumeConversion() {
  if (!current || !current.paused) return false;
  try {
    process.kill(current.child.pid, 'SIGCONT');
    current.paused = false;
    return true;
  } catch {
    return false;
  }
}

const getCacheRoot = () => process.env.THUMBNAIL_PATH || './.thumbnails';

const getVideo360Path = (fileId) => {
  const id = String(fileId);
  return path.join(getCacheRoot(), '_video360', id.slice(0, 2), `${id}.mp4`);
};

const hasVideo360 = (fileId) => fs.pathExists(getVideo360Path(fileId));

/**
 * Build the 360p copy. Returns its path, or null if it could not be made.
 *
 * Far too slow to do while someone waits - this is called by the background
 * batch, and playback simply falls back to the original until the file shows up.
 */
async function generateVideo360(file) {
  const outPath = getVideo360Path(file._id);

  if (await fs.pathExists(outPath)) return outPath;
  if (!(await fs.pathExists(file.path))) return null;

  await fs.ensureDir(path.dirname(outPath));

  // Encode to a temp name so an interrupted run cannot leave a truncated file
  // that later looks like a finished one.
  const tempPath = `${outPath}.${process.pid}.tmp`;

  const args = [
    '-y',
    '-loglevel', 'error',
    '-i', file.path,
    // -2 keeps width even, which H.264 requires
    '-vf', `scale=-2:${HEIGHT}`,
    '-c:v', 'libx264',
    // 8-bit 4:2:0, forced. These sources are 10-bit HDR HEVC, and x264 will
    // happily carry that through as High 10 - which browsers do not decode,
    // defeating the whole point of making a playable copy.
    '-pix_fmt', 'yuv420p',
    // Baseline-ish profile so older mobile decoders take it too
    '-profile:v', 'high',
    '-level', '4.0',
    '-preset', 'veryfast',
    '-threads', String(THREADS),
    '-crf', String(CRF),
    '-c:a', 'aac',
    '-b:a', AUDIO_BITRATE,
    // Header first, so a player can start without fetching the whole file
    '-movflags', '+faststart',
    // State the container: the temp name ends in .tmp, and ffmpeg otherwise
    // guesses the format from the extension and refuses to open the output.
    '-f', 'mp4',
    tempPath
  ];

  try {
    await new Promise((resolve, reject) => {
      // Lowest CPU priority: converting runs for days in the background and
      // must never slow the site or the laptop down. `nice` execs ffmpeg, so
      // the child's pid is ffmpeg's own and SIGSTOP/SIGCONT reach it.
      const child = execFile('nice', ['-n', '19', ffmpegPath, ...args], { maxBuffer: 4 * 1024 * 1024 }, (error, _out, stderr) => {
        clearInterval(clock);
        if (current?.child === child) current = null;
        if (error) return reject(new Error(stderr?.toString().trim().split('\n').pop() || error.message));
        resolve();
      });
      current = { child, paused: false };
      let ranMs = 0;
      const clock = setInterval(() => {
        if (current?.child === child && !current.paused) ranMs += 10000;
        if (ranMs > TIMEOUT_MS) {
          if (current?.paused) resumeConversion();
          child.kill('SIGKILL');
        }
      }, 10000);
      clock.unref();
    });

    const { size } = await fs.stat(tempPath);
    if (size === 0) throw new Error('ffmpeg produced an empty file');

    await fs.move(tempPath, outPath, { overwrite: true });

    return outPath;
  } catch (error) {
    await fs.remove(tempPath).catch(() => {});
    console.error(`360p transcode failed for ${file._id}:`, error.message);
    return null;
  }
}

const removeVideo360 = (fileId) => fs.remove(getVideo360Path(fileId)).catch(() => {});

module.exports = { getVideo360Path, hasVideo360, generateVideo360, removeVideo360, pauseConversion, resumeConversion, HEIGHT };
