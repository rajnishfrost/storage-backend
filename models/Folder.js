const mongoose = require('mongoose');

const folderSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  parent: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Folder',
    default: null // null means root folder
  },
  path: {
    type: String,
    required: true
  },
  // ---- Trash ----
  // Set on the item the user deleted AND on everything inside it, so every
  // normal listing can simply filter on trashedAt: null.
  trashedAt: {
    type: Date,
    default: null
  },
  // True only on the item the user actually deleted (what the Trash page lists).
  trashRoot: {
    type: Boolean,
    default: false
  },
  // Where to put it back on restore (folder id; null = root).
  restoreParent: {
    type: mongoose.Schema.Types.ObjectId,
    default: null
  },
}, {
  timestamps: true
});

// Index for faster queries
folderSchema.index({ owner: 1, parent: 1 });
folderSchema.index({ owner: 1, trashRoot: 1 });
folderSchema.index({ trashRoot: 1, trashedAt: 1 });

module.exports = mongoose.model('Folder', folderSchema);
