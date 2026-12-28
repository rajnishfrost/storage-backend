const UserDetails = require('../models/UserDetails');

// Lackoff super admins (lackoff.com/admin) manage every app, and so do accounts
// whose Lackoff role gives 'storage.admin'. Lackoff returns isSuperAdmin and
// permissions on /api/auth/me, which validateExternalToken puts on req.user.
// They may have no Storage account, so give them a stand-in with full rights.
const lackoffSuperAdmin = async (req) => {
  if (!req.user?.isSuperAdmin && !req.user?.permissions?.includes('storage.admin')) return null;
  // Plain object, never saved: the Storage role itself is not changed.
  const details = await UserDetails.findOne({ externalUserId: req.user._id }).lean();
  return { ...(details || { externalUserId: req.user._id, email: req.user.email, name: req.user.name }), roleName: 'super_admin' };
};

// Check if user is admin or super admin (works with external auth)
// This middleware should be used AFTER validateExternalToken
const isAdmin = async (req, res, next) => {
  try {
    const lackoffAdmin = await lackoffSuperAdmin(req);
    if (lackoffAdmin) {
      req.userDetails = lackoffAdmin;
      return next();
    }

    // req.user contains { _id, name, email } from external API
    const userDetails = await UserDetails.findOne({
      externalUserId: req.user._id
    }).populate('role');

    if (!userDetails) {
      return res.status(403).json({ error: 'User details not found' });
    }

    if (userDetails.roleName === 'admin' || userDetails.roleName === 'super_admin') {
      // Attach userDetails to request for later use
      req.userDetails = userDetails;
      next();
    } else {
      res.status(403).json({ error: 'Access denied. Admin privileges required.' });
    }
  } catch (error) {
    console.error('isAdmin error:', error);
    res.status(500).json({ error: 'Authorization check failed' });
  }
};

// Check if user is super admin (works with external auth)
// This middleware should be used AFTER validateExternalToken
const isSuperAdmin = async (req, res, next) => {
  try {
    const lackoffAdmin = await lackoffSuperAdmin(req);
    if (lackoffAdmin) {
      req.userDetails = lackoffAdmin;
      return next();
    }

    // req.user contains { _id, name, email } from external API
    const userDetails = await UserDetails.findOne({
      externalUserId: req.user._id
    }).populate('role');

    if (!userDetails) {
      return res.status(403).json({ error: 'User details not found' });
    }

    if (userDetails.roleName === 'super_admin') {
      // Attach userDetails to request for later use
      req.userDetails = userDetails;
      next();
    } else {
      res.status(403).json({ error: 'Access denied. Super admin privileges required.' });
    }
  } catch (error) {
    console.error('isSuperAdmin error:', error);
    res.status(500).json({ error: 'Authorization check failed' });
  }
};

// Check if user's role has access to a specific admin module
// This middleware should be used AFTER validateExternalToken
const hasModule = (moduleName) => async (req, res, next) => {
  try {
    const lackoffAdmin = await lackoffSuperAdmin(req);
    if (lackoffAdmin) {
      req.userDetails = lackoffAdmin;
      return next();
    }

    const userDetails = await UserDetails.findOne({
      externalUserId: req.user._id
    }).populate('role');

    if (!userDetails) {
      return res.status(403).json({ error: 'User details not found' });
    }

    // super_admin always has access to all modules
    if (userDetails.roleName === 'super_admin') {
      req.userDetails = userDetails;
      return next();
    }

    // Check if role has the required module
    const roleModules = userDetails.role?.modules || [];
    if (roleModules.includes(moduleName)) {
      req.userDetails = userDetails;
      return next();
    }

    res.status(403).json({ error: 'Access denied. You do not have access to this module.' });
  } catch (error) {
    console.error('hasModule error:', error);
    res.status(500).json({ error: 'Authorization check failed' });
  }
};

module.exports = { isAdmin, isSuperAdmin, requireAdmin: isAdmin, hasModule };
