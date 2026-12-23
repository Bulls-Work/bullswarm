// The preview of a worker's answer in its out file while the worker runs. It
// is for the pages and for a kernel that dies meanwhile; the final answer
// replaces it (watch.js).
//
// It used to be written whole at every event, and before the first answer it
// was the worker's raw transcript: a worker that reads photos rewrote 32 MB
// up to 25 times in 40 s (2026-12-24). So only the end of a transcript is kept,
// and however many events arrive the file is written at most once per
// LIVE_OUTPUT_MS, and once more at the end.

import { writeFileSync } from 'node:fs';

/** How much of a raw transcript the preview keeps, in characters. */
export const LIVE_OUTPUT_CHARS = 64_000;
/** The shortest time between two writes of the preview, in ms. */
export const LIVE_OUTPUT_MS = 2_000;

/**
 * @param {string|null} file  the out file; null = no preview
 * @param {() => string} read the text to show now; asked only when it is written
 * @returns {{changed: () => void, close: () => void}} close() writes what is still due, then nothing more
 */
export function createLiveOutput(file, read, { everyMs = LIVE_OUTPUT_MS, write = writeFileSync } = {}) {
  let last = null;
  let nextAt = -Infinity;
  let timer = null;
  let closed = false;
  const save = () => {
    clearTimeout(timer);
    timer = null;
    nextAt = performance.now() + everyMs;
    try {
      const text = read();
      if (!text || text === last) return;
      last = text;
      write(file, text);
    } catch { /* the preview is best effort */ }
  };
  return {
    changed() {
      if (!file || closed || timer) return;
      const wait = nextAt - performance.now();
      if (wait <= 0) save();
      else {
        timer = setTimeout(save, wait);
        timer.unref?.();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer) save();
    },
  };
}
