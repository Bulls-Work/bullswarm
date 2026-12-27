import { timerMs } from './run-delegate.js';

function compactDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m${String(remainder).padStart(2, '0')}s` : `${minutes}m`;
}

function compactBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes / (1024 * 1024) * 10) / 10} MB`;
}

export function formatRunHeartbeat({ elapsedMs, events, bytes, idleMs }) {
  return [
    'bullswarm run · active',
    compactDuration(elapsedMs),
    `· ${events} event${events === 1 ? '' : 's'}`,
    `· ${compactBytes(bytes)}`,
    `· activity ${compactDuration(idleMs)} ago`,
  ].join(' ');
}

// A caller may have closed stderr. A line nobody reads must not end the run:
// without a listener the write error is thrown and the verdict is lost.
function toStderr(line) {
  if (!process.stderr.listeners('error').includes(ignore)) process.stderr.on('error', ignore);
  try { process.stderr.write(`${line}\n`); } catch { /* display only */ }
}
function ignore() {}

export function createRunHeartbeat({ intervalSec, write = toStderr, now = Date.now }) {
  const startedAt = now();
  let lastActivityAt = startedAt;
  let bytes = 0;
  let events = 0;
  let timer = null;

  return {
    start() {
      if (timer || intervalSec == null) return;
      timer = setInterval(() => {
        const at = now();
        write(formatRunHeartbeat({
          elapsedMs: at - startedAt,
          events,
          bytes,
          idleMs: at - lastActivityAt,
        }));
      }, timerMs(intervalSec) ?? 1000);
      timer.unref?.();
    },
    activity(observation = {}) {
      bytes += Number(observation.bytes) || 0;
      lastActivityAt = now();
    },
    event() {
      events += 1;
      lastActivityAt = now();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/**
 * What a run says while it waits for a free slot (src/lib/caps.js): one line
 * when the wait begins, one when its worker starts. Without them a waiting run
 * looked like a hanging one (28 Dec: 20 minutes, then stopped by hand); 558 of
 * 3,152 runs waited. Takes the run's events; a run that never waits says nothing.
 */
export function createRunWaitLines({ write = toStderr, now = Date.now } = {}) {
  let since = null;
  let said = null;
  return (event) => {
    const { type, payload = {} } = event ?? {};
    if (type === 'action.queued') {
      since ??= now();
      if (said === payload.kind) return;   // a changed count or limit is no new line
      said = payload.kind;
      const full = payload.kind === 'pool'
        ? (payload.pools ?? []).map((pool) => `${pool.pool} runs ${pool.running} of ${pool.max}`).join(', ')
        : `caller ${payload.group ?? '?'} runs ${payload.running ?? payload.max} of ${payload.max}${payload.ahead ? `, and ${payload.ahead} waiting ahead` : ''}`;
      write(`bullswarm run · waiting for a free slot: ${full} · it starts by itself; --timeout counts from the start of the worker`);
    } else if (type === 'attempt.started' && since !== null) {
      write(`bullswarm run · started after ${compactDuration(now() - since)} of waiting`);
      since = null; said = null;
    }
  };
}
