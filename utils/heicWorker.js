// Worker thread: decodes one HEIC/HEIF file to raw RGBA pixels.
//
// Runs off the main thread because libheif (WebAssembly) decodes
// synchronously - a 12MP iPhone photo would otherwise freeze every other
// request on the server for a second or more.
const { parentPort } = require('worker_threads');
const fs = require('fs');
const decode = require('heic-decode');

parentPort.on('message', async ({ id, filePath }) => {
  try {
    const buffer = await fs.promises.readFile(filePath);
    // libheif assembles the tile grid (iPhone photos are 512px tiles) and
    // applies the file's own rotation/mirroring, so the pixels come out
    // the right way up.
    const { width, height, data } = await decode({ buffer });
    const pixels = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    parentPort.postMessage({ id, width, height, pixels }, [pixels.buffer]);
  } catch (error) {
    parentPort.postMessage({ id, error: error?.message || String(error) });
  }
});
