const path = require('path');

/**
 * Server-wide fallback upload directory.
 */
const getDefaultUploadPath = () => process.env.UPLOAD_PATH || './uploads';

/**
 * The path an admin explicitly configured for this user, or '' if there is none.
 */
const getConfiguredPath = (userDetails) =>
  typeof userDetails?.storagePath === 'string' ? userDetails.storagePath.trim() : '';

/**
 * Base directory a user's files live in.
 *
 * super_admin (and any legacy record) is stored with storagePath = null,
 * which used to blow up path.join() with
 * "TypeError [ERR_INVALID_ARG_TYPE]: The 'path' argument must be of type string".
 * Fall back to the server-wide upload path instead of crashing.
 */
const getUserBasePath = (userDetails) => {
  const configured = getConfiguredPath(userDetails);
  return configured !== '' ? configured : getDefaultUploadPath();
};

/**
 * Root directory of a user - everything they see at the top level lives here.
 *
 * A dedicated path (one an admin handed to this user alone) IS the root, so
 * whatever the admin already put in there shows up as the user's own content.
 * A shared path (the server-wide default) has to isolate users from each other,
 * so each one gets their own <base>/<externalUserId> subdirectory.
 */
const getUserRootPath = (userDetails, externalUserId) => {
  const configured = getConfiguredPath(userDetails);

  if (userDetails?.useDedicatedPath && configured !== '') {
    return configured;
  }

  return path.join(getUserBasePath(userDetails), String(externalUserId));
};

/**
 * True when `candidate` is the server-wide default upload directory, i.e. a
 * path that is shared with every other user and must never become a root.
 */
const isSharedDefaultPath = (candidate) => {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  if (trimmed === '') return true;
  return path.resolve(trimmed) === path.resolve(getDefaultUploadPath());
};

/**
 * Staging directory uploads are written to before being moved into place.
 * Kept inside the user's root so the move is a rename, not a cross-device copy.
 */
const TEMP_DIR_NAME = '.storage-tmp';

const getUploadStagingPath = (userDetails, externalUserId) =>
  path.join(getUserRootPath(userDetails, externalUserId), TEMP_DIR_NAME);

module.exports = {
  getDefaultUploadPath,
  getConfiguredPath,
  getUserBasePath,
  getUserRootPath,
  isSharedDefaultPath,
  getUploadStagingPath,
  TEMP_DIR_NAME
};
