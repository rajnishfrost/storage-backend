const fs = require('fs-extra');

/**
 * MIME type to advertise when streaming for playback.
 *
 * A .MOV is an ISO base media file, the same container family as .mp4, but
 * browsers routinely refuse a <video> served as "video/quicktime" even when
 * the track inside is plain H.264 they can decode. Labelling it video/mp4
 * lets those play. It changes nothing for a clip whose codec is unsupported
 * (HEVC), and downloads are unaffected - those keep the real type so the file
 * saves correctly.
 */
const playbackMimeType = (mimeType) =>
  mimeType === 'video/quicktime' ? 'video/mp4' : mimeType;

/**
 * Stream a file to the response, honouring HTTP byte ranges.
 *
 * Every viewer endpoint needs this and each had grown its own copy, all of
 * them missing `Accept-Ranges`. Without that header a browser does not know it
 * may seek, so players fetch from byte zero and keep going - which on a
 * library of 2GB clips reads as "opening a video downloads the whole thing".
 */
async function streamFileWithRange(req, res, filePath, mimeType) {
  if (!(await fs.pathExists(filePath))) {
    res.status(404).json({ error: 'File not found on disk' });
    return;
  }

  // Trust the file on disk rather than a size recorded at upload time.
  const { size } = await fs.stat(filePath);

  res.setHeader('Content-Type', playbackMimeType(mimeType) || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');

  const range = req.headers.range;

  if (!range) {
    res.setHeader('Content-Length', size);
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());

  const unsatisfiable = () => {
    res.setHeader('Content-Range', `bytes */${size}`);
    res.status(416).end();
  };

  if (!match || (match[1] === '' && match[2] === '')) return unsatisfiable();

  let start;
  let end;

  if (match[1] === '') {
    // Suffix form: "bytes=-500" means the last 500 bytes
    start = Math.max(0, size - Math.min(parseInt(match[2], 10), size));
    end = size - 1;
  } else {
    start = parseInt(match[1], 10);
    end = match[2] === '' ? size - 1 : Math.min(parseInt(match[2], 10), size - 1);
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
    return unsatisfiable();
  }

  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  res.setHeader('Content-Length', end - start + 1);

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

module.exports = { streamFileWithRange, playbackMimeType };
