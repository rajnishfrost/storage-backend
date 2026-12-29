// Cache identity for files that live in shared server folders (not uploads).
//
// Uploaded files are keyed by their database id. Files on disk have no id, so
// the key is a hash of path + size + change time: a replaced or edited file
// gets a new key, and its old thumbnail/preview/playback copy is simply never
// asked for again.
const crypto = require('crypto');
const path = require('path');

const SYS_IMAGE = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic', 'heif'];
const SYS_VIDEO = ['mp4', 'webm', 'ogg', 'mov', 'avi', 'mkv', 'm4v', '3gp'];

const extOf = (name) => path.extname(String(name)).toLowerCase().slice(1);

/** 'image' | 'video' | null - only these get derived copies. */
const mediaKind = (name) => {
  const ext = extOf(name);
  if (SYS_IMAGE.includes(ext)) return 'image';
  if (SYS_VIDEO.includes(ext)) return 'video';
  return null;
};

const systemMediaId = (filePath, stat) =>
  `${crypto.createHash('sha1').update(`${filePath}|${stat.size}|${stat.mtimeMs}`).digest('hex')}sys`;

/** The object the thumbnail / video helpers expect: { _id, path, fileType }. */
const systemMediaRef = (filePath, stat) => ({
  _id: systemMediaId(filePath, stat),
  path: filePath,
  fileType: mediaKind(filePath),
});

module.exports = { mediaKind, systemMediaId, systemMediaRef, SYS_IMAGE, SYS_VIDEO };
