// Changfeng UX 2bafd35 · server/rate-limit.js
// Login throttling: per-IP window, global failure cap, progressive wait.
// In-memory is acceptable: replay protection (persisted) is what must survive restarts.

const IP_WINDOW_MS = 60 * 1000;
const IP_MAX_ATTEMPTS = 8; // attempts per IP per minute
const GLOBAL_WINDOW_MS = 10 * 60 * 1000;
const GLOBAL_MAX_FAILS = 30; // failures across all IPs per 10 min
const MAX_BACKOFF_MS = 15 * 60 * 1000;
const MAX_TRACKED_IPS = 10000;

const perIp = new Map(); // ip -> { attempts: number[], fails: number, blockedUntil: number, last: number }
let globalFails = []; // timestamps

function entry(ip) {
  let e = perIp.get(ip);
  if (!e) {
    if (perIp.size >= MAX_TRACKED_IPS) prune(true);
    e = { attempts: [], fails: 0, blockedUntil: 0, last: Date.now() };
    perIp.set(ip, e);
  }
  return e;
}

function prune(force = false) {
  const now = Date.now();
  for (const [ip, e] of perIp) {
    if (e.blockedUntil > now) continue;
    if (force || now - e.last > MAX_BACKOFF_MS) perIp.delete(ip);
  }
}

// Returns { allowed: true } or { allowed: false, retryAfter: seconds }.
export function checkLogin(ip) {
  const now = Date.now();
  globalFails = globalFails.filter((t) => now - t < GLOBAL_WINDOW_MS);
  if (globalFails.length >= GLOBAL_MAX_FAILS) {
    const wait = globalFails[0] + GLOBAL_WINDOW_MS - now;
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(wait / 1000)) };
  }
  const e = entry(ip);
  if (e.blockedUntil > now) {
    return { allowed: false, retryAfter: Math.ceil((e.blockedUntil - now) / 1000) };
  }
  e.attempts = e.attempts.filter((t) => now - t < IP_WINDOW_MS);
  if (e.attempts.length >= IP_MAX_ATTEMPTS) {
    const wait = e.attempts[0] + IP_WINDOW_MS - now;
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(wait / 1000)) };
  }
  e.attempts.push(now);
  e.last = now;
  return { allowed: true };
}

// Progressive wait: 1s, 2s, 4s ... capped at 15 min.
export function recordFailure(ip) {
  const now = Date.now();
  globalFails.push(now);
  const e = entry(ip);
  e.fails += 1;
  e.last = now;
  e.blockedUntil = now + Math.min(2 ** (e.fails - 1) * 1000, MAX_BACKOFF_MS);
}

export function recordSuccess(ip) {
  const e = perIp.get(ip);
  if (e) { e.fails = 0; e.blockedUntil = 0; }
}

setInterval(() => prune(false), 60 * 1000).unref();
