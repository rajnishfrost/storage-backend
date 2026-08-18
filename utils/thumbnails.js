const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');

// Small enough that a grid of them costs less than one original photo,
// large enough to stay sharp on a retina tile.
const THUMB_SIZE = 400;
const THUMB_QUALITY = 60;

// Give up on a stubborn video rather than hold the request open forever
const FFMPEG_TIMEOUT_MS = 15000;

const getCacheRoot = () => process.env.THUMBNAIL_PATH || './.thumbnails';

/**
 * Cache location for a file's thumbnail. Sharded by the first two characters
 * of the id so no single directory ends up with a hundred thousand entries.
 */
const getThumbnailPath = (fileId) => {
  const id = String(fileId);
  return path.join(getCacheRoot(), id.slice(0, 2), `${id}.jpg`);
};

/**
 * First frame of a video, as a JPEG buffer.
 *
 * Seeks to 1s first because plenty of videos open on a black or blank frame;
 * falls back to the very first frame for clips shorter than that.
 */
function extractVideoFrame(sourcePath) {
  const run = (seekSeconds) =>
    new Promise((resolve, reject) => {
      const args = [
        '-ss', String(seekSeconds),
        '-i', sourcePath,
        '-frames:v', '1',
        '-an',
        '-f', 'image2',
        '-vcodec', 'mjpeg',
        'pipe:1'
      ];

      execFile(
        ffmpegPath,
        args,
        { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' },
        (error, stdout) => {
          if (error) return reject(error);
          if (!stdout || stdout.length === 0) return reject(new Error('ffmpeg produced no frame'));
          resolve(stdout);
        }
      );
    });

  return run(1).catch(() => run(0));
}

/**
 * Build (and cache) a small JPEG preview for a file.
 *
 * Returns the thumbnail path, or null when the type has no visual preview or
 * the source could not be decoded - the caller falls back to an icon.
 */
async function generateThumbnail(file) {
  const thumbPath = getThumbnailPath(file._id);

  if (await fs.pathExists(thumbPath)) return thumbPath;
  if (!(await fs.pathExists(file.path))) return null;

  let input;

  if (file.fileType === 'image') {
    input = file.path;
  } else if (file.fileType === 'video') {
    try {
      input = await extractVideoFrame(file.path);
    } catch (error) {
      console.error(`Video thumbnail failed for ${file._id}:`, error.message);
      return null;
    }
  } else {
    return null;
  }

  try {
    await fs.ensureDir(path.dirname(thumbPath));

    // Write to a temp name first so a killed process can never leave a
    // half-written file behind that later reads treat as a valid cache hit.
    const tempPath = `${thumbPath}.${process.pid}.tmp`;

    await sharp(input, { failOn: 'none' })
      .rotate() // honour EXIF orientation, else phone photos come out sideways
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: THUMB_QUALITY, progressive: true })
      .toFile(tempPath);

    await fs.move(tempPath, thumbPath, { overwrite: true });

    return thumbPath;
  } catch (error) {
    console.error(`Thumbnail failed for ${file._id}:`, error.message);
    return null;
  }
}

/**
 * In-flight de-duplication: a grid of 50 tiles renders at once, and without
 * this the same video would be decoded by several requests in parallel.
 */
const inFlight = new Map();

function getOrCreateThumbnail(file) {
  const key = String(file._id);

  if (inFlight.has(key)) return inFlight.get(key);

  const work = generateThumbnail(file).finally(() => inFlight.delete(key));
  inFlight.set(key, work);

  return work;
}

/**
 * Drop a cached thumbnail, e.g. when its file is deleted.
 */
const removeThumbnail = (fileId) => fs.remove(getThumbnailPath(fileId)).catch(() => {});

module.exports = {
  getThumbnailPath,
  getOrCreateThumbnail,
  removeThumbnail,
  THUMB_SIZE,
  THUMB_QUALITY
};
