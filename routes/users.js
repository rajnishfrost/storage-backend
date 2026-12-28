const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const UserDetails = require('../models/UserDetails');
const File = require('../models/File');
const Role = require('../models/Role');
const validateExternalToken = require('../middleware/validateExternalToken');
const { isAdmin, hasModule } = require('../middleware/auth');
const { isSharedDefaultPath, getUserRootPath } = require('../utils/storagePaths');
const { scanUserStorage, describeScan } = require('../utils/storageScanner');

/**
 * Validate a storage path an admin wants to hand to a user.
 *
 * Returns { error } on failure, otherwise { dedicated } telling the caller
 * whether this path becomes the user's own root. A directory shared with other
 * users (the server-wide default) can never be a root, and a dedicated
 * directory must not already belong to somebody else - two users sharing a root
 * would see each other's files.
 */
async function validateStoragePath(storagePath, { excludeUserId = null } = {}) {
  const fs = require('fs-extra');

  const exists = await fs.pathExists(storagePath);
  if (!exists) {
    return {
      error: `Storage path does not exist: ${storagePath}. Please create the directory first or ensure you have the correct path.`
    };
  }

  try {
    await fs.access(storagePath, fs.constants.W_OK);
  } catch {
    return {
      error: `Cannot write to storage path: ${storagePath}. Please check directory permissions.`
    };
  }

  const dedicated = !isSharedDefaultPath(storagePath);

  if (dedicated) {
    const query = { storagePath, useDedicatedPath: true };
    if (excludeUserId) query._id = { $ne: excludeUserId };

    const clash = await UserDetails.findOne(query);
    if (clash) {
      return {
        error: `This path is already assigned to ${clash.email || clash.name || 'another user'}. Pick a different directory so the two users do not share the same files.`
      };
    }
  }

  return { dedicated };
}

// Get all users (admin only)
router.get('/', validateExternalToken, hasModule('user-management'), async (req, res) => {
  try {
    const superAdminRole = await Role.findOne({ name: 'super_admin' });

    const userDetails = await UserDetails.find({ role: { $ne: superAdminRole._id } })
      .populate('role')
      .sort({ createdAt: -1 });

    // Calculate actual used storage from File collection for each user
    const usersWithStorage = await Promise.all(
      userDetails.map(async (user) => {
        try {
          const ownerId = new mongoose.Types.ObjectId(user.externalUserId);
          const storageAgg = await File.aggregate([
            { $match: { owner: ownerId } },
            { $group: { _id: null, totalSize: { $sum: '$size' } } }
          ]);
          const actualUsed = storageAgg.length > 0 ? storageAgg[0].totalSize : 0;

          // Sync usedStorage if out of date
          if (user.usedStorage !== actualUsed) {
            user.usedStorage = actualUsed;
            await user.save();
          }
        } catch (aggErr) {
          console.error(`Storage calc error for ${user.email}:`, aggErr.message);
        }

        return user;
      })
    );

    res.json(usersWithStorage);
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Create new user (admin only) - Creates user in external API + local user_details
router.post('/', validateExternalToken, hasModule('user-management'), async (req, res) => {
  try {
    const axios = require('axios');
    const { name, email, password, roleId, storageQuota, storagePath } = req.body;
    const EXTERNAL_AUTH_API = process.env.EXTERNAL_AUTH_API || 'http://161.118.173.163:4000';

    // Validation
    if (!name || !email || !password || !roleId) {
      return res.status(400).json({ error: 'Name, email, password and role are required' });
    }

    // Check if role exists
    const roleDoc = await Role.findById(roleId);
    if (!roleDoc) {
      return res.status(400).json({ error: 'Invalid role' });
    }

    // There is one super admin for every Lackoff app, set on Lackoff - never here.
    if (roleDoc.name === 'super_admin') {
      return res.status(403).json({ error: 'The super admin is the Lackoff super admin and cannot be given here' });
    }

    // Only super admin can create admin users
    if (roleDoc.name === 'admin' && req.userDetails.roleName !== 'super_admin') {
      return res.status(403).json({ error: 'Only super admin can create admin users' });
    }

    // Validate custom storage path if provided
    const finalStoragePath = storagePath || process.env.UPLOAD_PATH || './uploads';
    let useDedicatedPath = false;

    if (storagePath && storagePath.trim() !== '') {
      const check = await validateStoragePath(storagePath.trim());
      if (check.error) {
        return res.status(400).json({ error: check.error });
      }
      useDedicatedPath = check.dedicated;
    }

    // 1. Create user in external API.
    // An admin picked this password, so the account is created already verified
    // - the user must not be asked to confirm an email they never received.
    let externalResponse;
    try {
      externalResponse = await axios.post(
        `${EXTERNAL_AUTH_API}/api/auth/signup`,
        {
          name,
          email,
          password,
          signup_platform: 'storage',
          signup_way: 'email',
          isEmailVerified: true
        },
        { headers: { 'x-internal-key': process.env.INTERNAL_API_KEY || '' } }
      );
    } catch (error) {
      const errorMessage = error.response?.data?.message || error.response?.data?.error || 'Signup failed';
      return res.status(error.response?.status || 400).json({ error: errorMessage });
    }

    const { _id: externalUserId } = externalResponse.data;

    // 2. Create user_details locally
    const userDetails = await UserDetails.create({
      externalUserId,
      name,
      email,
      role: roleId,
      roleName: roleDoc.name,
      storageQuota: storageQuota || 5,
      usedStorage: 0,
      storagePath: finalStoragePath,
      useDedicatedPath,
      isActive: true,
      createdBy: req.user._id
    });

    await userDetails.populate('role');

    // 3. Index whatever the admin already had sitting in that directory, so it
    // shows up for the user straight away instead of looking like an empty account.
    let scan = null;
    try {
      scan = await scanUserStorage(userDetails);
    } catch (scanError) {
      console.error('Initial storage scan failed:', scanError);
    }

    res.status(201).json({
      id: userDetails._id,
      externalUserId: userDetails.externalUserId,
      role: userDetails.role,
      storageQuota: userDetails.storageQuota,
      storagePath: userDetails.storagePath,
      useDedicatedPath: userDetails.useDedicatedPath,
      isActive: userDetails.isActive,
      scan: scan ? { ...scan, summary: describeScan(scan) } : null
    });
  } catch (error) {
    console.error('Create user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Update user (admin only) - Updates user_details only (passwords managed via external API)
router.put('/:userId', validateExternalToken, hasModule('user-management'), async (req, res) => {
  try {
    const { userId } = req.params;
    const { storageQuota, storagePath, isActive, roleId } = req.body;

    const userDetails = await UserDetails.findById(userId).populate('role');

    if (!userDetails) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Prevent modifying super admin
    if (userDetails.roleName === 'super_admin') {
      return res.status(403).json({ error: 'Cannot modify super admin' });
    }

    // Check new role if being updated
    if (roleId) {
      const Role = require('../models/Role');
      const newRole = await Role.findById(roleId);

      if (!newRole) {
        return res.status(400).json({ error: 'Invalid role' });
      }

      // There is one super admin for every Lackoff app, set on Lackoff - never here.
      if (newRole.name === 'super_admin') {
        return res.status(403).json({ error: 'The super admin is the Lackoff super admin and cannot be given here' });
      }

      // Only super admin can change roles to admin
      if (newRole.name === 'admin' && req.userDetails.roleName !== 'super_admin') {
        return res.status(403).json({ error: 'Only super admin can create admin users' });
      }

      userDetails.role = roleId;
      userDetails.roleName = newRole.name;
    }

    // Validate custom storage path if being updated
    const previousRoot = getUserRootPath(userDetails, userDetails.externalUserId);

    if (storagePath !== undefined && storagePath.trim() !== '') {
      const check = await validateStoragePath(storagePath.trim(), { excludeUserId: userDetails._id });
      if (check.error) {
        return res.status(400).json({ error: check.error });
      }
      userDetails.useDedicatedPath = check.dedicated;
    }

    // Update fields (password changes must be done via external API)
    if (storageQuota !== undefined) userDetails.storageQuota = storageQuota;
    if (storagePath !== undefined) userDetails.storagePath = storagePath;
    if (isActive !== undefined) userDetails.isActive = isActive;

    await userDetails.save();
    await userDetails.populate('role');

    // Pointed at a different directory? Index what is already in there.
    let scan = null;
    const newRoot = getUserRootPath(userDetails, userDetails.externalUserId);

    if (newRoot !== previousRoot) {
      try {
        scan = await scanUserStorage(userDetails);
      } catch (scanError) {
        console.error('Storage scan after path change failed:', scanError);
      }
    }

    res.json({
      id: userDetails._id,
      externalUserId: userDetails.externalUserId,
      role: userDetails.role,
      roleName: userDetails.roleName,
      storageQuota: userDetails.storageQuota,
      storagePath: userDetails.storagePath,
      useDedicatedPath: userDetails.useDedicatedPath,
      isActive: userDetails.isActive,
      usedStorage: userDetails.usedStorage,
      scan: scan ? { ...scan, summary: describeScan(scan) } : null
    });
  } catch (error) {
    console.error('Update user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Re-scan a user's storage path (admin only)
// Walks the directory on disk and indexes anything MongoDB does not know about
// yet. Safe to run repeatedly - already-indexed entries are skipped.
router.post('/:userId/scan', validateExternalToken, hasModule('user-management'), async (req, res) => {
  try {
    const { userId } = req.params;

    const userDetails = await UserDetails.findById(userId);

    if (!userDetails) {
      return res.status(404).json({ error: 'User not found' });
    }

    const scan = await scanUserStorage(userDetails);

    res.json({ ...scan, summary: describeScan(scan) });
  } catch (error) {
    console.error('Scan user storage error:', error);
    res.status(500).json({ error: 'Server error while scanning storage' });
  }
});

// Delete user (admin only) - Deletes user_details only (external API user remains)
router.delete('/:userId', validateExternalToken, hasModule('user-management'), async (req, res) => {
  try {
    const { userId } = req.params;

    const userDetails = await UserDetails.findById(userId).populate('role');

    if (!userDetails) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Prevent deleting super admin
    if (userDetails.roleName === 'super_admin') {
      return res.status(403).json({ error: 'Cannot delete super admin' });
    }

    await UserDetails.findByIdAndDelete(userId);

    res.json({ message: 'User details deleted successfully' });
  } catch (error) {
    console.error('Delete user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
