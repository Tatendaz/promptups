# Feature: require a capability token on the endpoints that change things

**Branch:** fix/server-auth-token
**Date:** 2026-07-27

## Summary
Closes #7. The server now mints a random token at startup and requires it on
`/promptups/start`, `/promptups/stop`, `POST /api/session` and `/api/quip`,
alongside POST-only methods on `start` and `stop`. Read-only endpoints stay open.
Tests: 67 on `main` → 99 (15 in `tests/server.test.js`, 9 in `tests/cli.test.js`,
8 in the new `tests/auth.test.js`).

## Motivation
`server.js` had no authentication and no `Origin` validation anywhere. The port
is fixed at `7887`, so any page you visited knew where to find it, and two
details made it trivially reachable:

- **`start` and `stop` answered GET.** A bare `<img src>` fired them. CORS never
  prevents a request being *sent*, so nothing was in the way at all.
- **`readBody` accepted any JSON.** A cross-origin form POST with
  `Content-Type: text/plain` is a *simple* request — no preflight — and text/plain
  carries JSON fine, so `POST /api/session` was writable cross-origin. That is
  the one that touches disk.

What a visited page could do: start and stop your sets, write fabricated records
into `sessions.json` (making all-time stats meaningless), grow that file without
limit, and with `--ai-coach`, spend your Claude quota on a prompt it partly
controls. No RCE and no camera access — but none of it required a bug either.

## What changed
- **`server.js`** — token minted from `crypto.randomBytes(32)` at startup, written
  `0600` to `token` in `$PROMPTUPS_DATA_DIR` once the port is bound, and held inside `startServer()` so
  a second server in the same process cannot change it. Compared with
  `timingSafeEqual`. `authorize()` checks the bearer token and answers before any
  body is read. `start`/`stop` are POST-only. `/api/session` gained a 64 KB body
  cap (`413`), a non-object-body rejection, and reps bounds (`400`). `readBody`
  collects the chunks as Buffers and decodes them once.
- **`public/auth.js`** (new) — reads the token from the `<meta>` tag the server
  injects into `index.html`. Lazy and guarded, because `coach.js` imports it and
  is unit-tested under `node:test`, where `document` does not exist.
  `authFetch()` sends the token and, on a `401`, reads the page again for the
  current token and repeats the request once.
- **`public/app.js`, `public/coach.js`** — make their two calls through `authFetch()`.
- **`bin/promptups.js`** — hooks read the token file at call time and pass it to
  `curl` on stdin (`-K -`), so a restart doesn't require re-running `init`. `init` compares each hook with
  the command for its own event and offers to rewrite the ones that differ. It
  also leaves one PromptUps hook per event when it finds copies. The token path
  is shell-quoted.
- **`tests/server.test.js`** — 15 new tests: no token, wrong token (including one
  of the right length), foreign origin, allowed origins, GET on start/stop, file
  mode, meta injection and `no-store`, oversized body, record sanity, a
  character split across two chunks, a start on a busy port, a second server in
  one process, the page helper against the real server, quip auth, and that
  read-only endpoints stay open.
- **`tests/cli.test.js`** — 9 new tests: hooks from before the token, hooks on
  another port, a current install left alone, a hook under the wrong event,
  copies of a hook, a relative data dir, the token on stdin and not in `curl`'s
  arguments, a hook of the user's own that only names a `promptups` folder, and
  the real hook command run in a shell with a `'` in the data dir path.
- **`tests/auth.test.js`** (new) — 8 tests for `authFetch()`: no token, a page
  that cannot be read, a new token read and used, the token kept for the next
  call, no retry loop, the abort signal, and two requests refused together.
- **`docs/usage.md`** — the access token section and its three limits.

## Notes
**The migration was the risky part, not the auth.** Hooks written by an older
`init` carry no token, and they end in `|| true` with `-m 1` — so they fail
*silently*. Sets would simply stop counting with nothing to see anywhere. Three
things make that visible instead: `init` detects and rewrites stale hooks, the
server logs a one-time explanation when a tokenless request arrives, and
`promptups start` prints `Hooks: OUT OF DATE` in its banner.

**The token is read at call time, not baked into `settings.json`.** Baking it in
would put a live secret in a world-readable file and break on every restart.
The hook pipes it to `curl` as a config line on stdin, so it is in no process's
arguments, where `ps` would show it to every user on the machine.

Fixing `init`'s staleness check also fixed a documented papercut: changing
`--port` used to leave the hooks pointing at a dead port with `init` refusing to
repair them (`uninstall` then `init` was the only way out). Because "current"
now means "byte-identical to what we would write today", a port change is caught
by the same mechanism.

`/events` is deliberately left open. It is read-only, and `EventSource` cannot
send headers, so protecting it needs a different mechanism than the rest. The
worst it leaks is when you are prompting.

## Changes on 2026-12-05, before the merge
The branch sat open from July. In October, #17 added a `Host` check and a
cross-site check (`Sec-Fetch-Site`, `Origin`) to `main`. This branch was merged
with `main` and now keeps both:

- `authorize()` no longer checks `Origin` itself. The cross-site check from #17
  runs first, on every endpoint, and it is the stricter of the two.
- The `Host` check answers the backup review's one medium finding: a
  DNS-rebound page is refused `index.html`, so it cannot read the token.

What the token still adds on top of #17: a browser that sends neither
`Sec-Fetch-Site` nor `Origin` on a `GET` (Safari before 16.4) can no longer fire
`start` or `/api/quip` from an `<img>` tag, and the endpoints stay shut if one
of the header checks has a fault.

**What it does not add.** The notes on #17 say this branch stops another local
program from calling the endpoints. It does not. The token is in `index.html`,
and any local program can fetch that page and read it. Closing that needs a
secret that only `promptups start` gives to the browser it opens (a one-time
key in the URL, traded for a cookie). That changes how the page is opened, so
it is left for its own change. The hooks already send the token, so that change
will not need another `init`.

Review findings fixed in the same pass:

- `isCurrent()` accepted any of the three commands under any event, so the
  start command under `Stop` counted as installed (CodeRabbit, major).
- `readBody` decoded each chunk on its own, which breaks a multi-byte character
  split across two chunks (CodeRabbit, minor).
- The token was module state shared by every `startServer()` call (CodeRabbit,
  minor). It is per server now. The token file is still one per data dir, and
  `docs/usage.md` says so.
- A `'` in the data dir path broke the hook command, with no message (backup
  review, low).
- Copies of a hook under one event were all rewritten and all kept (backup
  review, low).

The two CodeRabbit CLI reviews on 2026-12-05 added five more, all fixed:

- A second `promptups` on a busy port replaced the token file before it failed
  to bind, so the running server's hooks got a `401` from then on. The file is
  now written after the port is bound.
- Two requests refused at the same moment: the second one found the token
  already changed and gave up. It now compares with the token it sent.
- The fetch of the page for a new token ignored the caller's abort signal.
- A relative `PROMPTUPS_DATA_DIR` went into the hook as a relative path, which
  the hook could not find from another folder. The path is made absolute.
- The `start` banner's fix command left out `--port` on a non-default port.

One fault was not in the first two reviews. The token is new on every start, and an
open workout page reconnects to a restarted server by itself, so the page kept
an old token: every set after a restart got a `401` and was not saved, with no
message. `authFetch()` fixes this.

The CodeRabbit review of the pushed branch (2026-12-05) found five more, all
minor and all fixed:

- The hook put the token into `curl`'s arguments for the length of the request.
  Issue #7 asks for it not to be in `argv`. It now goes in on stdin.
- `init` took any hook with `/promptups/` in it as its own, so it would have
  rewritten a hook such as `cat ~/code/promptups/notes.md`. A hook is ours only
  when it is a `curl` call to the start or stop endpoint on this machine.
  `uninstall` uses the same rule.
- The fix command in the `start` banner was `node bin/promptups.js init`, which
  works only inside the checkout. It now has the full path of the CLI.
- A refused save put `undefined` into the four stat cells. The page keeps the
  old numbers and shows "set not saved: reload this page".
- `CONTRIBUTING.md` said the tests need Node only. Two of them now need `sh`
  and `curl`.

The backup review of `7085e02` passed with one low finding, fixed: the fix
command in the `start` banner now also carries `PROMPTUPS_DATA_DIR` and
`PROMPTUPS_SETTINGS` when they are set, as `init` needs the same values. A
second pass asked for both as full paths; done.
