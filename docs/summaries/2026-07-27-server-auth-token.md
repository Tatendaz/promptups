# Session: implement the auth gap from issue #7

**Branch:** fix/server-auth-token
**Date:** 2026-07-27

## Prompts

Quoted verbatim.

1. "The server.js auth gap  create an issue"
2. "Can you go through https://github.com/Tatendaz/promptups/pull/6 and also work
   on https://github.com/Tatendaz/promptups/issues/7 I could not understand what
   my agent was rambling on about"

Prompt 2 carried a second instruction worth recording: the previous explanations
were too long and too dense to follow. Shorter answers, plainer language.

## Steps taken
- Read `server.js` end to end before designing anything, rather than working from
  the issue text. That turned up a fourth affected endpoint the issue had listed
  (`/api/quip`) and confirmed the two properties that make the others reachable:
  `start`/`stop` accept GET, and `readBody` accepts any JSON.
- Checked `tests/coach.test.js` **before** writing `public/auth.js`. It imports
  `coach.js` under `node:test`, so a module that read `document` at import time
  would have broken the suite. That is why the token accessor is a lazy function.
- Implemented, then ran the suite: 2 pre-existing tests failed because they called
  the endpoints without a token. Updated those rather than weakening the check.
- Wrote 11 new tests and found **three real bugs in my own implementation**:
  - `startServer(0)` binds an ephemeral port, but `authorize()` was comparing
    `Origin` against the *requested* port `0`, so every browser request looked
    foreign. Fixed by reading `server.address().port`.
  - Calling `req.destroy()` on an oversized body reset the connection before the
    `413` could be written; the caller saw a network error instead of a reason.
    Now it stops accumulating and drains.
  - `JSON.stringify("not json")` is valid JSON, so a string body sailed through
    and became a session with 0 reps. Non-object bodies are now rejected.
- Ran the real hook command against a live server to confirm the whole path, not
  just the unit tests: valid token 200, missing token 401 plus the warning, right
  token with a foreign `Origin` 403, GET 405, and the token file at `0600`.
- Broke a `perl -pi` substitution over `server.js` — it rewrote the function
  *definition* as well as the call sites, producing invalid syntax and 9 failures.
  Fixed by hand. A regex across a whole file was the wrong tool.

## Decisions
- **Inject the token into `index.html` rather than serve it from an endpoint.**
  Any endpoint that hands out the token has to be unauthenticated to be useful,
  which hands it to the attacker too. A cross-origin page cannot read our HTML,
  so being served the page is itself the proof of local access.
- **Read the token from a file in the hook instead of baking it in.** Baking it
  into `settings.json` puts a live secret in a world-readable file and breaks on
  every restart, since the token is per-run.
- **Truncate an over-long exercise name; reject out-of-range reps.** The name is
  cosmetic, so dropping a real set over it would lose the reps. A nonsense rep
  count is the thing that actually corrupts the stats.
- **Left `/events` open.** Read-only, and `EventSource` cannot send headers, so it
  needs a different mechanism (query token or cookie) than everything else. Out
  of scope for #7, noted in the feature entry.
- **Made "current" mean byte-identical to what `init` would write today**, rather
  than "contains an Authorization header". One rule catches both a missing token
  and a stale port, and it fixed the documented `--port` trap for free.

## Second session, 2026-12-05

### Prompts
1. "For PRs like 187 waiting on owner, always run a Fable agent and let the
   Fable agent test, do fixes if any, and merge." (owner's standing rule, 2026-12-05)
2. "Your PR: Tatendaz/promptups#8 (owner PR from July: require a capability
   token on the endpoints that change things; every user must rerun promptups init)."

### Steps taken
- Read the PR, issue #7, the five open review threads, and #17, which landed on
  `main` in October and conflicted with this branch in `server.js`.
- Merged `main` into the branch. Kept the `Host` and cross-site checks from #17
  and removed the branch's own `Origin` check, which did the same job.
- Fixed the five review findings and one more fault (an open page after a
  server restart). The feature entry lists them.
- Added 18 tests. Put the old `bin/promptups.js` back and saw the 3 new CLI
  tests fail, then restored it. Broke `readBody` on purpose and saw the
  split-character test fail.
- Ran the CodeRabbit CLI review. It found 3 major and 1 minor. Fixed 3 of them
  with a test each, and saw each test fail on the unfixed code. The fourth
  (any local program can read the token from the page) is a limit of the
  design in issue #7; `docs/usage.md` now states it.
- Pushed, and asked CodeRabbit for one review of the branch. It found 5 minor
  findings. Fixed all 5, with a test for the two in `bin/promptups.js` that a
  test can reach.
- Ran a real server on a random port with a throwaway data dir and settings
  file: an old hook got `401` and the warning, `init` rewrote it, the new hook
  got `200`, a foreign `Origin` with the right token `403`, a `GET` `405`, a
  rebound `Host` `403` with no token in the reply, an 88 KB body `413`.

### Decisions
- **Merge it.** `npm view promptups` returns 404, so nobody has installed it
  from npm. A user who cloned the repo runs `promptups init` once, and three
  places tell them to: `init`, the `start` banner, and the server log.
- **Keep a new token on every start**, as issue #7 asks, and make the page
  fetch the new one. Keeping one token across restarts would also have fixed
  the open-page fault, but it drops a property the issue lists.
- **A merge commit, not a rebase.** It needs no force-push, and the PR is
  squashed on merge.
- **No launch key for the page in this change.** It would stop local programs,
  but it changes how the page is opened, and issue #7 accepts a token in the
  page. The feature entry describes the follow-up.
- **`/events` stays open**, as before. #17 already refuses it to other sites.
