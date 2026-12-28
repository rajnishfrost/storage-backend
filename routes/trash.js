const express = require('express');
const router = express.Router();
const validateExternalToken = require('../middleware/validateExternalToken');
const { trashItems, restoreItems, deleteForever, listTrash, emptyTrash } = require('../utils/trash');

const idsFrom = (body = {}) => ({
  fileIds: Array.isArray(body.fileIds) ? body.fileIds : [],
  folderIds: Array.isArray(body.folderIds) ? body.folderIds : [],
});

const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (error) {
    console.error('Trash error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Server error' });
  }
};

// What's in Trash
router.get('/', validateExternalToken, handle((req) => listTrash(req.user._id)));

// Move to Trash: { fileIds, folderIds }
router.post('/', validateExternalToken, handle(async (req) => {
  const count = await trashItems(req.user._id, idsFrom(req.body));
  return { message: `${count} item(s) moved to Trash`, count };
}));

// Restore from Trash: { fileIds, folderIds }
router.post('/restore', validateExternalToken, handle(async (req) => {
  const count = await restoreItems(req.user._id, idsFrom(req.body));
  return { message: `${count} item(s) restored`, count };
}));

// Delete forever: { fileIds, folderIds } (only items already in Trash)
router.post('/delete', validateExternalToken, handle(async (req) => {
  const count = await deleteForever(req.user._id, idsFrom(req.body));
  return { message: `${count} item(s) deleted forever`, count };
}));

// Empty Trash
router.post('/empty', validateExternalToken, handle(async (req) => {
  const count = await emptyTrash(req.user._id);
  return { message: `Trash emptied (${count} item(s))`, count };
}));

module.exports = router;
