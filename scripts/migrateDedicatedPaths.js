/**
 * One-off migration: promote admin-assigned storage paths to be the user's root.
 *
 * Before: a user given /media/.../Nepal 2026 stored files in
 *         /media/.../Nepal 2026/<externalUserId>/...
 * After:  that directory IS the root, so its contents move up one level and
 *         whatever the admin already had in there becomes the user's content.
 *
 * Users on the shared default upload directory are left alone - they must stay
 * isolated in their own <externalUserId> subdirectory.
 *
 * Usage:
 *   node scripts/migrateDedicatedPaths.js           # dry run, changes nothing
 *   node scripts/migrateDedicatedPaths.js --apply   # perform the migration
 */
const path = require('path');
const fs = require('fs-extra');
const mongoose = require('mongoose');
require('dotenv').config();

const UserDetails = require('../models/UserDetails');
const File = require('../models/File');
const Folder = require('../models/Folder');
const { isSharedDefaultPath } = require('../utils/storagePaths');

const APPLY = process.argv.includes('--apply');

const rewritePrefix = (value, oldPrefix, newPrefix) => {
  if (typeof value !== 'string') return value;
  if (value === oldPrefix) return newPrefix;
  if (value.startsWith(oldPrefix + path.sep)) {
    return path.join(newPrefix, value.slice(oldPrefix.length + 1));
  }
  return value;
};

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);

  const candidates = await UserDetails.find({ useDedicatedPath: { $ne: true } });
  const targets = candidates.filter(
    (u) => typeof u.storagePath === 'string' && !isSharedDefaultPath(u.storagePath)
  );

  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} - ${targets.length} user(s) with a dedicated path\n`);

  for (const user of targets) {
    const base = user.storagePath.trim();
    const oldRoot = path.join(base, String(user.externalUserId));

    console.log(`- ${user.email || user.name} (${user.externalUserId})`);
    console.log(`    path      : ${base}`);

    const hadOldRoot = await fs.pathExists(oldRoot);
    let entries = [];

    if (hadOldRoot) {
      entries = await fs.readdir(oldRoot);
      console.log(`    old root  : ${oldRoot} (${entries.length} entry/entries)`);
    } else {
      console.log(`    old root  : ${oldRoot} (does not exist, nothing to move)`);
    }

    // Refuse to overwrite something already sitting in the destination
    const collisions = [];
    for (const entry of entries) {
      if (await fs.pathExists(path.join(base, entry))) collisions.push(entry);
    }

    if (collisions.length > 0) {
      console.log(`    SKIPPED   : name clash in destination -> ${collisions.join(', ')}`);
      console.log('                resolve by hand, then re-run\n');
      continue;
    }

    const folders = await Folder.find({ owner: user.externalUserId });
    const files = await File.find({ owner: user.externalUserId });
    const affectedFolders = folders.filter((f) => rewritePrefix(f.path, oldRoot, base) !== f.path);
    const affectedFiles = files.filter((f) => rewritePrefix(f.path, oldRoot, base) !== f.path);

    console.log(`    db update : ${affectedFolders.length} folder path(s), ${affectedFiles.length} file path(s)`);
    console.log('    flag      : useDedicatedPath -> true');

    if (!APPLY) {
      console.log('');
      continue;
    }

    for (const entry of entries) {
      await fs.move(path.join(oldRoot, entry), path.join(base, entry), { overwrite: false });
    }

    if (hadOldRoot) {
      const leftover = await fs.readdir(oldRoot);
      if (leftover.length === 0) await fs.remove(oldRoot);
    }

    for (const folder of affectedFolders) {
      folder.path = rewritePrefix(folder.path, oldRoot, base);
      await folder.save();
    }
    for (const file of affectedFiles) {
      file.path = rewritePrefix(file.path, oldRoot, base);
      await file.save();
    }

    user.useDedicatedPath = true;
    await user.save();

    console.log('    DONE\n');
  }

  if (!APPLY) {
    console.log('Nothing was changed. Re-run with --apply to perform the migration.');
  }

  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error('Migration failed:', error);
  await mongoose.disconnect();
  process.exit(1);
});
