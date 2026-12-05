import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/promptups.js", import.meta.url));

// Each test drives the real CLI against a throwaway settings.json,
// so the user's actual ~/.claude/settings.json is never touched.
function tempSettings(initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "promptups-cli-"));
  const file = path.join(dir, "settings.json");
  if (initial !== undefined) fs.writeFileSync(file, JSON.stringify(initial, null, 2));
  return { dir, file, env: { ...process.env, PROMPTUPS_SETTINGS: file } };
}

const countOurHooks = (settings) =>
  Object.values(settings.hooks || {})
    .flat()
    .filter((e) => (e.hooks || []).some((h) => h.command.includes("/promptups/"))).length;

// Every command below is run with a timeout. `start()` boots a server that
// never exits, so a regression that lets one of these fall through to it would
// otherwise hang the whole suite instead of failing.
const RUN_TIMEOUT = 10_000;

// Two tests run a hook command in a real shell. Windows has no `sh`.
const NO_SHELL = process.platform === "win32" && "needs sh and curl";

// --- hook freshness (issue #7) -------------------------------------------
// A hook that predates the token, points at another port, or is only partly
// installed all fail the same way: silently, because the commands end in
// `|| true`. `init` has to be able to repair them, or the only fix is to know
// to run `uninstall` first.

test("init rewrites hooks that predate the access token", async () => {
  const stale = {
    hooks: {
      UserPromptSubmit: [
        { hooks: [{ type: "command", command: "curl -s -m 1 -X POST 'http://127.0.0.1:7887/promptups/start' || true" }] },
      ],
    },
  };
  const { dir, file, env } = tempSettings(stale);
  const { stdout } = await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /updates 1 existing hook/i, "should offer to update, not skip");

  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  const rewritten = after.hooks.UserPromptSubmit[0].hooks[0].command;
  assert.match(rewritten, /Authorization: Bearer/, "the rewritten hook must carry the token");
  assert.equal(countOurHooks(after), 3, "the two missing hooks should be added too");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("init repairs hooks left pointing at a port nobody serves", async () => {
  // Install on the default port, then re-init on another one.
  const { dir, file, env } = tempSettings({});
  await run("node", [bin, "init", "--yes", "--port=7887"], { env, timeout: RUN_TIMEOUT });
  const before = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.match(JSON.stringify(before), /7887/);

  const { stdout } = await run("node", [bin, "init", "--yes", "--port=8000"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /updates 3 existing hook/i);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.doesNotMatch(JSON.stringify(after), /7887/, "no hook should still point at the old port");
  assert.equal(countOurHooks(after), 3, "repair must not duplicate hooks");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("init leaves a complete, current install alone", async () => {
  const { dir, file, env } = tempSettings({});
  await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  const first = fs.readFileSync(file, "utf8");

  const { stdout } = await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /already installed and up to date/i);
  assert.equal(fs.readFileSync(file, "utf8"), first, "a no-op init must not rewrite the file");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("init repairs a hook that sits under the wrong event", async () => {
  // Install, then swap two commands: the start command now fires on Stop.
  // Each command is one PromptUps would write, only not for that event.
  const { dir, file, env } = tempSettings({});
  await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  const startCommand = good.hooks.UserPromptSubmit[0].hooks[0].command;
  const stopCommand = good.hooks.Stop[0].hooks[0].command;
  const swapped = structuredClone(good);
  swapped.hooks.UserPromptSubmit[0].hooks[0].command = stopCommand;
  swapped.hooks.Stop[0].hooks[0].command = startCommand;
  fs.writeFileSync(file, JSON.stringify(swapped, null, 2));

  const { stdout } = await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /updates 2 existing hook/i, "a swapped pair must not count as installed");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), good);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("init leaves one hook per event when it finds copies", async () => {
  // Two copies under Stop: one from before the token, one current. A third
  // hook that is not ours shares an entry with a copy and must survive.
  const { dir, file, env } = tempSettings({});
  await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  const current = settings.hooks.Stop[0].hooks[0].command;
  settings.hooks.Stop = [
    { hooks: [{ type: "command", command: "curl -s 'http://127.0.0.1:7887/promptups/stop?reason=done' || true" }] },
    { hooks: [{ type: "command", command: "echo mine" }, { type: "command", command: current }] },
    { hooks: [{ type: "command", command: current }] },
  ];
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));

  await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  const commands = after.hooks.Stop.flatMap((e) => e.hooks.map((h) => h.command));
  assert.deepEqual(commands, [current, "echo mine"], "one of ours, and the user's own hook");
  assert.equal(after.hooks.Stop.length, 2, "an entry left with no hooks is removed");

  const { stdout } = await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /already installed and up to date/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the hook sends the token even when the data dir has a quote in its name", { skip: NO_SHELL }, async () => {
  // Run the real hook command in a real shell, against a server that records
  // what arrives. A path like /Users/o'brien used to end the quoted string.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "promptups-o'brien-"));
  fs.writeFileSync(path.join(dataDir, "token"), "token-from-file");
  const seen = [];
  const receiver = http.createServer((req, res) => {
    seen.push([req.method, req.url, req.headers.authorization]);
    res.end("{}");
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const { port } = receiver.address();

  const { dir, file, env } = tempSettings({});
  try {
    await run("node", [bin, "init", "--yes", `--port=${port}`], {
      env: { ...env, PROMPTUPS_DATA_DIR: dataDir },
      timeout: RUN_TIMEOUT,
    });
    const settings = JSON.parse(fs.readFileSync(file, "utf8"));
    // No `|| true` and no redirect, so a shell syntax error fails the test.
    const full = settings.hooks.UserPromptSubmit[0].hooks[0].command;
    const command = full.replace(" >/dev/null 2>&1 || true", "");
    assert.notEqual(command, full, "the test must run the hook without its error mask");
    await run("sh", ["-c", command], { timeout: RUN_TIMEOUT });
    assert.deepEqual(seen, [["POST", "/promptups/start", "Bearer token-from-file"]]);
  } finally {
    receiver.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the hook gives curl the token on stdin, never as an argument", { skip: NO_SHELL }, async () => {
  // Any user on the machine can read another process's arguments with `ps`.
  // A stand-in `curl`, first on PATH, records what the hook hands it.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "promptups-argv-"));
  fs.writeFileSync(path.join(dataDir, "token"), "secret-token-value");
  const fakeBin = path.join(dataDir, "bin");
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(
    path.join(fakeBin, "curl"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${dataDir}/argv'\ncat > '${dataDir}/stdin'\n`,
    { mode: 0o755 }
  );

  const { dir, file, env } = tempSettings({});
  try {
    await run("node", [bin, "init", "--yes"], {
      env: { ...env, PROMPTUPS_DATA_DIR: dataDir },
      timeout: RUN_TIMEOUT,
    });
    const command = JSON.parse(fs.readFileSync(file, "utf8")).hooks.Stop[0].hooks[0].command;
    await run("sh", ["-c", command], {
      env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
      timeout: RUN_TIMEOUT,
    });
    const argv = fs.readFileSync(path.join(dataDir, "argv"), "utf8");
    assert.match(argv, /promptups\/stop\?reason=done/, "the stand-in curl was the one that ran");
    assert.doesNotMatch(argv, /secret-token-value/, "the token must not be in curl's arguments");
    assert.equal(
      fs.readFileSync(path.join(dataDir, "stdin"), "utf8"),
      'header = "Authorization: Bearer secret-token-value"'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("init and uninstall leave alone a hook that only names a promptups folder", async () => {
  // "/promptups/" is in the path, but this is not a call to the server.
  const mine = "cat /home/alice/promptups/notes.md";
  const { dir, file, env } = tempSettings({
    hooks: { Stop: [{ hooks: [{ type: "command", command: mine }] }] },
  });
  const commands = () =>
    (JSON.parse(fs.readFileSync(file, "utf8")).hooks?.Stop || []).flatMap((e) => e.hooks.map((h) => h.command));

  const { stdout } = await run("node", [bin, "init", "--yes"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /adds 3 hook/i, "the user's hook must not count as one of ours");
  assert.equal(commands().length, 2);
  assert.equal(commands()[0], mine);

  await run("node", [bin, "uninstall"], { env, timeout: RUN_TIMEOUT });
  assert.deepEqual(commands(), [mine]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a relative data dir becomes a full path in the hook", async () => {
  // Claude Code runs the hook from the folder you work in, not from the one
  // where you ran `init`. A relative path to the token would not be found there.
  const { dir, file, env } = tempSettings({});
  await run("node", [bin, "init", "--yes"], {
    env: { ...env, PROMPTUPS_DATA_DIR: "data" },
    cwd: dir,
    timeout: RUN_TIMEOUT,
  });
  const command = JSON.parse(fs.readFileSync(file, "utf8")).hooks.Stop[0].hooks[0].command;
  const tokenPath = /\$\(cat '([^']+)'/.exec(command)[1];
  assert.equal(tokenPath, path.join(fs.realpathSync(dir), "data", "token"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("--help prints usage and exits 0 instead of starting the server", async () => {
  const { dir, file, env } = tempSettings();
  const { stdout } = await run("node", [bin, "--help"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /Usage: promptups/);
  for (const command of ["start", "init", "uninstall"]) {
    assert.match(stdout, new RegExp(`\\b${command}\\b`), `usage should list '${command}'`);
  }
  assert.doesNotMatch(stdout, /PROMPTUPS ██/, "help must not boot the server banner");
  assert.equal(fs.existsSync(file), false, "help must not touch settings.json");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("-h is the same as --help", async () => {
  const { dir, env } = tempSettings();
  const { stdout } = await run("node", [bin, "-h"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /Usage: promptups/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("--version prints the package version", async () => {
  const { dir, env } = tempSettings();
  const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  for (const arg of ["--version", "-v"]) {
    const { stdout } = await run("node", [bin, arg], { env, timeout: RUN_TIMEOUT });
    assert.equal(stdout.trim(), pkg.version, `\`promptups ${arg}\` should print ${pkg.version}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unknown command exits non-zero with usage instead of hanging", async () => {
  const { dir, file, env } = tempSettings();
  await assert.rejects(
    run("node", [bin, "bogus"], { env, timeout: RUN_TIMEOUT }),
    (err) => {
      assert.equal(err.code, 1, `expected exit 1, got ${err.code} (signal ${err.signal})`);
      assert.match(err.stderr, /unknown command 'bogus'/);
      assert.match(err.stderr, /Usage: promptups/);
      return true;
    }
  );
  assert.equal(fs.existsSync(file), false, "a bad command must not touch settings.json");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("--help wins over an invalid --port", async () => {
  const { dir, env } = tempSettings();
  const { stdout } = await run("node", [bin, "--help", "--port=banana"], { env, timeout: RUN_TIMEOUT });
  assert.match(stdout, /Usage: promptups/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("init --yes installs the three hooks", async () => {
  const { dir, file, env } = tempSettings();
  await run("node", [bin, "init", "--yes"], { env });
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(countOurHooks(settings), 3);
  assert.ok(settings.hooks.UserPromptSubmit, "UserPromptSubmit hook missing");
  assert.ok(settings.hooks.Stop, "Stop hook missing");
  assert.ok(settings.hooks.Notification, "Notification hook missing");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("init is idempotent and preserves existing settings", async () => {
  const existing = {
    model: "opus",
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
  };
  const { dir, file, env } = tempSettings(existing);
  await run("node", [bin, "init", "--yes"], { env });
  const { stdout } = await run("node", [bin, "init", "--yes"], { env });
  assert.match(stdout, /already installed/i);

  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(countOurHooks(settings), 3);
  assert.equal(settings.model, "opus", "unrelated settings must survive");
  assert.ok(
    settings.hooks.Stop.some((e) => e.hooks.some((h) => h.command === "echo mine")),
    "pre-existing hooks must survive"
  );
  const backups = fs.readdirSync(dir).filter((f) => f.includes("bak-promptups"));
  assert.ok(backups.length >= 1, "expected a backup of the existing settings file");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("rejects a non-numeric --port before writing any hooks", async () => {
  const { dir, file, env } = tempSettings();
  await assert.rejects(run("node", [bin, "init", "--yes", "--port=banana"], { env }));
  assert.equal(fs.existsSync(file), false, "no settings should be written on invalid port");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("uninstall removes only our hooks", async () => {
  const existing = {
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
  };
  const { dir, file, env } = tempSettings(existing);
  await run("node", [bin, "init", "--yes"], { env });
  await run("node", [bin, "uninstall"], { env });

  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(countOurHooks(settings), 0);
  assert.ok(
    settings.hooks.Stop.some((e) => e.hooks.some((h) => h.command === "echo mine")),
    "user's own hooks must survive uninstall"
  );
  assert.equal(settings.hooks.UserPromptSubmit, undefined, "emptied events are cleaned up");
  fs.rmSync(dir, { recursive: true, force: true });
});
