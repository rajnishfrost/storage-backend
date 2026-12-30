// Background media work, so browsing and playback feel instant:
//
//  1. Thumbnails/previews made ahead of time. Walks every shared server folder
//     (and uploaded files) and builds whatever is missing - one at a time and
//     only while nobody is waiting on a thumbnail, so people always go first.
//  2. Playback copies of videos (360p H.264, see videoVariants.js). The
//     originals are mostly 4K HEVC: too big for a home uplink and refused
//     outright by Chrome on Linux, Firefox and many Android browsers. One
//     conversion at a time, at the lowest CPU priority. A video someone tries
//     to play jumps the queue.
//
// None of it runs while someone is using the app (utils/activity.js): the
// laptop is old and a conversion would make pages hang. Work starts after a
// couple of quiet minutes, and a conversion in progress is paused the moment
// a request comes in and picks up where it was once things are quiet again.
// Thumbnails someone is looking at right now are still made on request.
//
// Nothing here is saved between restarts: a rescan just skips what exists.
const fs = require('fs-extra');
const path = require('path');
const Share = require('../models/Share');
const File = require('../models/File');
const { getOrCreateDerivative, getThumbnailPath, getPreviewPath, isIdle } = require('./thumbnails');
const { hasVideo360, generateVideo360, pauseConversion, resumeConversion } = require('./videoVariants');
const { isQuiet, waitForQuiet } = require('./activity');
const { mediaKind, systemMediaRef } = require('./systemMedia');
const { isHeic } = require('./heic');

const RESCAN_MS = 30 * 60 * 1000;
const START_DELAY_MS = 20 * 1000;
const IDLE_POLL_MS = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const status = {
  scanning: false,
  lastScanAt: null,
  files: 0,
  thumbsMade: 0,
  thumbsPending: 0,
  videosTotal: 0,
  videosReady: 0,
  videosConverting: null,
  videoQueue: 0,
  failed: 0,
};

// Files that failed once are not retried until the next restart.
const failed = new Set();

// ---------- Finding media ----------

/** Every image/video under a folder, as { _id, path, fileType, mtimeMs }. Skips dotfiles and symlinks. */
async function walk(root, out) {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
    const full = path.join(root, e.name);
    if (e.isDirectory()) await walk(full, out);
    else if (e.isFile() && mediaKind(e.name)) {
      try {
        const st = await fs.stat(full);
        out.push({ ...systemMediaRef(full, st), mtimeMs: st.mtimeMs });
      } catch {
        /* vanished mid-scan */
      }
    }
  }
}

async function collectMedia() {
  const shares = await Share.find({ isActive: true, itemType: { $in: ['system-folder', 'system-file'] } })
    .select('itemPath itemType')
    .lean();

  const seen = new Map();
  for (const s of shares) {
    if (!s.itemPath) continue;
    const found = [];
    if (s.itemType === 'system-folder') await walk(s.itemPath, found);
    else if (mediaKind(s.itemPath)) {
      try {
        const st = await fs.stat(s.itemPath);
        found.push({ ...systemMediaRef(s.itemPath, st), mtimeMs: st.mtimeMs });
      } catch {
        /* gone */
      }
    }
    // The same folder can be shared more than once.
    for (const f of found) seen.set(f._id, f);
  }

  const uploads = await File.find({ trashedAt: null, fileType: { $in: ['image', 'video'] } })
    .select('_id path fileType originalName createdAt')
    .lean();
  for (const f of uploads) {
    seen.set(String(f._id), { _id: String(f._id), path: f.path, fileType: f.fileType, originalName: f.originalName, mtimeMs: +f.createdAt });
  }

  // Newest first: recent photos and videos are the ones people open.
  return [...seen.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// ---------- 1. Thumbnails ahead of time ----------

const needsThumb = async (f) => !(await fs.pathExists(getThumbnailPath(f._id)));
// Previews matter for photos only (videos play the file itself). HEIC builds
// both from one decode, so its thumb covers it.
const needsPreview = async (f) =>
  f.fileType === 'image' && !isHeic(f.path) && !(await fs.pathExists(getPreviewPath(f._id)));

// Two queues: new shares first, then the general backlog from the scans.
const thumbPriority = [];
let thumbBacklog = [];
let thumbRunning = false;

const needsWork = async (f) => !failed.has(f._id) && ((await needsThumb(f)) || (await needsPreview(f)));

async function thumbLoop() {
  if (thumbRunning) return;
  thumbRunning = true;
  try {
    for (;;) {
      const f = thumbPriority.shift() || thumbBacklog.shift();
      if (!f) break;
      status.thumbsPending = thumbPriority.length + thumbBacklog.length;
      if (!(await needsWork(f))) continue;
      // People first: nobody using the app, and nobody waiting on a thumbnail.
      while (!isQuiet() || !isIdle()) await sleep(isQuiet() ? IDLE_POLL_MS : 5000);
      try {
        if (await needsThumb(f)) {
          const ok = await getOrCreateDerivative(f, 'thumb');
          if (!ok) throw new Error('no thumbnail');
        }
        if (await needsPreview(f)) await getOrCreateDerivative(f, 'preview');
        status.thumbsMade++;
      } catch {
        failed.add(f._id);
        status.failed++;
      }
    }
  } finally {
    status.thumbsPending = 0;
    thumbRunning = false;
  }
}

async function warmThumbnails(media, { priority = false } = {}) {
  const todo = [];
  for (const f of media) if (await needsWork(f)) todo.push(f);
  if (priority) thumbPriority.push(...todo);
  else thumbBacklog = todo; // a fresh scan replaces the old backlog
  status.thumbsPending = thumbPriority.length + thumbBacklog.length;
  if (todo.length) console.log(`[media] ${todo.length} thumbnails/previews to make${priority ? ' (new share, first in line)' : ' in the background'}`);
  thumbLoop();
}

// ---------- 2. Video playback copies ----------

// Three tiers, served in order:
//   urgent  - someone is trying to play it right now
//   soon    - inside a share that was just created
//   backlog - everything else, newest first
const tiers = { urgent: [], soon: [], backlog: [] };
const tierOf = new Map(); // id -> tier name
const RANK = { urgent: 0, soon: 1, backlog: 2 };
let converting = false;

const queueLength = () => tiers.urgent.length + tiers.soon.length + tiers.backlog.length;

function enqueueVideo(ref, tier = 'backlog') {
  if (!ref || ref.fileType !== 'video' || failed.has(ref._id)) return;
  const current = tierOf.get(ref._id);
  if (current) {
    if (RANK[tier] >= RANK[current]) return; // already waiting at least as high
    const list = tiers[current];
    const i = list.findIndex((v) => v._id === ref._id);
    if (i !== -1) list.splice(i, 1);
  }
  tierOf.set(ref._id, tier);
  if (tier === 'urgent') tiers.urgent.unshift(ref);
  else tiers[tier].push(ref);
  status.videoQueue = queueLength();
  pumpVideos();
}

async function pumpVideos() {
  if (converting) return;
  converting = true;
  try {
    for (;;) {
      const ref = tiers.urgent.shift() || tiers.soon.shift() || tiers.backlog.shift();
      if (!ref) break;
      tierOf.delete(ref._id);
      status.videoQueue = queueLength();
      if (await hasVideo360(ref._id)) continue;
      await waitForQuiet();
      status.videosConverting = path.basename(ref.originalName || ref.path);
      const started = Date.now();
      const out = await generateVideo360(ref);
      if (out) {
        status.videosReady++;
        console.log(`[media] video ready (${Math.round((Date.now() - started) / 1000)}s): ${status.videosConverting} - ${queueLength()} left`);
      } else {
        failed.add(ref._id);
        status.failed++;
      }
    }
  } finally {
    status.videosConverting = null;
    converting = false;
  }
}

/**
 * Called when someone plays a video: true if the playback copy is ready.
 * If not, it is moved to the very front of the queue.
 */
async function playbackCopyReady(ref) {
  if (await hasVideo360(ref._id)) return true;
  enqueueVideo(ref, 'urgent');
  return false;
}

// ---------- New shares: prepare right away ----------

/** Every image/video a share covers (server folder/file, or uploaded file/folder). */
async function mediaInShare(share) {
  const out = [];
  if (share.itemType === 'system-folder' && share.itemPath) await walk(share.itemPath, out);
  else if (share.itemType === 'system-file' && share.itemPath && mediaKind(share.itemPath)) {
    try {
      const st = await fs.stat(share.itemPath);
      out.push({ ...systemMediaRef(share.itemPath, st), mtimeMs: st.mtimeMs });
    } catch {
      /* gone */
    }
  } else if (share.itemType === 'file' || share.itemType === 'folder') {
    let folderIds = [];
    if (share.itemType === 'folder') {
      // The folder and everything below it.
      const Folder = require('../models/Folder');
      let frontier = [share.itemId];
      while (frontier.length && folderIds.length < 5000) {
        folderIds.push(...frontier);
        frontier = (await Folder.find({ parent: { $in: frontier }, trashedAt: null }).select('_id').lean()).map((f) => f._id);
      }
    }
    const query = share.itemType === 'file' ? { _id: share.itemId } : { folder: { $in: folderIds } };
    const files = await File.find({ ...query, trashedAt: null, fileType: { $in: ['image', 'video'] } })
      .select('_id path fileType originalName createdAt')
      .lean();
    for (const f of files) {
      out.push({ _id: String(f._id), path: f.path, fileType: f.fileType, originalName: f.originalName, mtimeMs: +f.createdAt });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Call after a share is created or gets new people: its thumbnails start now
 * and its videos go ahead of the general backlog (still behind any video
 * someone is playing at that moment). Never throws.
 */
async function prepareShare(share) {
  if (!started || !share) return;
  try {
    const media = await mediaInShare(share);
    if (!media.length) return;
    let queuedVideos = 0;
    for (const v of media) {
      if (v.fileType === 'video' && !(await hasVideo360(v._id))) {
        enqueueVideo(v, 'soon');
        queuedVideos++;
      }
    }
    console.log(`[media] new share "${share.itemName}": ${media.length} photos/videos, ${queuedVideos} videos moved ahead`);
    await warmThumbnails(media, { priority: true });
  } catch (error) {
    console.error('[media] preparing share failed:', error.message);
  }
}

// ---------- Scan loop ----------

async function scan() {
  if (status.scanning) return;
  status.scanning = true;
  try {
    // Walking every shared folder reads the whole disk: not while it is in use.
    await waitForQuiet();
    const media = await collectMedia();
    status.files = media.length;
    status.lastScanAt = new Date();

    const videos = media.filter((m) => m.fileType === 'video');
    let ready = 0;
    for (const v of videos) {
      if (await hasVideo360(v._id)) ready++;
      else enqueueVideo(v, 'backlog');
    }
    status.videosTotal = videos.length;
    status.videosReady = ready;
    console.log(`[media] scan: ${media.length} photos/videos, ${ready}/${videos.length} videos have a playback copy`);

    await warmThumbnails(media);
  } catch (error) {
    console.error('[media] scan failed:', error.message);
  } finally {
    status.scanning = false;
  }
}

let started = false;
function startMediaJobs() {
  if (started || process.env.MEDIA_JOBS === 'off') return;
  started = true;
  setTimeout(() => {
    scan();
    setInterval(scan, RESCAN_MS).unref();
  }, START_DELAY_MS).unref();
  // Pause a running conversion as soon as someone uses the app; resume it
  // once it has been quiet for a while.
  setInterval(() => {
    if (!isQuiet()) {
      if (pauseConversion()) console.log('[media] someone is using the app - video conversion paused');
    } else if (resumeConversion()) console.log('[media] app quiet - video conversion resumed');
  }, 1000).unref();
}

const mediaStatus = () => ({ ...status, paused: !isQuiet() });

module.exports = { startMediaJobs, playbackCopyReady, prepareShare, mediaStatus };
