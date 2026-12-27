// An agent commits and runs the usual test command, and what passed is recorded without anything else:
// scripts/dejavu gets the login from the project's scripts/dejavu-token. If nothing can be recorded, every
// test still runs, and the last line says why.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { everything, startWorld, until, waysToStop } from "./project.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

const noLogin = `if os.Getenv("DEJAVU_TOKEN") != "" { t.Fatal("a test got the login") }`;
const lastLine = (output) => output.trimEnd().split("\n").at(-1);
const nothingRecorded = (output) => lastLine(output).match(/^scripts\/dejavu: Nothing was recorded for suite `unit`: (.*)\.$/)?.[1];
const notice = "::notice title=Déjà vu::";
const counts = (output) => output.split("\n").filter((line) => line.startsWith(notice)).map((line) => line.slice(notice.length));

/** A shop whose token command is `script`. It leaves the file CALLED when it runs, and finds the token in $TOKEN_FILE. */
async function shopWithToken(script, cartAdd = noLogin) {
  const at = world.shop(cartAdd, { files: { "scripts/dejavu-token": `#!/bin/sh\necho called >> "$CALLED"\n${script}\n` } });
  const { env: { DEJAVU_URL, DEJAVU_TOKEN: token }, repository } = await world.login({ own: true });
  const env = { DEJAVU_URL, CALLED: `${at.path}.called`, TOKEN_FILE: `${at.path}.token` };
  writeFileSync(env.TOKEN_FILE, `${token}\n`);
  return { at, env, token, repository, called: () => existsSync(env.CALLED) };
}
const givesToken = `echo "a detail nobody should see" >&2; cat "$TOKEN_FILE"`;

test("the project's token command logs dejavu in, and neither the tests nor the output get the token", async () => {
  const { at, env, token } = await shopWithToken(givesToken);
  const first = await world.run(at, { env });
  assert.deepEqual([first.status, first.ran, world.saved.at(-1).tree, world.saved.at(-1).completion], [0, everything, at.tree, "complete"], first.output);
  const second = await world.run(at, { env });
  assert.deepEqual([second.status, second.ran], [0, []], second.output);
  const check = await world.check(at, { env });
  assert.equal(check.stdout, "passed\n", check.output);
  const status = await world.run(at, { env, args: ["status"] });
  assert.match(status.output, /suite unit: passed/);
  for (const { output } of [first, second, check, status]) {
    assert.ok(!output.includes(token) && !output.includes("nobody should see"), output);
    assert.doesNotMatch(output, /Nothing was recorded|::notice/);
  }

  // The plain command after a broken `dejavu` doesn't get it either.
  const plain = await world.run(at, { env, tool: world.fakeTool("exit 0") });
  assert.deepEqual([plain.status, plain.ran], [0, everything], plain.output);
  assert.ok(!plain.output.includes(token));
  assert.match(lastLine(plain.output), /^scripts\/dejavu: It isn't certain that anything was recorded for suite `unit`: .*verdict/);
});

test("a login that is already set wins, and on GitHub the token command never runs", async () => {
  const { at, env, token, called } = await shopWithToken(givesToken);
  const set = await world.run(at, { env: { ...env, DEJAVU_TOKEN: token } });
  assert.deepEqual([set.status, set.ran, called()], [0, everything, false], set.output);

  const saved = world.saved.length;
  for (const event of ["pull_request", "push", "schedule"]) {
    const { status, ran, output } = await world.run(at, { env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event } });
    assert.deepEqual([status, ran, called(), world.saved.length], [0, everything, false, saved], output);
    assert.deepEqual(counts(output), ["Nothing was recorded for suite `unit`: GitHub gave this job no login."]);
  }
});

test("--no-skip leaves nothing out, also when the token comes by itself or DEJAVU_TOKEN is empty", async () => {
  const { at, env, called } = await shopWithToken(givesToken);
  assert.equal((await world.run(at, { env })).status, 0);
  for (const more of [{}, { DEJAVU_TOKEN: "" }]) {
    // An empty token is no token, so it doesn't make every test run.
    const usual = await world.run(at, { env: { ...env, ...more } });
    assert.deepEqual([usual.status, usual.ran], [0, []], usual.output);
    const full = await world.run(at, { env: { ...env, ...more }, options: ["--no-skip"] });
    assert.deepEqual([full.status, full.ran, called()], [0, everything, true], full.output);
  }
});

const badTokens = {
  "fails": [`cat "$TOKEN_FILE"; echo secret-detail >&2; exit 3`, /exit status 3/],
  "hangs": ["sleep 600", /stopped after 2 seconds/],
  "hangs with a program that ignores being stopped": [`trap '' TERM; (trap '' TERM; sleep 600; sleep 600) & wait`, /stopped after 2 seconds/],
  "prints nothing": ["true", /what it printed isn't a token/],
  "prints nonsense": ["echo secret-detail; head -c 5000 /dev/urandom", /what it printed isn't a token/],
  "prints more than the token": [`echo secret-detail; cat "$TOKEN_FILE"`, /what it printed isn't a token/],
  "prints a token that the service doesn't know": [`echo dejavu_${"0".repeat(64)}`, /could not save|401/],
};
for (const [what, [script, reason]] of Object.entries(badTokens)) {
  test(`if the token command ${what}, every test runs, their result counts, and the last line says why`, { concurrency: true }, async () => {
    for (const [cartAdd, status] of [[noLogin, 0], [`t.Fatal("wrong total")`, 1]]) {
      const { at, env, token, repository } = await shopWithToken(script, cartAdd);
      const run = await world.run(at, { env: { ...env, DEJAVU_HANG_LIMIT: "2" } });
      assert.deepEqual([run.status, run.ran], [status, everything], run.output);
      assert.match(nothingRecorded(run.output) ?? run.output, reason);
      assert.ok(!run.output.includes(token) && !run.output.includes("secret-detail"), run.output);
      assert.doesNotMatch(run.output, /Killed/);
      const { rows } = await world.service.database.query("select 1 from runs where repository_id = (select id from repositories where github_id = $1)", [repository.githubId]);
      assert.equal(rows.length, 0);
    }
  });
}

test("the last line says that nothing was recorded, and why", async (t) => {
  t.after(() => { delete world.answers.save; });
  const ways = {
    "no dejavu": [() => ({ tool: null }), /the command `dejavu` isn't installed/],
    "no login": [() => ({ env: { DEJAVU_TOKEN: "" } }), /no DEJAVU_TOKEN.*no scripts\/dejavu-token/],
    "uncommitted files": [(at) => { writeFileSync(join(at.path, "new-file"), ""); return {}; }, /new-file/],
    "another image": [(at) => {
      writeFileSync(join(at.path, ".dev-image"), `example.com/shop-dev:1@sha256:${"a".repeat(64)}\n`);
      return { env: { DEV_IMAGE: `example.com/shop-dev:1@sha256:${"b".repeat(64)}` } };
    }, /this is the image sha256:b+/],
    "another command": [() => ({ command: ["go", "test", "-count=1", "-short", "./..."] }), /-short|isn't the command/],
    "no answer": [() => ({ env: { DEJAVU_URL: "http://127.0.0.1:9" } }), /could not save/],
    "nothing could be saved": [() => { world.answers.save = (response) => response.writeHead(500).end("{}"); return {}; }, /could not save/],
  };
  for (const [what, [change, reason]] of Object.entries(ways)) {
    for (const [cartAdd, status] of [["", 0], [`t.Fatal("wrong total")`, 1]]) {
      const at = world.shop(cartAdd);
      const { env } = await world.login();
      const more = change(at);
      const run = await world.run(at, { ...more, env: { ...env, ...more.env } });
      assert.deepEqual([run.status, run.ran], [status, everything], `${what}: ${run.output}`);
      assert.match(nothingRecorded(run.output) ?? run.output, reason, what);
      const onGitHub = await world.run(at, { ...more, env: { ...env, ...more.env, GITHUB_ACTIONS: "true" } });
      assert.equal(onGitHub.status, status);
      assert.match(counts(onGitHub.output).join(), /^Nothing was recorded for suite `unit`/, what);
    }
    delete world.answers.save;
  }
});

test("on GitHub, a notice says how many tests were left out and how many ran", async (t) => {
  t.after(() => { delete world.answers.save; });
  const at = world.shop();
  const { env, repository } = await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "passed" });
  const onGitHub = async () => {
    const { status, output } = await world.run(at, { env: { ...env, GITHUB_ACTIONS: "true", GITHUB_HEAD_REF: "agent/cart" } });
    return [status, ...counts(output)];
  };
  world.answers.save = (response) => response.writeHead(500).end("{}");
  const [, left, unsaved, ...more] = await onGitHub();
  assert.deepEqual([left, more], ["Suite `unit`: left out 2 tests that had already passed on this code, and 3 ran.", []]);
  assert.match(unsaved, /^Nothing was recorded for suite `unit`: could not save the results/);
  delete world.answers.save;
  assert.deepEqual(await onGitHub(), [0, "Suite `unit`: left out 2 tests that had already passed on this code, and 3 ran."]);
  assert.deepEqual(await onGitHub(), [0, "Suite `unit`: left out 5 tests that had already passed on this code, and 0 ran."]);
  await world.record(at, repository, { "till TestPay": "failed" });
  assert.deepEqual(await onGitHub(), [1, "Suite `unit`: a test had already failed on this code, so nothing ran."]);
});

// What `dejavu` leaves next to its verdict. 0.4.0 never leaves a reason.
test("a missing, strange or oversized reason changes neither the result nor the exit status, and is never shown", async () => {
  const say = (reason) => `${reason}; echo 'dejavu-verdict-1 passed exit=0 ran=1 skipped=0' > "$DEJAVU_REPORT_DIR/verdict"; echo plain`;
  const file = '"$DEJAVU_REPORT_DIR/not-recorded"';
  const unusable = "dejavu gave a reason that can't be shown";
  for (const [what, script, shown] of [
    ["none", "true", undefined],
    ["a good one", `echo 'there is no answer (50%)' > ${file}`, "there is no answer (50%)"],
    ["other characters", `printf 'the file \\303\\274 \\033[31m\\r::error::x\n' > ${file}`, "the file ?? ?[31m?::error::x"],
    ["empty", `: > ${file}`, unusable],
    ["two lines", `printf 'one\n::error::two\n' > ${file}`, unusable],
    ["oversized", `head -c 5000000 /dev/zero | tr '\\0' x > ${file}`, unusable],
    ["garbage", `head -c 5000 /dev/urandom > ${file}`, unusable],
    ["a folder", `mkdir ${file}`, unusable],
    ["a pipe that nobody writes to", `mkfifo ${file}`, unusable],
    ["a link to nowhere", `ln -s /nowhere ${file}`, unusable],
  ]) {
    const tool = world.fakeTool(say(script));
    const env = { DEJAVU_TOKEN: "x" };
    const { status, output, stdout } = await world.run(world.shop(), { tool, env });
    assert.deepEqual([status, stdout, nothingRecorded(output)], [0, "plain\n", shown], `${what}: ${output}`);
    assert.ok(output.length < 500, what);
    const onGitHub = await world.run(world.shop(), { tool, env: { ...env, GITHUB_ACTIONS: "true" } });
    assert.equal(onGitHub.status, 0, what);
    assert.deepEqual(counts(onGitHub.output), [shown ? `Nothing was recorded for suite \`unit\`: ${shown.replace("%", "%25")}.` : "Suite `unit`: no test was left out, and 1 ran."], what);
    assert.doesNotMatch(onGitHub.output, /^::error/m, what);
  }
});

test("with dejavu 0.4.0, which leaves no reason, the token command and the notice work too", async () => {
  const tool = world.fakeTool(`"${join(world.realTool, "dejavu")}" "$@"; status=$?; rm -f "$DEJAVU_REPORT_DIR/not-recorded"; exit $status`);
  const { at, env, token } = await shopWithToken(givesToken);
  const first = await world.run(at, { env, tool });
  assert.deepEqual([first.status, first.ran, world.saved.at(-1).tree], [0, everything, at.tree], first.output);
  const { status, ran, output } = await world.run(at, { env: { ...env, DEJAVU_TOKEN: token, GITHUB_ACTIONS: "true" }, tool });
  assert.deepEqual([status, ran, counts(output)], [0, [], ["Suite `unit`: left out 5 tests that had already passed on this code, and 0 ran."]]);
  writeFileSync(join(at.path, "new-file"), "");
  const uncommitted = await world.run(at, { env, tool });
  assert.deepEqual([uncommitted.status, uncommitted.ran], [0, everything], uncommitted.output);
  assert.match(uncommitted.output, /Commit first/);
});

for (const [how, stop] of Object.entries(waysToStop)) {
  test(`without dejavu, ${how} stops the tests and leaves no program behind`, async () => {
    const at = world.shop("select {}");
    const { status, output } = await world.run(at, { tool: null, detached: true, during: async (script) => {
      await until(() => existsSync(at.marks) && world.seen(at).includes("cart.TestAdd"));
      stop(script);
    } });
    assert.equal(status, 130, output);
    await world.nothingLeft(at);
  });
}
