// Admin: every share in Storage - who shared what, with whom, since when -
// and taking access away. Used by lackoff.com/admin -> Storage -> Shares.
//
// Revoking does not delete the share: it is switched off and stamped
// (revokedAt / revokedByEmail), so the list stays a record of who had access,
// and an admin can restore it. Every access check already requires
// isActive: true, so a revoked share opens nothing.
const express = require('express');
const mongoose = require('mongoose');
const Share = require('../models/Share');
const validateExternalToken = require('../middleware/validateExternalToken');
const { hasModule } = require('../middleware/auth');

const router = express.Router();
router.use(validateExternalToken, hasModule('user-management'));

const PAGE_SIZE = 30;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const statusQuery = (status) => {
  if (status === 'revoked') return { revokedAt: { $ne: null } };
  if (status === 'paused') return { pausedByTrash: true };
  if (status === 'all') return {};
  return { isActive: true };
};

const statusOf = (s) => {
  if (s.isActive) return s.expiresAt && s.expiresAt < new Date() ? 'expired' : 'active';
  if (s.revokedAt) return 'revoked';
  if (s.pausedByTrash) return 'paused';
  return 'inactive';
};

const toRow = (s, me) => ({
  _id: s._id,
  itemType: s.itemType,
  itemName: s.itemName || '(no name)',
  itemPath: s.itemPath || null,
  shareType: s.shareType,
  sharedBy: { id: s.sharedBy, name: s.sharedByName, email: s.sharedByEmail },
  mine: String(s.sharedBy) === String(me),
  sharedWith: (s.sharedWith || []).map((w) => ({ email: w.email, accessType: w.accessType })),
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
  expiresAt: s.expiresAt,
  status: statusOf(s),
  revokedAt: s.revokedAt || null,
  revokedByEmail: s.revokedByEmail || '',
});

// GET /api/admin/shares?status=active|revoked|paused|all&by=all|me|<email>&type=all|folder|file&q=&page=1
router.get('/', async (req, res) => {
  try {
    const { status = 'active', by = 'all', type = 'all', q = '' } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const filter = { ...statusQuery(status) };
    if (by === 'me') filter.sharedBy = String(req.user._id);
    else if (by && by !== 'all') filter.sharedByEmail = new RegExp(`^${escapeRe(String(by))}$`, 'i');
    if (type === 'folder') filter.itemType = { $in: ['folder', 'system-folder'] };
    else if (type === 'file') filter.itemType = { $in: ['file', 'system-file'] };
    const text = String(q).trim();
    if (text) {
      const re = new RegExp(escapeRe(text), 'i');
      filter.$or = [{ itemName: re }, { itemPath: re }, { sharedByEmail: re }, { sharedByName: re }, { 'sharedWith.email': re }];
    }

    const [total, shares, sharers, counts] = await Promise.all([
      Share.countDocuments(filter),
      Share.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .lean(),
      // Everyone who has shared anything, for the "Shared by" filter.
      Share.aggregate([
        { $group: { _id: { $toLower: '$sharedByEmail' }, name: { $last: '$sharedByName' }, count: { $sum: 1 }, active: { $sum: { $cond: ['$isActive', 1, 0] } } } },
        { $sort: { count: -1 } },
      ]),
      Share.aggregate([
        {
          $group: {
            _id: null,
            all: { $sum: 1 },
            active: { $sum: { $cond: ['$isActive', 1, 0] } },
            revoked: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$revokedAt', null] }, null] }, 1, 0] } },
            paused: { $sum: { $cond: ['$pausedByTrash', 1, 0] } },
            mine: { $sum: { $cond: [{ $eq: ['$sharedBy', String(req.user._id)] }, 1, 0] } },
          },
        },
      ]),
    ]);

    res.json({
      shares: shares.map((s) => toRow(s, req.user._id)),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
      pageSize: PAGE_SIZE,
      sharers: sharers.filter((s) => s._id).map((s) => ({ email: s._id, name: s.name, count: s.count, active: s.active })),
      counts: counts[0] || { all: 0, active: 0, revoked: 0, paused: 0, mine: 0 },
      me: { id: req.user._id, email: req.user.email },
    });
  } catch (error) {
    console.error('Admin shares list error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

const loadShare = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.shareId)) {
    res.status(404).json({ error: 'Share not found' });
    return null;
  }
  const share = await Share.findById(req.params.shareId);
  if (!share) res.status(404).json({ error: 'Share not found' });
  return share;
};

const revoke = (share, req) => {
  share.isActive = false;
  share.revokedAt = new Date();
  share.revokedByEmail = req.user.email || '';
};

// POST /api/admin/shares/:shareId/revoke - nobody can open it any more
router.post('/:shareId/revoke', async (req, res) => {
  try {
    const share = await loadShare(req, res);
    if (!share) return;
    revoke(share, req);
    await share.save();
    console.log(`[admin] ${req.user.email} revoked share "${share.itemName}" (${share._id}) by ${share.sharedByEmail}`);
    res.json(toRow(share.toObject(), req.user._id));
  } catch (error) {
    console.error('Admin revoke share error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/admin/shares/:shareId/restore - undo a revoke
router.post('/:shareId/restore', async (req, res) => {
  try {
    const share = await loadShare(req, res);
    if (!share) return;
    if (!share.revokedAt) return res.status(400).json({ error: 'This share was not revoked' });
    if (share.shareType === 'private' && !share.sharedWith.length) {
      return res.status(400).json({ error: 'Nobody is left on this share to restore it for' });
    }
    share.isActive = true;
    share.revokedAt = null;
    share.revokedByEmail = '';
    await share.save();
    console.log(`[admin] ${req.user.email} restored share "${share.itemName}" (${share._id})`);
    res.json(toRow(share.toObject(), req.user._id));
  } catch (error) {
    console.error('Admin restore share error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/admin/shares/:shareId/remove-user { email } - take one person off.
// The last person removed revokes the whole share.
router.post('/:shareId/remove-user', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Email is required' });
    const share = await loadShare(req, res);
    if (!share) return;
    const before = share.sharedWith.length;
    share.sharedWith = share.sharedWith.filter((w) => w.email.toLowerCase() !== email);
    if (share.sharedWith.length === before) return res.status(404).json({ error: `${email} is not on this share` });
    if (!share.sharedWith.length && share.shareType === 'private') revoke(share, req);
    await share.save();
    console.log(`[admin] ${req.user.email} removed ${email} from share "${share.itemName}" (${share._id})`);
    res.json(toRow(share.toObject(), req.user._id));
  } catch (error) {
    console.error('Admin remove user from share error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
