/**
 * Trash: deleted items are kept for TRASH_DAYS and can be restored.
 *
 * Folders here are real directories and every File/Folder record stores its
 * absolute disk path, so a trashed item is physically moved into a hidden
 * per-user `.trash` directory (the storage scanner skips dot-directories).
 * That frees its original name/location immediately - a new folder or upload
 * with the same name never collides with something sitting in Trash.
 *
 * The item the user deleted is the "trash root" (trashRoot: true). Everything
 * inside a trashed folder gets trashedAt too, so every normal listing only has
 * to filter on { trashedAt: null }.
 *
 * Storage quota keeps counting trashed items until they are deleted forever,
 * the same as Google Drive.
 */
const path = require('path');
const fs = require('fs-extra');
const File = require('../models/File');
const Folder = require('../models/Folder');
const Share = require('../models/Share');
const UserDetails = require('../models/UserDetails');
const { getUserRootPath } = require('./storagePaths');
const { removeThumbnail } = require('./thumbnails');
const { removeVideo360 } = require('./videoVariants');

const TRASH_DIR_NAME = '.trash';
const TRASH_DAYS = 30;
const MAX_DEPTH = 64;

const getTrashDir = (userDetails, userId) =>
  path.join(getUserRootPath(userDetails, userId), TRASH_DIR_NAME);

/** Every folder and file below a folder (not including the folder itself). */
async function collectDescendants(folderId, ownerId) {
  const folderIds = [];
  const fileIds = [];
  let frontier = [folderId];

  for (let depth = 0; frontier.length && depth < MAX_DEPTH; depth++) {
    const [subfolders, files] = await Promise.all([
      Folder.find({ parent: { $in: frontier }, owner: ownerId }).select('_id').lean(),
      File.find({ folder: { $in: frontier }, owner: ownerId }).select('_id').lean(),
    ]);
    fileIds.push(...files.map((f) => f._id));
    frontier = subfolders.map((f) => f._id);
    folderIds.push(...frontier);
  }

  return { folderIds, fileIds };
}

/**
 * After a folder's directory moved from oldPath to newPath, rewrite the stored
 * path of everything inside it. Only a leading match is replaced.
 */
async function rewriteTreePaths(folderId, ownerId, oldPath, newPath) {
  const { folderIds, fileIds } = await collectDescendants(folderId, ownerId);
  const swap = (p) =>
    p === oldPath ? newPath : p.startsWith(oldPath + path.sep) ? newPath + p.slice(oldPath.length) : p;

  const [folders, files] = await Promise.all([
    Folder.find({ _id: { $in: folderIds } }).select('path'),
    File.find({ _id: { $in: fileIds } }).select('path'),
  ]);

  await Promise.all([
    ...folders.map((f) => Folder.updateOne({ _id: f._id }, { path: swap(f.path) })),
    ...files.map((f) => File.updateOne({ _id: f._id }, { path: swap(f.path) })),
  ]);
}

/** A name not yet taken by a live sibling folder or an existing directory. */
async function freeFolderName(ownerId, parentId, parentDir, name) {
  for (let n = 0; n < 1000; n++) {
    const candidate = n === 0 ? name : `${name} (${n})`;
    const taken =
      (await Folder.exists({ owner: ownerId, parent: parentId, name: candidate, trashedAt: null })) ||
      (await fs.pathExists(path.join(parentDir, candidate)));
    if (!taken) return candidate;
  }
  throw new Error('Could not find a free folder name');
}

async function freeFilePath(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let n = 0; n < 1000; n++) {
    const candidate = path.join(dir, n === 0 ? name : `${base} (${n})${ext}`);
    if (!(await fs.pathExists(candidate))) return candidate;
  }
  throw new Error('Could not find a free file name');
}

async function getContext(userId) {
  const userDetails = await UserDetails.findOne({ externalUserId: userId });
  if (!userDetails) throw Object.assign(new Error('User details not found'), { statusCode: 404 });
  const rootPath = getUserRootPath(userDetails, userId);
  const trashDir = path.join(rootPath, TRASH_DIR_NAME);
  await fs.ensureDir(trashDir);
  return { userDetails, rootPath, trashDir };
}

const pauseShares = (itemIds) =>
  Share.updateMany({ itemId: { $in: itemIds }, isActive: true }, { isActive: false, pausedByTrash: true });

const resumeShares = (itemIds) =>
  Share.updateMany({ itemId: { $in: itemIds }, pausedByTrash: true }, { isActive: true, pausedByTrash: false });

/** Move files and folders to Trash. Returns how many were trashed. */
async function trashItems(userId, { fileIds = [], folderIds = [] }) {
  const { trashDir } = await getContext(userId);
  const now = new Date();
  let count = 0;

  for (const id of folderIds) {
    const folder = await Folder.findOne({ _id: id, owner: userId, trashedAt: null });
    if (!folder) continue;

    const oldPath = folder.path;
    const newPath = path.join(trashDir, `${folder._id}_${folder.name}`);
    if (await fs.pathExists(oldPath)) {
      await fs.move(oldPath, newPath, { overwrite: true });
    } else {
      await fs.ensureDir(newPath);
    }
    await rewriteTreePaths(folder._id, userId, oldPath, newPath);

    const { folderIds: subFolders, fileIds: subFiles } = await collectDescendants(folder._id, userId);
    await Promise.all([
      Folder.updateOne(
        { _id: folder._id },
        // Detached from its parent (restoreParent remembers it), so trashing
        // that parent later never sweeps this item in a second time.
        { path: newPath, parent: null, trashedAt: now, trashRoot: true, restoreParent: folder.parent }
      ),
      Folder.updateMany({ _id: { $in: subFolders } }, { trashedAt: now, trashRoot: false }),
      File.updateMany({ _id: { $in: subFiles } }, { trashedAt: now, trashRoot: false }),
      pauseShares([folder._id, ...subFolders, ...subFiles]),
    ]);
    count++;
  }

  for (const id of fileIds) {
    const file = await File.findOne({ _id: id, owner: userId, trashedAt: null });
    if (!file) continue;

    const newPath = path.join(trashDir, `${file._id}_${path.basename(file.path)}`);
    if (await fs.pathExists(file.path)) {
      await fs.move(file.path, newPath, { overwrite: true });
    }
    await File.updateOne(
      { _id: file._id },
      { path: newPath, folder: null, trashedAt: now, trashRoot: true, restoreParent: file.folder }
    );
    await pauseShares([file._id]);
    count++;
  }

  return count;
}

/** Where a restored item goes: its old folder if that is still live, else root. */
async function resolveRestoreTarget(userId, rootPath, parentId) {
  if (parentId) {
    const parent = await Folder.findOne({ _id: parentId, owner: userId, trashedAt: null });
    if (parent) return { parentId: parent._id, dir: parent.path };
  }
  return { parentId: null, dir: rootPath };
}

/** Put trashed items back. Returns how many were restored. */
async function restoreItems(userId, { fileIds = [], folderIds = [] }) {
  const { rootPath } = await getContext(userId);
  let count = 0;

  for (const id of folderIds) {
    const folder = await Folder.findOne({ _id: id, owner: userId, trashRoot: true });
    if (!folder) continue;

    const target = await resolveRestoreTarget(userId, rootPath, folder.restoreParent);
    await fs.ensureDir(target.dir);
    const name = await freeFolderName(userId, target.parentId, target.dir, folder.name);
    const oldPath = folder.path;
    const newPath = path.join(target.dir, name);

    if (await fs.pathExists(oldPath)) {
      await fs.move(oldPath, newPath, { overwrite: false });
    } else {
      await fs.ensureDir(newPath);
    }
    await rewriteTreePaths(folder._id, userId, oldPath, newPath);

    const { folderIds: subFolders, fileIds: subFiles } = await collectDescendants(folder._id, userId);
    await Promise.all([
      Folder.updateOne(
        { _id: folder._id },
        { name, path: newPath, parent: target.parentId, trashedAt: null, trashRoot: false, restoreParent: null }
      ),
      Folder.updateMany({ _id: { $in: subFolders } }, { trashedAt: null, trashRoot: false }),
      File.updateMany({ _id: { $in: subFiles } }, { trashedAt: null, trashRoot: false }),
      resumeShares([folder._id, ...subFolders, ...subFiles]),
    ]);
    count++;
  }

  for (const id of fileIds) {
    const file = await File.findOne({ _id: id, owner: userId, trashRoot: true });
    if (!file) continue;

    const target = await resolveRestoreTarget(userId, rootPath, file.restoreParent);
    await fs.ensureDir(target.dir);
    // Strip the "<id>_" prefix added when it went to Trash.
    const diskName = path.basename(file.path).replace(`${file._id}_`, '');
    const newPath = await freeFilePath(target.dir, diskName);

    if (await fs.pathExists(file.path)) {
      await fs.move(file.path, newPath, { overwrite: false });
    }
    await File.updateOne(
      { _id: file._id },
      {
        path: newPath,
        name: path.basename(newPath),
        folder: target.parentId,
        trashedAt: null,
        trashRoot: false,
        restoreParent: null,
      }
    );
    await resumeShares([file._id]);
    count++;
  }

  return count;
}

async function removeFileRecord(file) {
  await fs.remove(file.path).catch(() => {});
  await removeThumbnail(file._id).catch(() => {});
  await removeVideo360(file._id).catch(() => {});
  await File.deleteOne({ _id: file._id });
  return file.size || 0;
}

/** Permanently delete trashed items. Returns how many were deleted. */
async function deleteForever(userId, { fileIds = [], folderIds = [] }) {
  let freed = 0;
  let count = 0;

  for (const id of folderIds) {
    const folder = await Folder.findOne({ _id: id, owner: userId, trashRoot: true });
    if (!folder) continue;

    const { folderIds: subFolders, fileIds: subFiles } = await collectDescendants(folder._id, userId);
    const files = await File.find({ _id: { $in: subFiles } }).select('path size');
    for (const file of files) freed += await removeFileRecord(file);

    await fs.remove(folder.path).catch(() => {});
    await Folder.deleteMany({ _id: { $in: [folder._id, ...subFolders] } });
    await Share.deleteMany({ itemId: { $in: [folder._id, ...subFolders, ...subFiles] } });
    count++;
  }

  for (const id of fileIds) {
    const file = await File.findOne({ _id: id, owner: userId, trashRoot: true });
    if (!file) continue;
    freed += await removeFileRecord(file);
    await Share.deleteMany({ itemId: file._id });
    count++;
  }

  if (freed > 0) {
    await UserDetails.findOneAndUpdate({ externalUserId: userId }, { $inc: { usedStorage: -freed } });
  }

  return count;
}

/** Everything the user has in Trash (only the items they deleted, not their contents). */
async function listTrash(userId) {
  const [folders, files] = await Promise.all([
    Folder.find({ owner: userId, trashRoot: true }).sort({ trashedAt: -1 }).lean(),
    File.find({ owner: userId, trashRoot: true }).sort({ trashedAt: -1 }).lean(),
  ]);

  const purgeAt = (d) => new Date(new Date(d).getTime() + TRASH_DAYS * 24 * 60 * 60 * 1000);

  for (const folder of folders) {
    const { fileIds } = await collectDescendants(folder._id, userId);
    const agg = await File.aggregate([
      { $match: { _id: { $in: fileIds } } },
      { $group: { _id: null, size: { $sum: '$size' }, count: { $sum: 1 } } },
    ]);
    folder.size = agg[0]?.size || 0;
    folder.fileCount = agg[0]?.count || 0;
    folder.purgeAt = purgeAt(folder.trashedAt);
  }
  for (const file of files) file.purgeAt = purgeAt(file.trashedAt);

  return { folders, files, days: TRASH_DAYS };
}

async function emptyTrash(userId) {
  const [folders, files] = await Promise.all([
    Folder.find({ owner: userId, trashRoot: true }).select('_id').lean(),
    File.find({ owner: userId, trashRoot: true }).select('_id').lean(),
  ]);
  return deleteForever(userId, {
    folderIds: folders.map((f) => f._id),
    fileIds: files.map((f) => f._id),
  });
}

/** Delete everything that has been in Trash longer than TRASH_DAYS (all users). */
async function purgeExpired() {
  const cutoff = new Date(Date.now() - TRASH_DAYS * 24 * 60 * 60 * 1000);
  const [folders, files] = await Promise.all([
    Folder.find({ trashRoot: true, trashedAt: { $lt: cutoff } }).select('_id owner').lean(),
    File.find({ trashRoot: true, trashedAt: { $lt: cutoff } }).select('_id owner').lean(),
  ]);

  const byOwner = new Map();
  const add = (owner, key, id) => {
    const k = String(owner);
    if (!byOwner.has(k)) byOwner.set(k, { owner, folderIds: [], fileIds: [] });
    byOwner.get(k)[key].push(id);
  };
  folders.forEach((f) => add(f.owner, 'folderIds', f._id));
  files.forEach((f) => add(f.owner, 'fileIds', f._id));

  let total = 0;
  for (const { owner, folderIds, fileIds } of byOwner.values()) {
    total += await deleteForever(owner, { folderIds, fileIds });
  }
  return total;
}

module.exports = {
  TRASH_DIR_NAME,
  TRASH_DAYS,
  getTrashDir,
  rewriteTreePaths,
  trashItems,
  restoreItems,
  deleteForever,
  listTrash,
  emptyTrash,
  purgeExpired,
};
