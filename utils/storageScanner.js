const path = require('path');
const fs = require('fs-extra');
const mime = require('mime-types');
const File = require('../models/File');
const Folder = require('../models/Folder');
const UserDetails = require('../models/UserDetails');
const { getUserRootPath, TEMP_DIR_NAME } = require('./storagePaths');

// Safety stop so a mistyped path (e.g. "/") can never walk the whole disk.
const DEFAULT_MAX_ENTRIES = 50000;

// Dot-entries are OS/editor bookkeeping (.DS_Store, ._resource forks, .git),
// and TEMP_DIR_NAME is our own upload staging area.
const shouldSkipEntry = (name) => name.startsWith('.') || name === TEMP_DIR_NAME;

/**
 * Walk a user's root directory and index every folder and file it finds into
 * MongoDB, so content an admin dropped on disk actually shows up in the app.
 *
 * Idempotent: anything already indexed (matched on absolute path) is skipped,
 * so this is safe to re-run at any time.
 */
async function scanUserStorage(userDetails, options = {}) {
  const maxEntries = options.maxEntries || DEFAULT_MAX_ENTRIES;
  const ownerId = userDetails.externalUserId;
  const rootPath = getUserRootPath(userDetails, ownerId);

  const stats = {
    rootPath,
    foldersCreated: 0,
    filesCreated: 0,
    foldersSkipped: 0,
    filesSkipped: 0,
    importedSize: 0,
    entriesSeen: 0,
    truncated: false,
    errors: []
  };

  if (!(await fs.pathExists(rootPath))) {
    stats.errors.push(`Storage path does not exist: ${rootPath}`);
    return stats;
  }

  // Index what is already known by absolute path, so a re-scan is cheap and
  // never creates a second document for the same file on disk.
  const [existingFolders, existingFiles] = await Promise.all([
    Folder.find({ owner: ownerId }).select('path').lean(),
    File.find({ owner: ownerId }).select('path').lean()
  ]);

  const knownFolderIds = new Map(existingFolders.map((f) => [path.resolve(f.path), f._id]));
  const knownFilePaths = new Set(existingFiles.map((f) => path.resolve(f.path)));

  // Breadth-first, one directory level per round: a folder document always
  // exists before we need its _id as the parent of its children.
  let level = [{ dirPath: rootPath, folderId: null }];

  while (level.length > 0) {
    const nextLevel = [];
    const pendingFolders = [];
    const pendingFiles = [];

    for (const { dirPath, folderId } of level) {
      let entries;

      try {
        entries = await fs.readdir(dirPath, { withFileTypes: true });
      } catch (error) {
        stats.errors.push(`Cannot read ${dirPath}: ${error.message}`);
        continue;
      }

      for (const entry of entries) {
        if (shouldSkipEntry(entry.name) || entry.isSymbolicLink()) continue;

        if (stats.entriesSeen >= maxEntries) {
          stats.truncated = true;
          break;
        }
        stats.entriesSeen++;

        const fullPath = path.join(dirPath, entry.name);
        const resolved = path.resolve(fullPath);

        if (entry.isDirectory()) {
          const knownId = knownFolderIds.get(resolved);

          if (knownId) {
            stats.foldersSkipped++;
            nextLevel.push({ dirPath: fullPath, folderId: knownId });
          } else {
            pendingFolders.push({
              fullPath,
              doc: { name: entry.name, owner: ownerId, parent: folderId, path: fullPath }
            });
          }
          continue;
        }

        if (!entry.isFile()) continue;

        if (knownFilePaths.has(resolved)) {
          stats.filesSkipped++;
          continue;
        }

        let fileStats;
        try {
          fileStats = await fs.stat(fullPath);
        } catch (error) {
          stats.errors.push(`Cannot stat ${fullPath}: ${error.message}`);
          continue;
        }

        const mimeType = mime.lookup(entry.name) || 'application/octet-stream';

        pendingFiles.push({
          name: entry.name,
          originalName: entry.name,
          mimeType,
          size: fileStats.size,
          path: fullPath,
          owner: ownerId,
          folder: folderId,
          fileType: File.getFileType(mimeType),
          // EXIF/PDF/audio extraction is deliberately left out: a scan can cover
          // tens of thousands of files and must stay fast. Timestamps are free.
          metadata: {
            fileSystem: {
              createdAt: fileStats.birthtime,
              modifiedAt: fileStats.mtime,
              accessedAt: fileStats.atime
            }
          }
        });

        knownFilePaths.add(resolved);
        stats.importedSize += fileStats.size;
      }

      if (stats.truncated) break;
    }

    if (pendingFolders.length > 0) {
      const created = await Folder.insertMany(pendingFolders.map((f) => f.doc));

      created.forEach((doc, index) => {
        const { fullPath } = pendingFolders[index];
        knownFolderIds.set(path.resolve(fullPath), doc._id);
        nextLevel.push({ dirPath: fullPath, folderId: doc._id });
      });

      stats.foldersCreated += created.length;
    }

    if (pendingFiles.length > 0) {
      await File.insertMany(pendingFiles);
      stats.filesCreated += pendingFiles.length;
    }

    if (stats.truncated) {
      stats.errors.push(
        `Stopped after ${maxEntries} entries - the rest of "${rootPath}" was not indexed. Re-run the scan to continue.`
      );
      break;
    }

    level = nextLevel;
  }

  // Bring usedStorage back in line with what is actually indexed
  const usage = await File.aggregate([
    { $match: { owner: new (require('mongoose').Types.ObjectId)(String(ownerId)) } },
    { $group: { _id: null, totalSize: { $sum: '$size' } } }
  ]);

  stats.usedStorage = usage.length > 0 ? usage[0].totalSize : 0;

  await UserDetails.updateOne(
    { _id: userDetails._id },
    { $set: { usedStorage: stats.usedStorage, lastScanAt: new Date() } }
  );

  return stats;
}

/**
 * One-line summary suitable for a toast in the admin panel.
 */
function describeScan(stats) {
  const parts = [
    `${stats.foldersCreated} folder(s), ${stats.filesCreated} file(s) imported`
  ];

  if (stats.foldersSkipped + stats.filesSkipped > 0) {
    parts.push(`${stats.foldersSkipped + stats.filesSkipped} already indexed`);
  }
  if (stats.truncated) parts.push('scan was truncated - run it again');
  if (stats.errors.length > 0) parts.push(`${stats.errors.length} error(s)`);

  return parts.join(', ');
}

module.exports = { scanUserStorage, describeScan, DEFAULT_MAX_ENTRIES };
