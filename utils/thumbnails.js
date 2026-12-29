const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const { isHeic, decodeHeic } = require('./heic');

// Two derived sizes, both far cheaper than handing over the original.
//
//   thumb   - grid tile. A wall of these must cost less than one photo.
//   preview - full-screen viewer. Big enough to look right on a laptop,
//             small enough that opening a photo is instant. Downloads are
//             never served from here; those always get the untouched file.
const THUMB_SIZE = 400;
const THUMB_QUALITY = 60;
const PREVIEW_SIZE = 1920;
const PREVIEW_QUALITY = 78;

// Give up on a stubborn video rather than hold the request open forever
const FFMPEG_TIMEOUT_MS = 15000;

const getCacheRoot = () => process.env.THUMBNAIL_PATH || './.thumbnails';

/**
 * Cache location for a file's thumbnail. Sharded by the first two characters
 * of the id so no single directory ends up with a hundred thousand entries.
 */
const getThumbnailPath = (fileId) => {
  const id = String(fileId);
  return path.join(getCacheRoot(), id.slice(0, 2), `${id}.webp`);
};

// Kept under a name that cannot collide with a two-hex-character shard.
const getPreviewPath = (fileId) => {
  const id = String(fileId);
  return path.join(getCacheRoot(), '_preview', id.slice(0, 2), `${id}.webp`);
};

/**
 * Decode one frame with ffmpeg and hand it back as a JPEG buffer.
 */
function runFfmpeg(extraArgs) {
  return new Promise((resolve, reject) => {
    // `nice`: a video frame grab decodes 4K HEVC; at lower priority it never
    // makes the rest of the server (or the laptop) stutter.
    execFile(
      'nice',
      ['-n', '10', ffmpegPath, ...extraArgs, '-frames:v', '1', '-an', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' },
      (error, stdout) => {
        if (error) return reject(error);
        if (!stdout || stdout.length === 0) return reject(new Error('ffmpeg produced no frame'));
        resolve(stdout);
      }
    );
  });
}

/**
 * First frame of a video.
 *
 * Seeks to 1s first because plenty of videos open on a black or blank frame;
 * falls back to the very first frame for clips shorter than that.
 */
const extractVideoFrame = (sourcePath) =>
  runFfmpeg(['-ss', '1', '-i', sourcePath]).catch(() => runFfmpeg(['-ss', '0', '-i', sourcePath]));

/**
 * Decode a still image with ffmpeg.
 *
 * Needed because sharp cannot decode every format it claims to accept - the
 * bundled libvips fails on iPhone .HEIC with "bad seek", and those are a third
 * of a typical phone library.
 */
const decodeImage = (sourcePath) => runFfmpeg(['-i', sourcePath]);

/**
 * Resize whatever sharp is given down to a cached thumbnail.
 */
async function writeDerivative(input, outPath, size, quality, raw) {
  await fs.ensureDir(path.dirname(outPath));

  // Write to a temp name first so a killed process can never leave a
  // half-written file behind that later reads treat as a valid cache hit.
  const tempPath = `${outPath}.${process.pid}.tmp`;

  // `raw` = { width, height, channels } for already-decoded pixels (HEIC).
  await sharp(input, raw ? { raw } : { failOn: 'none' })
    .rotate() // honour EXIF orientation, else phone photos come out sideways
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    // WebP: ~30% smaller than JPEG at the same look, and every current
    // browser shows it. Less to send over the home uplink per tile.
    .webp({ quality, effort: 4 })
    .toFile(tempPath);

  await fs.move(tempPath, outPath, { overwrite: true });
}

/**
 * Build (and cache) a derived JPEG for a file.
 *
 * `variant` is 'thumb' (grid tile) or 'preview' (full-screen viewer).
 * Returns the cached path, or null when the type has no visual preview or the
 * source could not be decoded - the caller falls back to an icon.
 */
async function generateDerivative(file, variant) {
  const isPreview = variant === 'preview';
  const outPath = isPreview ? getPreviewPath(file._id) : getThumbnailPath(file._id);
  const size = isPreview ? PREVIEW_SIZE : THUMB_SIZE;
  const quality = isPreview ? PREVIEW_QUALITY : THUMB_QUALITY;

  if (await fs.pathExists(outPath)) return outPath;
  if (!(await fs.pathExists(file.path))) return null;

  if (file.fileType === 'video') {
    // Only the grid still needs a video frame. Playback streams the file
    // itself, so there is no full-screen still to build.
    if (isPreview) return null;

    try {
      const frame = await extractVideoFrame(file.path);
      await writeDerivative(frame, outPath, size, quality);
      return outPath;
    } catch (error) {
      console.error(`Video thumbnail failed for ${file._id}:`, error.message);
      return null;
    }
  }

  if (file.fileType !== 'image') return null;

  // iPhone HEIC: neither sharp nor this ffmpeg can read the full image (see
  // utils/heic.js), so these go through libheif. ffmpeg below stays as a
  // last resort, which at least gives a tile rather than an icon.
  if (isHeic(file.path) || isHeic(file.originalName || '')) {
    try {
      const { width, height, pixels } = await decodeHeic(file.path);
      const raw = { width, height, channels: 4 };
      await writeDerivative(pixels, outPath, size, quality, raw);
      // Decoding is the slow part (~2s), so build the other size from the
      // same pixels now - opening the photo after seeing its tile is instant.
      const otherPath = isPreview ? getThumbnailPath(file._id) : getPreviewPath(file._id);
      if (!(await fs.pathExists(otherPath))) {
        await writeDerivative(
          pixels, otherPath, isPreview ? THUMB_SIZE : PREVIEW_SIZE, isPreview ? THUMB_QUALITY : PREVIEW_QUALITY, raw
        ).catch(() => {});
      }
      return outPath;
    } catch (heicError) {
      console.error(`HEIC ${variant} failed for ${file._id}: ${heicError.message} - trying ffmpeg`);
    }
  }

  try {
    await writeDerivative(file.path, outPath, size, quality);
    return outPath;
  } catch (sharpError) {
    // sharp could not decode it (HEIC, and other formats its libvips build
    // only half-supports). ffmpeg handles those, so try again through it.
    try {
      const decoded = await decodeImage(file.path);
      await writeDerivative(decoded, outPath, size, quality);
      return outPath;
    } catch (ffmpegError) {
      console.error(
        `Image ${variant} failed for ${file._id}: sharp="${sharpError.message}" ffmpeg="${ffmpegError.message}"`
      );
      return null;
    }
  }
}

// Cap on simultaneous generations. Scrolling a folder of a thousand clips
// fires a request per tile, and one ffmpeg per tile would bury the machine.
// Everything past the cap waits its turn rather than piling up.
const MAX_CONCURRENT = Math.max(2, Math.min(4, require('os').cpus().length - 2));

let active = 0;
const queue = [];

const runNext = () => {
  if (active >= MAX_CONCURRENT || queue.length === 0) return;
  active++;
  const { task, resolve } = queue.shift();
  resolve(task().finally(() => {
    active--;
    runNext();
  }));
};

const withLimit = (task) =>
  new Promise((resolve) => {
    queue.push({ task, resolve });
    runNext();
  });

/**
 * In-flight de-duplication: a grid of 50 tiles renders at once, and without
 * this the same video would be decoded by several requests in parallel.
 */
const inFlight = new Map();

function getOrCreateDerivative(file, variant = 'thumb') {
  const key = `${variant}:${file._id}`;

  if (inFlight.has(key)) return inFlight.get(key);

  const work = withLimit(() => generateDerivative(file, variant)).finally(() => inFlight.delete(key));
  inFlight.set(key, work);

  return work;
}

const getOrCreateThumbnail = (file) => getOrCreateDerivative(file, 'thumb');

/** True when no thumbnail/preview is being made for anyone - background work waits for this. */
const isIdle = () => active === 0 && queue.length === 0;

/**
 * Drop a cached thumbnail, e.g. when its file is deleted.
 */
const removeThumbnail = (fileId) =>
  Promise.all([
    fs.remove(getThumbnailPath(fileId)).catch(() => {}),
    fs.remove(getPreviewPath(fileId)).catch(() => {}),
    // Older JPEG copies from before the switch to WebP
    fs.remove(getThumbnailPath(fileId).replace(/\.webp$/, '.jpg')).catch(() => {}),
    fs.remove(getPreviewPath(fileId).replace(/\.webp$/, '.jpg')).catch(() => {})
  ]);

module.exports = {
  getThumbnailPath,
  getPreviewPath,
  MAX_CONCURRENT,
  getOrCreateThumbnail,
  getOrCreateDerivative,
  removeThumbnail,
  isIdle,
  THUMB_SIZE,
  THUMB_QUALITY,
  PREVIEW_SIZE,
  PREVIEW_QUALITY
};
