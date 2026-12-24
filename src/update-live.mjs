// The live view of `runlist update`: every line at once, with a spinner and a
// timer on the one being worked on. The update runs its commands one after
// another and waits for each, which stops this process's own timers, so a worker
// thread draws. It writes to the terminal itself: a worker's process.stdout goes
// through the waiting thread and would show nothing until the end.
import { writeSync } from 'node:fs';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const FRAMES = [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'];
const [STOP, DRAWN] = [0, 1];

export function elapsedText(ms) {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

// One frame. `lines` holds the finished text of each line, or an active line as
// { before, after } with room for the spinner between and the timer at the end.
export function liveFrame(lines, { frame = 0, elapsed = 0, columns = 80, up = 0 } = {}) {
  const fit = text => [...text].slice(0, Math.max(10, columns - 1)).join('');
  const body = lines.map(line => typeof line === 'string' ? line
    : `${line.before}${FRAMES[frame % FRAMES.length]}${line.after}${elapsed >= 1000 ? `  ${elapsedText(elapsed)}` : ''}`);
  return `${up ? `\x1b[${up}A` : ''}${body.map(line => `\r\x1b[2K${fit(line)}\n`).join('')}`;
}

export function startLiveView({ fd = 1, columns = 80 } = {}) {
  const shared = new Int32Array(new SharedArrayBuffer(8));
  let worker;
  try { worker = new Worker(new URL(import.meta.url), { workerData: { shared, fd, columns } }); } catch { return null; }
  worker.on('error', () => {});
  worker.unref();
  return {
    show(lines) { worker.postMessage(lines); },
    // Returns how many lines are on screen, once the worker has stopped drawing.
    stop() {
      Atomics.store(shared, STOP, 1);
      Atomics.notify(shared, STOP);
      Atomics.wait(shared, STOP, 1, 1000);
      return Atomics.load(shared, DRAWN);
    },
  };
}

if (!isMainThread && workerData?.shared) {
  const { shared, fd, columns } = workerData;
  let lines = null, since = Date.now(), frame = 0, key = null;
  const draw = () => {
    if (Atomics.load(shared, STOP) === 1) {
      Atomics.store(shared, STOP, 2);
      Atomics.notify(shared, STOP);
      parentPort.close();
      clearInterval(timer);
      return;
    }
    if (!lines) return;
    try { writeSync(fd, liveFrame(lines, { frame: frame++, elapsed: Date.now() - since, columns, up: Atomics.load(shared, DRAWN) })); } catch { return; }
    Atomics.store(shared, DRAWN, lines.length);
  };
  const timer = setInterval(draw, 100);
  parentPort.on('message', next => {
    // The timer is for the line as a whole, not for each thing it does.
    const active = next.find(line => typeof line !== 'string');
    if (active?.key !== key) { key = active?.key; since = Date.now(); }
    lines = next;
    draw();
  });
}
