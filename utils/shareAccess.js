const Folder = require('../models/Folder');
const Share = require('../models/Share');

// A folder tree deeper than this is a data problem, not a real hierarchy -
// stop rather than loop forever if parent links ever form a cycle.
const MAX_DEPTH = 64;

const sharedWithUser = (user) => ({
  isActive: true,
  $or: [{ 'sharedWith.email': user.email }, { 'sharedWith.userId': user._id }]
});

/**
 * True when this folder, or any folder above it, has been shared with the user.
 *
 * Sharing a folder is meant to share what is inside it, so access has to be
 * checked against ancestors and not just the item itself.
 */
async function hasFolderShareAccess(folderId, user) {
  let currentId = folderId;

  for (let depth = 0; currentId && depth < MAX_DEPTH; depth++) {
    const share = await Share.findOne({
      itemId: currentId,
      itemType: 'folder',
      ...sharedWithUser(user)
    });

    if (share) return true;

    const folder = await Folder.findById(currentId).select('parent').lean();
    currentId = folder?.parent || null;
  }

  return false;
}

/**
 * True when the file itself was shared, or it sits inside a shared folder.
 */
async function hasFileShareAccess(file, user) {
  const direct = await Share.findOne({
    itemId: file._id,
    itemType: 'file',
    ...sharedWithUser(user)
  });

  if (direct) return true;
  if (!file.folder) return false;

  return hasFolderShareAccess(file.folder, user);
}

module.exports = { hasFolderShareAccess, hasFileShareAccess };
