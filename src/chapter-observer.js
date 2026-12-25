/** ST-Persistent-Memory v0.1.60: 章节协作后台观察与唤醒调度（实验，默认关闭）. */
// ST 1.19 has no reliable post-save event for late preset metadata writes.
// Timers only schedule checks; inspectChapter is the persistence gate.
const WATCH_MS = 5 * 60 * 1000;
const BASE_MS = 500;
const MAX_IDLE_MS = 3000;
const MAX_PENDING_MS = 15000;
const terminal = new Set(['off', 'done', 'known', 'paused']);

// Background polling should never be the sole reason a Node host stays alive.
// Browser and injected clock handles can be plain numbers.
function schedule(setTimer, fn, delay) {
    const timer = setTimer(fn, delay);
    timer?.unref?.();
    return timer;
}

export function createChapterObserver({
    inspect, valid, busy, warn = () => {},
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
    let active;
    function stop(expected = active) {
        if (!expected || active !== expected) return;
        clearTimer(expected.timer);
        active = undefined;
    }

    function start(job, { resume = false } = {}) {
        if (active?.key === job.key && active?.resume === resume) return;
        stop();
        const run = active = { ...job, resume, deadline: now() + WATCH_MS, delay: BASE_MS, saveRetried: false };
        const current = () => active === run && valid(run);
        const next = delay => { run.timer = schedule(setTimer, tick, delay); };
        async function tick() {
            if (!current() || now() >= run.deadline) {
                if (current() && run.last && run.last !== 'idle') warn('watch-expired:' + run.last);
                stop(run);
                return;
            }
            let status;
            try {
                status = busy() ? 'busy' : await inspect(run);
            } catch {
                status = 'unavailable';
            }
            if (!current()) { stop(run); return; }
            run.last = status;
            if (terminal.has(status) || (run.resume && ['idle', 'baseline'].includes(status))) {
                if (status === 'paused') warn(status);
                stop(run);
                return;
            }
            if (['retry', 'pending-save', 'unavailable'].includes(status) && status !== run.previous) warn(status);
            const limit = ['idle', 'baseline', 'busy', 'changed'].includes(status) ? MAX_IDLE_MS : MAX_PENDING_MS;
            run.delay = status === run.previous ? Math.min(run.delay * 2, limit) : BASE_MS;
            run.previous = status;
            next(Math.min(run.delay, Math.max(0, run.deadline - now())));
        }
        next(resume ? 0 : BASE_MS);
    }

    return { start, stop };
}
/** Observe only in-memory identity. A changed tail enrolls the ordinary, bounded
 * readback watcher, including when no MESSAGE_RECEIVED event happened. */
export function createChapterWake({
    sample, wake, setTimer = setTimeout, clearTimer = clearTimeout, interval = 2000,
}) {
    let previous = null;
    let timer;
    let running = false;
    function tick() {
        if (!running) return;
        timer = undefined;
        try {
            const current = sample();
            const before = previous;
            previous = current && { scope: current.scope, tail: current.tail };
            if (current?.tail && (current.scope !== before?.scope || current.tail !== before?.tail)) {
                wake(current);
            }
        } catch { /* Context not ready; sample again without changing saved state. */ }
        finally {
            if (running) timer = schedule(setTimer, tick, interval);
        }
    }
    return {
        start() { if (!running) { running = true; tick(); } },
        stop() {
            running = false;
            if (timer !== undefined) clearTimer(timer);
            timer = undefined;
            previous = null;
        },
    };
}
