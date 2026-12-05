// PromptUps local server: static files + SSE event bus + session stats.
// Zero dependencies. Hooks POST to /promptups/start and /promptups/stop;
// the browser listens on /events and does all pose detection itself.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
// Made absolute once, here. `init` writes the token path into the hook commands,
// and Claude Code runs those from whatever folder you are working in.
const DATA_DIR = path.resolve(process.env.PROMPTUPS_DATA_DIR || path.join(os.homedir(), ".promptups"));
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
// Exported so the CLI can bake the resolved path into the hook commands, and so
// the tests can read what the server actually minted.
export const TOKEN_FILE = path.join(DATA_DIR, "token");

// Reject a body before it can be buffered. A session record is a handful of
// fields; anything approaching this is either a bug or someone filling the disk.
const MAX_BODY_BYTES = 64 * 1024;
// Sanity bounds for a single session record. Not security-critical on their own —
// the token is the boundary — but they keep one bad request from poisoning the
// all-time stats, which are just a sum over this file.
const MAX_EXERCISE_LEN = 64;
const MAX_REPS = 10_000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const clients = new Set();
let state = { thinking: false, startedAt: null, reason: null };

function broadcast(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    try {
      res.write(line);
    } catch {
      clients.delete(res); // a stale client must not break the others
    }
  }
}

function readSessions() {
  try {
    return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
  } catch {
    return [];
  }
}

function writeSessions(sessions) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
}

function aggregateStats() {
  const sessions = readSessions();
  const today = new Date().toDateString();
  let totalReps = 0;
  let todayReps = 0;
  let bestSet = 0;
  for (const s of sessions) {
    const reps = Number(s.reps) || 0;
    totalReps += reps;
    bestSet = Math.max(bestSet, reps);
    if (new Date(s.endedAt).toDateString() === today) todayReps += reps;
  }
  return { totalReps, todayReps, bestSet, sessions: sessions.length };
}

function sendJson(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function serveStatic(req, res, urlPath, token) {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "forbidden" });
  fs.readFile(filePath, (err, buf) => {
    if (err) return sendJson(res, 404, { error: "not found" });
    const type = MIME[path.extname(filePath)] || "application/octet-stream";
    // The page needs the token to call its own API. It is injected here rather
    // than served from an endpoint, because any endpoint that hands out the
    // token would have to be unauthenticated to be useful — which would hand it
    // to the attacker too. A cross-origin page cannot read this HTML, so being
    // served it is itself the proof of local access.
    if (filePath === path.join(PUBLIC_DIR, "index.html") && token) {
      const html = buf
        .toString("utf8")
        .replace("</head>", `  <meta name="promptups-token" content="${token}" />\n</head>`);
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      return res.end(html);
    }
    res.writeHead(200, { "content-type": type });
    res.end(buf);
  });
}

// Resolves { ok: true, body } or { ok: false, reason }. The cap is enforced
// while reading: past the limit nothing further is kept, so memory stays bounded
// no matter how much the caller sends.
function readBody(req) {
  return new Promise((resolve) => {
    // Chunks stay as Buffers and are decoded once at the end. Decoding each
    // chunk on its own breaks a multi-byte character that is split across two.
    let chunks = [];
    let bytes = 0;
    let done = false;
    let tooLarge = false;
    req.on("data", (c) => {
      if (done) return;
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES) {
        // Stop accumulating, but keep draining. Destroying the socket here
        // would reset the connection before the 413 could be written, and the
        // caller would see a network error instead of the reason it was
        // refused. Memory stays bounded either way: nothing more is kept.
        tooLarge = true;
        chunks = [];
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      if (tooLarge) return resolve({ ok: false, reason: "too_large" });
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        // A JSON body can be a string, number or array and still parse. Only an
        // object can carry the fields this endpoint reads.
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          return resolve({ ok: false, reason: "bad_json" });
        }
        resolve({ ok: true, body });
      } catch {
        resolve({ ok: false, reason: "bad_json" });
      }
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      resolve({ ok: false, reason: "bad_json" });
    });
  });
}

// The server binds to 127.0.0.1, but a page on another site can still reach it:
// the browser sends cross-site requests without asking first, and a DNS
// rebinding attack makes the attacker's own hostname resolve here. Two checks
// close both. They run before the token check below.

// DNS rebinding: the request reaches us, but the Host header still names the
// attacker's domain. Only our own two spellings are accepted. This also keeps
// the token out of a rebound page: index.html is refused before it is served.
function hostAllowed(req, port) {
  const host = req.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

// A browser labels every request with Sec-Fetch-Site and sends Origin on
// cross-origin ones; curl sends neither. So a missing header is the hook, and a
// present one has to say the request came from our own page.
function crossSite(req, port) {
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = req.headers.origin;
  return Boolean(origin) && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`;
}

// Everything that changes state, spends the Claude quota, or returns data.
// Static files stay open so a link to the app from another page still loads it.
function isEndpoint(pathname) {
  return pathname.startsWith("/promptups/") || pathname.startsWith("/api/") || pathname === "/events";
}

// ---------------------------------------------------------------------------
// Capability token.
//
// The two checks above stop a web page in a current browser. The token is a
// second lock: an old browser sends neither header on a plain GET, and a fault
// in either check would otherwise leave nothing. It is not a lock against
// another program on this machine, which can read the token from index.html.
//
// One server per data dir: every start writes a new token to TOKEN_FILE, and
// the hooks read that file. A second server on the same PROMPTUPS_DATA_DIR
// takes the hooks away from the first. Give each its own data dir.
// ---------------------------------------------------------------------------

function writeTokenFile(token) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  // `mode` above only applies when the file is created. An existing file keeps
  // its old permissions, so narrow them explicitly every time.
  fs.chmodSync(TOKEN_FILE, 0o600);
}

function tokenMatches(supplied, token) {
  if (typeof supplied !== "string" || !token) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  // timingSafeEqual throws on a length mismatch, so the lengths are compared
  // first. Length is not a secret; the value is.
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function bearer(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : null;
}

// Hooks written by an older `init` carry no token. They also end in `|| true`
// and time out after a second, so they fail silently — sets would just stop
// counting with nothing to see. Say it once, in the terminal running the server.
let warnedStaleHook = false;
function warnStaleHook(pathname) {
  if (warnedStaleHook) return;
  warnedStaleHook = true;
  console.error(
    `\npromptups: a request to ${pathname} arrived with no token.\n` +
      "  If your sets stopped counting, your Claude Code hooks predate authentication.\n" +
      "  Fix: run `promptups init` again to rewrite them.\n"
  );
}

// Returns true when the request may proceed; otherwise it has already answered.
// The Host and cross-site checks have already run by the time this is called.
function authorize(req, res, token, pathname) {
  const supplied = bearer(req);
  if (supplied === null) warnStaleHook(pathname);
  if (!tokenMatches(supplied, token)) {
    sendJson(res, 401, { error: "unauthorized" });
    return false;
  }
  return true;
}

export function startServer(port) {
  // Held by this server only, so a second startServer() in one process cannot
  // change what this one accepts.
  const token = crypto.randomBytes(32).toString("hex"); // 256 bits

  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      console.error("promptups: request failed:", err);
      if (!res.headersSent) return sendJson(res, 500, { error: "internal error" });
      res.end();
    }
  });

  async function handle(req, res) {
    // The port actually bound, which is not `port` when the caller passed 0.
    const boundPort = server.address()?.port ?? port;
    const url = new URL(req.url, `http://127.0.0.1:${boundPort}`);

    if (!hostAllowed(req, boundPort)) return sendJson(res, 403, { error: "forbidden host" });
    if (isEndpoint(url.pathname) && crossSite(req, boundPort)) {
      return sendJson(res, 403, { error: "forbidden origin" });
    }

    // Event bus: the hooks hit these. POST only — when GET was allowed, a bare
    // <img src> on any page fired them, and an image load is not something CORS
    // ever prevented.
    if (url.pathname === "/promptups/start" || url.pathname === "/promptups/stop") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (!authorize(req, res, token, url.pathname)) return;

      if (url.pathname === "/promptups/start") {
        state = { thinking: true, startedAt: Date.now(), reason: null };
        broadcast({ type: "start", at: state.startedAt });
      } else {
        const reason = url.searchParams.get("reason") || "done";
        state = { thinking: false, startedAt: null, reason };
        broadcast({ type: "stop", reason, at: Date.now() });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "hello", ...state })}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      res.on("error", () => clients.delete(res));
      return;
    }

    if (url.pathname === "/api/state") return sendJson(res, 200, state);
    if (url.pathname === "/api/stats") return sendJson(res, 200, aggregateStats());

    // Optional AI coach: one Haiku one-liner per set, via the local `claude` CLI.
    // Off by default; enable with `promptups start --ai-coach`. The browser
    // falls back to canned coach lines when this returns { quip: null }.
    if (url.pathname === "/api/quip") {
      if (process.env.PROMPTUPS_AI_COACH !== "1") return sendJson(res, 200, { quip: null });
      // Authorized even though it changes no local state: it spends the user's
      // Claude quota and puts caller-supplied text into a prompt sent upstream.
      if (!authorize(req, res, token, url.pathname)) return;
      const reps = url.searchParams.get("reps") || "0";
      const exercise = url.searchParams.get("exercise") || "squats";
      const moment = url.searchParams.get("moment") || "done";
      const prompt =
        `You are a gym coach for a programmer who exercises while their AI finishes coding. ` +
        `Moment: ${moment}. They just did ${reps} ${exercise}. ` +
        `Reply with ONE spoken line under 15 words. Funny, specific, no emoji, no quotes.`;
      execFile(
        "claude",
        ["-p", prompt, "--model", "haiku"],
        { timeout: 6000 },
        (err, stdout) => {
          if (err || !stdout.trim()) return sendJson(res, 200, { quip: null });
          sendJson(res, 200, { quip: stdout.trim().split("\n")[0].slice(0, 140) });
        }
      );
      return;
    }

    if (url.pathname === "/api/session" && req.method === "POST") {
      if (!authorize(req, res, token, url.pathname)) return;

      const result = await readBody(req);
      if (!result.ok) {
        return result.reason === "too_large"
          ? sendJson(res, 413, { error: "payload too large" })
          : sendJson(res, 400, { error: "invalid json" });
      }
      const body = result.body;

      const reps = Number(body.reps) || 0;
      if (!Number.isFinite(reps) || reps < 0 || reps > MAX_REPS) {
        return sendJson(res, 400, { error: "invalid reps" });
      }
      const session = {
        exercise: String(body.exercise || "unknown").slice(0, MAX_EXERCISE_LEN),
        reps: Math.floor(reps),
        startedAt: body.startedAt || null,
        endedAt: body.endedAt || new Date().toISOString(),
        reason: body.reason || "done",
      };
      const sessions = readSessions();
      sessions.push(session);
      writeSessions(sessions);
      return sendJson(res, 200, aggregateStats());
    }

    return serveStatic(req, res, url.pathname, token);
  }

  // Keep idle SSE connections alive through proxies and sleep/wake.
  setInterval(() => {
    for (const res of clients) {
      try {
        res.write(":hb\n\n");
      } catch {
        clients.delete(res);
      }
    }
  }, 25_000).unref();

  // The file is written only once the port is ours. Run `promptups` twice by
  // mistake and the second one fails to bind; had it written the file first,
  // the hooks would now send a token the running server does not know. No
  // request can arrive before this, so nothing is refused in the gap.
  server.once("listening", () => writeTokenFile(token));
  server.listen(port, "127.0.0.1");
  return server;
}
