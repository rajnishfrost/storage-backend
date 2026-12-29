// HEIC/HEIF decoding for thumbnails and previews.
//
// sharp's bundled libvips cannot decode HEVC-compressed HEIC ("bad seek",
// "compression format has not been built in"), and the bundled ffmpeg only
// returns the first 512x512 tile of an iPhone photo's grid. libheif (via
// heic-decode) reads the whole image, so .heic/.heif files go through it.
const path = require('path');
const { Worker } = require('worker_threads');

const HEIC_EXTENSIONS = new Set(['.heic', '.heif']);
const isHeic = (filePath) => HEIC_EXTENSIONS.has(path.extname(String(filePath)).toLowerCase());

const POOL_SIZE = 2;
const DECODE_TIMEOUT_MS = 60000;

const workers = [];
const waiting = [];
let nextId = 1;

function makeWorker() {
  const w = new Worker(path.join(__dirname, 'heicWorker.js'));
  const slot = { worker: w, busy: false, job: null };
  w.on('message', (msg) => {
    const job = slot.job;
    if (!job || msg.id !== job.id) return;
    clearTimeout(job.timer);
    slot.job = null;
    slot.busy = false;
    if (msg.error) job.reject(new Error(msg.error));
    else job.resolve({ width: msg.width, height: msg.height, pixels: Buffer.from(msg.pixels) });
    pump();
  });
  const fail = (err) => {
    // A crashed worker is replaced; its job fails instead of hanging.
    const job = slot.job;
    workers.splice(workers.indexOf(slot), 1);
    if (job) {
      clearTimeout(job.timer);
      job.reject(err instanceof Error ? err : new Error(`HEIC worker exited (${err})`));
    }
    pump();
  };
  w.on('error', fail);
  w.on('exit', (code) => code !== 0 && workers.includes(slot) && fail(code));
  w.unref(); // never keep the process alive just for an idle worker
  workers.push(slot);
  return slot;
}

function pump() {
  while (waiting.length) {
    let slot = workers.find((s) => !s.busy);
    if (!slot && workers.length < POOL_SIZE) slot = makeWorker();
    if (!slot) return;
    const job = waiting.shift();
    slot.busy = true;
    slot.job = job;
    job.timer = setTimeout(() => {
      // Stuck decode: kill the worker (it is replaced on the next job).
      job.reject(new Error('HEIC decode timed out'));
      slot.job = null;
      workers.splice(workers.indexOf(slot), 1);
      slot.worker.terminate().catch(() => {});
      pump();
    }, DECODE_TIMEOUT_MS);
    slot.worker.postMessage({ id: job.id, filePath: job.filePath });
  }
}

/** Decode a HEIC/HEIF file to { width, height, pixels } (RGBA, 4 channels). */
const decodeHeic = (filePath) =>
  new Promise((resolve, reject) => {
    waiting.push({ id: nextId++, filePath, resolve, reject });
    pump();
  });

module.exports = { isHeic, decodeHeic };
