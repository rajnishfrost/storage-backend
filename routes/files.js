const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs-extra');
const multer = require('multer');
const File = require('../models/File');
const Folder = require('../models/Folder');
const UserDetails = require('../models/UserDetails');
const validateExternalToken = require('../middleware/validateExternalToken');
const { extractMetadata } = require('../utils/metadataExtractor');
const { getUserRootPath, getUploadStagingPath } = require('../utils/storagePaths');
const { getOrCreateDerivative, removeThumbnail } = require('../utils/thumbnails');
const { streamFileWithRange } = require('../utils/streamFile');
const { getVideo360Path, removeVideo360 } = require('../utils/videoVariants');
const { playbackCopyReady } = require('../utils/mediaJobs');
const { mediaCacheControl } = require('../utils/mediaKey');
const archiver = require('archiver');
const { createManifest, consumeManifest } = require('../utils/archiveManifest');
const { hasFileShareAccess } = require('../utils/shareAccess');
const mime = require('mime-types');

/**
 * Some clients send "application/octet-stream" for everything. Trust the
 * extension in that case, otherwise photos and videos get filed as "other"
 * and never get a thumbnail.
 */
const resolveMimeType = (file) => {
  const claimed = file.mimetype;
  if (claimed && claimed !== 'application/octet-stream') return claimed;
  return mime.lookup(file.originalname) || claimed || 'application/octet-stream';
};
const Share = require('../models/Share');

// Configure multer for file uploads.
//
// Files land in a staging directory first and are moved into their final
// folder by the route handler. Multipart fields are only guaranteed to be
// parsed once the whole body has been read, so the destination cannot depend
// on `folderId` / `relativePaths` - reading them here is a race. Staging inside
// the user's own root keeps the later move a rename, not a cross-device copy.
const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    try {
      const userDetails = await UserDetails.findOne({ externalUserId: req.user._id });

      if (!userDetails) {
        return cb(new Error('User details not found'));
      }

      const stagingPath = getUploadStagingPath(userDetails, req.user._id);
      await fs.ensureDir(stagingPath);

      req.userDetails = userDetails;
      req.stagingPath = stagingPath;

      cb(null, stagingPath);
    } catch (error) {
      cb(error);
    }
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + '-' + path.basename(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 500 * 1024 * 1024, // 500MB max file size (reasonable for mobile)
    files: 10 // Max 10 files at once
  }
});

// Get all files for current user with pagination
router.get('/', validateExternalToken, async (req, res) => {
  try {
    const { folder, page = 1, limit = 100, fileType, sortBy, sortOrder } = req.query;

    const query = { owner: req.user._id, trashedAt: null };

    // Always scope to the folder being viewed. A type filter narrows what is
    // shown at this level; it is not a library-wide search. Skipping the
    // folder constraint here meant picking "video" at the root listed every
    // video in every folder, even though the root itself holds none.
    query.folder = folder || null;

    // Filter by file type if specified
    if (fileType && fileType !== 'all') {
      query.fileType = fileType;
    }

    // Sort on the server, in the same order the pages are cut from.
    //
    // The client used to re-sort each page after it arrived, so page 2's files
    // were interleaved into page 1 and everything already on screen jumped
    // around. Ordering here makes each page purely additive.
    const SORT_FIELDS = { name: 'originalName', date: 'createdAt', size: 'size' };
    const sortField = SORT_FIELDS[sortBy] || 'createdAt';
    const direction = sortOrder === 'asc' ? 1 : -1;

    // _id breaks ties. No sort field here is unique - a scan inserts in bulk,
    // so hundreds of files share a createdAt, and names or sizes repeat freely
    // - and Mongo gives no stable order for equal keys. Paging over an
    // unstable order returned some files twice and others never.
    const sort = { [sortField]: direction, _id: direction };

    // Calculate pagination
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    // Get total count for pagination info
    const totalFiles = await File.countDocuments(query);

    // Get paginated files
    const files = await File.find(query)
      .sort(sort)
      // strength 2 so "IMG_1.jpg" and "img_2.jpg" sort together rather than
      // all upper-case names landing before all lower-case ones
      .collation({ locale: 'en', strength: 2, numericOrdering: true })
      .skip(skip)
      .limit(limitNum);

    res.json({
      files,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalFiles / limitNum),
        totalFiles,
        hasMore: skip + files.length < totalFiles
      }
    });
  } catch (error) {
    console.error('Get files error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Error handler middleware for multer
// Must answer with JSON for EVERY error: anything falling through to Express'
// default handler is returned as an HTML page, which the frontend shows as a
// bare "Upload failed" with no reason.
const handleMulterError = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File size too large. Maximum size is 500MB per file.' });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: 'Too many files. Maximum is 10 files at once.' });
    }
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }

  console.error('Upload error:', err);

  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return res.status(500).json({ error: 'Storage path is not writable. Please contact administrator.' });
  }
  if (err.code === 'ENOSPC') {
    return res.status(507).json({ error: 'No space left on the storage device.' });
  }

  return res.status(500).json({ error: err.message || 'Server error during upload' });
};

/**
 * Resolve (creating as needed) the chain of folders a relative path implies.
 *
 * "Trip/Day 1/img.jpg" uploaded into folder X yields X > Trip > Day 1, reusing
 * any of those that already exist so re-uploading a folder does not duplicate it.
 */
async function ensureFolderChain(ownerId, rootPath, parentFolderId, segments) {
  let parentId = parentFolderId || null;
  let currentPath = rootPath;

  if (parentId) {
    const parentFolder = await Folder.findOne({ _id: parentId, owner: ownerId });
    if (!parentFolder) {
      throw Object.assign(new Error('Target folder not found'), { statusCode: 404 });
    }
    currentPath = parentFolder.path;
  }

  for (const name of segments) {
    let folder = await Folder.findOne({ name, parent: parentId, owner: ownerId, trashedAt: null });

    if (!folder) {
      currentPath = path.join(currentPath, name);
      folder = await Folder.create({ name, owner: ownerId, parent: parentId, path: currentPath });
    } else {
      currentPath = folder.path;
    }

    parentId = folder._id;
  }

  await fs.ensureDir(currentPath);

  return { folderId: parentId, dirPath: currentPath };
}

/**
 * Parse the client-supplied relative paths for a folder upload.
 *
 * Sent as a JSON array positionally aligned with `files`; entries look like
 * "Trip/Day 1/img.jpg". Anything that tries to escape the user's root
 * ("../", absolute paths) is stripped.
 */
function parseRelativePaths(rawValue, fileCount) {
  const paths = new Array(fileCount).fill(null);

  if (!rawValue) return paths;

  let parsed;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    return paths;
  }

  if (!Array.isArray(parsed)) return paths;

  parsed.slice(0, fileCount).forEach((value, index) => {
    if (typeof value !== 'string' || value.trim() === '') return;

    const segments = value
      .split(/[\\/]+/)
      .map((segment) => segment.trim())
      .filter((segment) => segment !== '' && segment !== '.' && segment !== '..');

    // Last segment is the filename itself; the rest are the folders to create.
    if (segments.length > 1) {
      paths[index] = segments.slice(0, -1);
    }
  });

  return paths;
}

// Upload files (multiple). Supports folder uploads: send `relativePaths` as a
// JSON array of "Folder/Sub/name.ext" strings, aligned with `files`.
router.post('/upload', validateExternalToken, upload.array('files', 10), handleMulterError, async (req, res) => {
  const stagedPaths = (req.files || []).map((file) => file.path);

  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded' });
    }

    const { folderId } = req.body;

    // Get user details for storage quota check
    const userDetails = req.userDetails || await UserDetails.findOne({ externalUserId: req.user._id });

    if (!userDetails) {
      for (const stagedPath of stagedPaths) {
        await fs.remove(stagedPath).catch(() => {});
      }
      return res.status(404).json({ error: 'User details not found' });
    }

    // Calculate total size
    const totalSize = req.files.reduce((sum, file) => sum + file.size, 0);

    // Check storage quota
    if (!userDetails.hasSpace(totalSize)) {
      for (const stagedPath of stagedPaths) {
        await fs.remove(stagedPath).catch(() => {});
      }
      return res.status(400).json({ error: 'Not enough storage space' });
    }

    const rootPath = getUserRootPath(userDetails, req.user._id);
    const relativeFolders = parseRelativePaths(req.body.relativePaths, req.files.length);

    const uploadedFiles = [];
    const skippedFiles = [];
    let storedSize = 0;

    for (const [index, file] of req.files.entries()) {
      // Where this file belongs: the folder the user is browsing, plus any
      // sub-folders carried by its relative path when a folder was uploaded.
      const { folderId: targetFolderId, dirPath } = await ensureFolderChain(
        req.user._id,
        rootPath,
        folderId || null,
        relativeFolders[index] || []
      );

      // Check if file with same name already exists in the same folder
      const existingFile = await File.findOne({
        originalName: file.originalname,
        folder: targetFolderId,
        owner: req.user._id
      });

      if (existingFile) {
        // Drop the staged copy since it's a duplicate
        await fs.remove(file.path).catch(() => {});
        skippedFiles.push(file.originalname);
        continue;
      }

      // Move out of staging into its real home
      const finalPath = path.join(dirPath, file.filename);
      await fs.move(file.path, finalPath, { overwrite: false });

      const mimeType = resolveMimeType(file);
      const fileType = File.getFileType(mimeType);
      const metadata = await extractMetadata(finalPath, mimeType);

      const newFile = new File({
        name: file.filename,
        originalName: file.originalname,
        mimeType,
        size: file.size,
        path: finalPath,
        owner: req.user._id,
        folder: targetFolderId,
        fileType,
        metadata
      });

      await newFile.save();
      uploadedFiles.push(newFile);
      storedSize += file.size;
    }

    // Update user's used storage - only for what was actually kept
    if (storedSize > 0) {
      await UserDetails.findOneAndUpdate(
        { externalUserId: req.user._id },
        { $inc: { usedStorage: storedSize } }
      );
    }

    res.status(201).json({
      message: 'Files uploaded successfully',
      files: uploadedFiles,
      skipped: skippedFiles
    });
  } catch (error) {
    console.error('Upload error:', error);

    // Clean up anything still sitting in staging
    for (const stagedPath of stagedPaths) {
      await fs.remove(stagedPath).catch(() => {});
    }

    res.status(error.statusCode || 500).json({ error: error.message || 'Server error during upload' });
  }
});

// ---------------------------------------------------------------------------
// Chunked uploads
//
// One big multipart POST fails on phones: a flaky mobile connection drops a
// long request and the whole file starts over, and a proxy in front of the API
// can refuse a large body outright (413) before it ever reaches this server.
// So the client sends the file in slices:
//
//   PUT  /upload/chunk?uploadId&offset&size   raw bytes, appended in order
//   POST /upload/complete                     move into place + create record
//   GET  /upload/status/:uploadId             poll a slow completion
//   DELETE /upload/:uploadId                  stop: drop what was received
//
// Slices are collected on the local disk (not the storage path, which may be a
// slow network mount) and moved to the user's folder once, at the end.
// ---------------------------------------------------------------------------
const CHUNK_DIR = path.join(__dirname, '..', '.upload-chunks');
const MAX_CHUNKED_FILE = 20 * 1024 ** 3; // 20 GB
const PART_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const completions = new Map(); // `${userId}:${uploadId}` -> { state, file, skipped, error }

const validUploadId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id);
const partPath = (userId, uploadId) => path.join(CHUNK_DIR, `${userId}-${uploadId}.part`);
const partSize = async (p) => {
  try {
    return (await fs.stat(p)).size;
  } catch {
    return 0;
  }
};

// Throw away slices of uploads that were abandoned (tab closed, phone died).
setInterval(async () => {
  try {
    for (const name of await fs.readdir(CHUNK_DIR)) {
      const p = path.join(CHUNK_DIR, name);
      const { mtimeMs } = await fs.stat(p);
      if (Date.now() - mtimeMs > PART_MAX_AGE_MS) await fs.remove(p);
    }
  } catch {
    /* folder not created yet */
  }
}, 60 * 60 * 1000).unref();

router.put(
  '/upload/chunk',
  validateExternalToken,
  express.raw({ type: () => true, limit: '64mb' }),
  async (req, res) => {
    try {
      const { uploadId } = req.query;
      const offset = Number(req.query.offset);
      const size = Number(req.query.size);
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

      if (!validUploadId(uploadId) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0) {
        return res.status(400).json({ error: 'Bad upload request' });
      }
      if (size > MAX_CHUNKED_FILE) {
        return res.status(400).json({ error: 'File is too large. Maximum size is 20 GB per file.' });
      }
      if (offset + body.length > size) {
        return res.status(400).json({ error: 'Chunk goes past the end of the file' });
      }

      const userId = String(req.user._id);
      if (offset === 0) {
        const userDetails = await UserDetails.findOne({ externalUserId: userId });
        if (!userDetails) return res.status(404).json({ error: 'User details not found' });
        if (!userDetails.hasSpace(size)) return res.status(400).json({ error: 'Not enough storage space' });
      }

      await fs.ensureDir(CHUNK_DIR);
      const p = partPath(userId, uploadId);
      const have = await partSize(p);

      // A retry of a slice that already arrived (its answer was lost): fine.
      if (have >= offset + body.length && have > offset) return res.json({ received: have });
      // A gap: tell the client where to carry on from.
      if (have !== offset) return res.status(409).json({ error: 'Out of order', received: have });

      await fs.appendFile(p, body);
      res.json({ received: offset + body.length });
    } catch (error) {
      console.error('Chunk upload error:', error);
      res.status(500).json({ error: 'Server error during upload' });
    }
  }
);

async function finishChunkedUpload(user, { uploadId, name, size, type, relativePath, folderId }) {
  const userId = String(user._id);
  const p = partPath(userId, uploadId);

  const have = await partSize(p);
  if (size === 0 && have === 0) await fs.ensureFile(p);
  if (have !== size) {
    throw Object.assign(new Error(`Upload incomplete: received ${have} of ${size} bytes`), { statusCode: 409, received: have });
  }

  const userDetails = await UserDetails.findOne({ externalUserId: userId });
  if (!userDetails) throw Object.assign(new Error('User details not found'), { statusCode: 404 });
  if (!userDetails.hasSpace(size)) {
    await fs.remove(p).catch(() => {});
    throw Object.assign(new Error('Not enough storage space'), { statusCode: 400 });
  }

  const originalName = path.basename(String(name || '').replace(/[\\/]+/g, '/')).trim() || 'file';
  const rootPath = getUserRootPath(userDetails, userId);
  const segments = parseRelativePaths(JSON.stringify([relativePath || originalName]), 1)[0] || [];
  const { folderId: targetFolderId, dirPath } = await ensureFolderChain(userId, rootPath, folderId || null, segments);

  const existing = await File.findOne({ originalName, folder: targetFolderId, owner: userId });
  if (existing) {
    await fs.remove(p).catch(() => {});
    return { skipped: originalName };
  }

  const filename = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${originalName}`;
  const finalPath = path.join(dirPath, filename);
  await fs.move(p, finalPath, { overwrite: false }); // a copy when the storage path is another disk

  const mimeType = resolveMimeType({ mimetype: type, originalname: originalName });
  const metadata = await extractMetadata(finalPath, mimeType);
  const file = await File.create({
    name: filename,
    originalName,
    mimeType,
    size,
    path: finalPath,
    owner: userId,
    folder: targetFolderId,
    fileType: File.getFileType(mimeType),
    metadata
  });

  await UserDetails.findOneAndUpdate({ externalUserId: userId }, { $inc: { usedStorage: size } });
  return { file };
}

const completionReply = (res, entry) => {
  if (entry.state === 'working') return res.status(202).json({ state: 'working' });
  if (entry.state === 'error') {
    return res.status(entry.statusCode || 500).json({ state: 'error', error: entry.error, received: entry.received });
  }
  return res.status(201).json({ state: 'done', file: entry.file, skipped: entry.skipped ? [entry.skipped] : [] });
};

router.post('/upload/complete', validateExternalToken, async (req, res) => {
  const { uploadId } = req.body || {};
  const size = Number(req.body?.size);
  if (!validUploadId(uploadId) || !Number.isSafeInteger(size) || size < 0) {
    return res.status(400).json({ error: 'Bad upload request' });
  }

  const key = `${req.user._id}:${uploadId}`;
  let entry = completions.get(key);

  if (!entry || entry.state === 'error') {
    entry = { state: 'working' };
    completions.set(key, entry);
    entry.promise = finishChunkedUpload(req.user, { ...req.body, size })
      .then((r) => Object.assign(entry, { state: 'done', ...r }))
      .catch((error) => {
        if (!error.statusCode) console.error('Upload complete error:', error);
        Object.assign(entry, { state: 'error', error: error.message || 'Server error during upload', statusCode: error.statusCode, received: error.received });
      })
      .finally(() => setTimeout(() => completions.delete(key), 30 * 60 * 1000).unref());
  }

  // Moving a big file onto a slow disk can outlast a proxy's timeout: answer
  // "still working" after a while and let the client poll /upload/status.
  await Promise.race([entry.promise, new Promise((r) => setTimeout(r, 20000))]);
  completionReply(res, entry);
});

router.get('/upload/status/:uploadId', validateExternalToken, (req, res) => {
  const entry = completions.get(`${req.user._id}:${req.params.uploadId}`);
  if (!entry) return res.status(404).json({ state: 'unknown', error: 'Upload not found' });
  completionReply(res, entry);
});

router.delete('/upload/:uploadId', validateExternalToken, async (req, res) => {
  const { uploadId } = req.params;
  if (!validUploadId(uploadId)) return res.status(400).json({ error: 'Bad upload request' });
  const entry = completions.get(`${req.user._id}:${uploadId}`);
  if (entry?.state === 'working') return res.status(409).json({ error: 'Upload is already being saved' });
  await fs.remove(partPath(String(req.user._id), uploadId)).catch(() => {});
  res.json({ ok: true });
});

/**
 * The file, if this user owns it or somebody shared it with them. Otherwise null.
 */
async function findAccessibleFile(fileId, user) {
  const owned = await File.findOne({ _id: fileId, owner: user._id });
  if (owned) return owned;

  const file = await File.findById(fileId);
  if (!file) return null;

  // Counts a share on the file itself or on any folder above it - sharing a
  // folder is meant to share what is inside it.
  return (await hasFileShareAccess(file, user)) ? file : null;
}

// One of your own files, by id - for a copied link like /drive/my-drive?file=<id>
// when the file is not on the page already loaded. Owner only: shared files are
// opened through Shared with me, which checks the share.
router.get('/info/:fileId', validateExternalToken, async (req, res) => {
  try {
    if (!require('mongoose').isValidObjectId(req.params.fileId)) {
      return res.status(404).json({ error: 'File not found', code: 'NO_ACCESS' });
    }
    const file = await File.findOne({ _id: req.params.fileId, owner: req.user._id, trashedAt: null })
      .select('originalName name mimeType size fileType folder createdAt updatedAt metadata')
      .lean();
    if (!file) return res.status(404).json({ error: 'File not found', code: 'NO_ACCESS' });
    res.json(file);
  } catch (error) {
    console.error('File info error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Thumbnail - a small, heavily compressed preview.
//
// The grid used to point <img> at the original file, so opening a folder of
// 50 photos pulled down every full-resolution photo. Videos were worse: a
// <video> element fetches a chunk of the file just to show one frame. This
// serves a ~400px JPEG instead, generated once and cached on disk.
router.get('/thumbnail/:fileId', validateExternalToken, async (req, res) => {
  try {
    const file = await findAccessibleFile(req.params.fileId, req.user);

    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    const thumbPath = await getOrCreateDerivative(file, 'thumb');

    // No preview for this type (or the source could not be decoded) - the
    // client falls back to a file-type icon.
    if (!thumbPath) {
      return res.status(404).json({ error: 'No preview available' });
    }

    // Content is immutable for a given file id, so let the browser keep it.
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', mediaCacheControl(req, 31536000));

    res.sendFile(path.resolve(thumbPath));
  } catch (error) {
    console.error('Thumbnail error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Preview - a reduced-quality copy for the full-screen viewer.
//
// Opening a photo used to hand over the original, which for this library means
// 17MB phone shots and 4MB HEICs. A 1920px JPEG looks the same on screen and
// arrives immediately. Downloads never come through here - /download always
// serves the untouched file, whatever its type.
router.get('/preview/:fileId', validateExternalToken, async (req, res) => {
  try {
    const file = await findAccessibleFile(req.params.fileId, req.user);

    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    const previewPath = await getOrCreateDerivative(file, 'preview');

    // Nothing to downscale (video, pdf, ...) - the client falls back to /view.
    if (!previewPath) {
      return res.status(404).json({ error: 'No preview available' });
    }

    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', mediaCacheControl(req, 31536000));

    res.sendFile(path.resolve(previewPath));
  } catch (error) {
    console.error('Preview error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * Every file inside a folder, with the path it should take inside the zip.
 */
async function collectFolderEntries(folderId, ownerId, prefix, entries, seen) {
  if (seen.has(String(folderId))) return; // defensive: a cycle would recurse forever
  seen.add(String(folderId));

  const [files, subfolders] = await Promise.all([
    File.find({ folder: folderId, owner: ownerId, trashedAt: null }).select('path originalName').lean(),
    Folder.find({ parent: folderId, owner: ownerId, trashedAt: null }).select('name').lean()
  ]);

  for (const file of files) {
    entries.push({ path: file.path, name: `${prefix}/${file.originalName}` });
  }

  for (const subfolder of subfolders) {
    await collectFolderEntries(subfolder._id, ownerId, `${prefix}/${subfolder.name}`, entries, seen);
  }
}

/**
 * Make a name unique within the zip - two folders can legitimately hold files
 * of the same name, and a zip with duplicates extracts unpredictably.
 */
function uniqueName(name, taken) {
  if (!taken.has(name)) {
    taken.add(name);
    return name;
  }

  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';

  let n = 2;
  let candidate = `${stem} (${n})${ext}`;
  while (taken.has(candidate)) {
    n++;
    candidate = `${stem} (${n})${ext}`;
  }

  taken.add(candidate);
  return candidate;
}

// Stage a download of several files and/or whole folders.
//
// Returns an id the client then navigates to, rather than streaming here: a
// navigation writes straight to disk, while fetching an archive over XHR would
// hold the entire thing in memory first.
router.post('/archive', validateExternalToken, async (req, res) => {
  try {
    const fileIds = Array.isArray(req.body.fileIds) ? req.body.fileIds : [];
    const folderIds = Array.isArray(req.body.folderIds) ? req.body.folderIds : [];

    if (fileIds.length === 0 && folderIds.length === 0) {
      return res.status(400).json({ error: 'Nothing selected' });
    }

    const entries = [];
    const seenFolders = new Set();

    // Ownership is enforced here, once, by only ever selecting rows owned by
    // this user - the id handed back cannot widen that.
    const files = await File.find({ _id: { $in: fileIds }, owner: req.user._id })
      .select('path originalName')
      .lean();

    for (const file of files) {
      entries.push({ path: file.path, name: file.originalName });
    }

    const folders = await Folder.find({ _id: { $in: folderIds }, owner: req.user._id })
      .select('name')
      .lean();

    for (const folder of folders) {
      await collectFolderEntries(folder._id, req.user._id, folder.name, entries, seenFolders);
    }

    if (entries.length === 0) {
      return res.status(404).json({ error: 'Nothing to download - the selection is empty' });
    }

    // Name the zip after the single thing being downloaded, when there is one.
    let archiveName = 'download';
    if (folders.length === 1 && files.length === 0) archiveName = folders[0].name;
    else if (folders.length === 0 && files.length === 1) archiveName = 'files';

    const archiveId = createManifest({
      ownerId: req.user._id,
      entries,
      archiveName
    });

    res.json({ archiveId, fileCount: entries.length });
  } catch (error) {
    console.error('Archive prepare error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Stream a staged archive. Reached by navigation, so the token rides in the
// query string the same way the viewer endpoints take it.
router.get('/archive/:archiveId', validateExternalToken, async (req, res) => {
  const manifest = consumeManifest(req.params.archiveId, req.user._id);

  if (!manifest) {
    return res.status(404).json({ error: 'This download link has expired. Select the items again.' });
  }

  const safeName = manifest.archiveName.replace(/[^\w.\- ]+/g, '_') || 'download';

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.zip"`);

  // store, not deflate: this library is photos and video, already compressed.
  // Deflating them buys nothing and would peg the CPU for every download.
  const archive = archiver('zip', { store: true });

  archive.on('warning', (error) => {
    // A missing file should not abort the rest of the archive.
    if (error.code === 'ENOENT') return console.warn('Archive skipped missing file:', error.message);
    console.error('Archive warning:', error);
  });

  archive.on('error', (error) => {
    console.error('Archive error:', error);
    res.destroy();
  });

  // Stop encoding if the user cancels the download.
  res.on('close', () => {
    if (!res.writableFinished) archive.abort();
  });

  archive.pipe(res);

  const taken = new Set();
  for (const entry of manifest.entries) {
    if (await fs.pathExists(entry.path)) {
      archive.file(entry.path, { name: uniqueName(entry.name, taken) });
    }
  }

  archive.finalize();
});

// Download file
router.get('/download/:fileId', validateExternalToken, async (req, res) => {
  try {
    const file = await findAccessibleFile(req.params.fileId, req.user);

    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    if (!(await fs.pathExists(file.path))) {
      return res.status(404).json({ error: 'File not found on disk' });
    }

    res.download(file.path, file.originalName);
  } catch (error) {
    console.error('Download error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// View file - streams the file itself.
//
// Videos are served with byte ranges so the player pulls only the part being
// watched instead of the whole clip. Some of these are 2GB.
router.get('/view/:fileId', validateExternalToken, async (req, res) => {
  try {
    const file = await findAccessibleFile(req.params.fileId, req.user);

    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Videos play from the 360p copy when one exists: the originals here are
    // 4K at tens of Mbps, and most are HEVC, which several browsers will not
    // decode at all. Falls back to the original until the copy is built, and
    // downloads are never affected - /download always serves the original.
    if (file.fileType === 'video') {
      const path360 = getVideo360Path(file._id);

      if (await fs.pathExists(path360)) {
        res.setHeader('X-Playback-Copy', 'ready');
        return streamFileWithRange(req, res, path360, 'video/mp4');
      }
      // Not converted yet: make it next, play the original meanwhile.
      playbackCopyReady({ _id: String(file._id), path: file.path, fileType: 'video', originalName: file.originalName });
      res.setHeader('X-Playback-Copy', 'pending');
    }

    await streamFileWithRange(req, res, file.path, file.mimeType);
  } catch (error) {
    console.error('View file error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Bulk move files
router.put('/bulk-move', validateExternalToken, async (req, res) => {
  try {
    const { fileIds, targetFolderId } = req.body;

    if (!fileIds || !Array.isArray(fileIds) || fileIds.length === 0) {
      return res.status(400).json({ error: 'No files specified' });
    }

    // Get user details for storage path
    const userDetails = await UserDetails.findOne({ externalUserId: req.user._id });
    if (!userDetails) {
      return res.status(404).json({ error: 'User details not found' });
    }

    // Get target folder path if provided
    let targetPath = getUserRootPath(userDetails, req.user._id);
    if (targetFolderId) {
      const targetFolder = await Folder.findOne({ _id: targetFolderId, owner: req.user._id });
      if (!targetFolder) {
        return res.status(404).json({ error: 'Target folder not found' });
      }
      targetPath = targetFolder.path;
    }

    await fs.ensureDir(targetPath);

    const movedFiles = [];

    for (const fileId of fileIds) {
      const file = await File.findOne({ _id: fileId, owner: req.user._id });
      if (!file) continue;

      const oldPath = file.path;
      const newPath = path.join(targetPath, file.name);

      // Move physical file
      await fs.move(oldPath, newPath, { overwrite: false });

      // Update database
      file.path = newPath;
      file.folder = targetFolderId || null;
      await file.save();

      movedFiles.push(file);
    }

    res.json({
      message: `${movedFiles.length} file(s) moved successfully`,
      files: movedFiles
    });
  } catch (error) {
    console.error('Bulk move error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Bulk copy files
router.post('/bulk-copy', validateExternalToken, async (req, res) => {
  try {
    const { fileIds, targetFolderId } = req.body;

    if (!fileIds || !Array.isArray(fileIds) || fileIds.length === 0) {
      return res.status(400).json({ error: 'No files specified' });
    }

    // Get user details for storage path + quota
    const userDetails = await UserDetails.findOne({ externalUserId: req.user._id });
    if (!userDetails) {
      return res.status(404).json({ error: 'User details not found' });
    }

    // Get target folder path if provided
    let targetPath = getUserRootPath(userDetails, req.user._id);
    if (targetFolderId) {
      const targetFolder = await Folder.findOne({ _id: targetFolderId, owner: req.user._id });
      if (!targetFolder) {
        return res.status(404).json({ error: 'Target folder not found' });
      }
      targetPath = targetFolder.path;
    }

    await fs.ensureDir(targetPath);

    const copiedFiles = [];
    let totalCopySize = 0;

    for (const fileId of fileIds) {
      const file = await File.findOne({ _id: fileId, owner: req.user._id });
      if (!file) continue;

      totalCopySize += file.size;
    }

    // Check storage quota
    if (!userDetails.hasSpace(totalCopySize)) {
      return res.status(400).json({ error: 'Not enough storage space for copying' });
    }

    for (const fileId of fileIds) {
      const file = await File.findOne({ _id: fileId, owner: req.user._id });
      if (!file) continue;

      const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
      const newFilename = uniqueSuffix + '-' + file.originalName;
      const newPath = path.join(targetPath, newFilename);

      // Copy physical file
      await fs.copy(file.path, newPath);

      // Create new database entry
      const newFile = new File({
        name: newFilename,
        originalName: file.originalName,
        mimeType: file.mimeType,
        size: file.size,
        path: newPath,
        owner: req.user._id,
        folder: targetFolderId || null,
        fileType: file.fileType
      });

      await newFile.save();
      copiedFiles.push(newFile);
    }

    // Update user's used storage
    await UserDetails.findOneAndUpdate(
      { externalUserId: req.user._id },
      { $inc: { usedStorage: totalCopySize } }
    );

    res.json({
      message: `${copiedFiles.length} file(s) copied successfully`,
      files: copiedFiles
    });
  } catch (error) {
    console.error('Bulk copy error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Rename file (display name only - the file on disk keeps its unique name)
router.put('/:fileId/rename', validateExternalToken, async (req, res) => {
  try {
    const newName = (req.body.newName || '').trim();
    if (!newName) {
      return res.status(400).json({ error: 'New file name is required' });
    }
    if (/[\\/]/.test(newName)) {
      return res.status(400).json({ error: 'File name cannot contain / or \\' });
    }

    const file = await File.findOneAndUpdate(
      { _id: req.params.fileId, owner: req.user._id, trashedAt: null },
      { originalName: newName },
      { new: true }
    );
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    res.json(file);
  } catch (error) {
    console.error('Rename file error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Delete file permanently (the Drive UI moves things to Trash via /api/trash instead)
router.delete('/:fileId', validateExternalToken, async (req, res) => {
  try {
    const { fileId } = req.params;

    const file = await File.findOne({ _id: fileId, owner: req.user._id });

    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Delete physical file
    await fs.remove(file.path).catch(() => {});
    await removeThumbnail(file._id);
    await removeVideo360(file._id);

    // Update user's used storage
    await UserDetails.findOneAndUpdate(
      { externalUserId: req.user._id },
      { $inc: { usedStorage: -file.size } }
    );

    // Delete from database
    await File.findByIdAndDelete(fileId);

    res.json({ message: 'File deleted successfully' });
  } catch (error) {
    console.error('Delete file error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
