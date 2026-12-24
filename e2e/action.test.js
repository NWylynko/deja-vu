// The GitHub action, with a stand-in for GitHub: the files a job gives its steps, its login and the
// download. .github/workflows/action.yml runs the action on GitHub, with the real ones.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { allPassed, everything, startWorld } from "./project.js";
import { root } from "./service.js";

let world, github;
const program = join(root, "build/dejavu");
const realCurl = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();

before(async () => {
  world = await startWorld();
  // GitHub's login: the job asks here for a token, with a secret of its own.
  github = createServer((request, response) => {
    const { repository, claims } = world.jobs.get(request.headers.authorization) ?? {};
    const audience = new URL(request.url, "http://github").searchParams.get("audience");
    if (!repository || audience !== "https://dejavu.wylynko.dev") return response.writeHead(403).end();
    response.end(JSON.stringify({ value: world.service.issuer.token(repository, { claims }) }));
  }).listen(0, "127.0.0.1");
  world.jobs = new Map();
  await once(github, "listening");
});
after(async () => { github.close(); github.closeAllConnections(); await world.stop(); });

/** What a job with `id-token: write` has in its environment. */
function jobLogin(repository = world.service.addRepository(), claims) {
  const secret = `job-${world.jobs.size}`;
  world.jobs.set(`Bearer ${secret}`, { repository, claims });
  return { DEJAVU_URL: world.url, ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${github.address().port}/token?job=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: secret };
}

const script = (text) => `#!/bin/sh\n${text}\n`;

/** Runs the action. `release` is what the action pins, and `download` what arrives, or a script that replaces curl. */
async function runAction(at, { env = jobLogin(), release = readFileSync(program), download = release, brokenCurl, event = "pull_request" } = {}) {
  const job = mkdtempSync(join(world.folder, "job-"));
  for (const part of ["action", "scripts"]) cpSync(join(root, part), join(job, part), { recursive: true });
  const version = execFileSync(program, ["version"], { encoding: "utf8" }).trim();
  const pinned = readFileSync(join(job, "action/start"), "utf8")
    .replace(/^version=.*$/m, `version=${version}`)
    .replace(/^sha256=.*$/m, `sha256=${createHash("sha256").update(release).digest("hex")}`);
  writeFileSync(join(job, "action/start"), pinned);
  writeFileSync(join(job, "download"), download);
  // Only the download is replaced: `dejavu` itself uses curl too.
  const fakeCurl = mkdtempSync(join(job, "curl-"));
  writeFileSync(join(fakeCurl, "curl"), script(`
    case "$*" in *"/releases/download/v${version}/dejavu-linux-x64"*) ;; *) exec ${realCurl} "$@" ;; esac
    ${brokenCurl ?? `while [ "$1" != --output ]; do shift; done; cp "${job}/download" "$2"`}`));
  chmodSync(join(fakeCurl, "curl"), 0o755);
  const files = { GITHUB_OUTPUT: join(job, "output"), GITHUB_PATH: join(job, "path") };
  for (const file of Object.values(files)) writeFileSync(file, "");
  const result = await world.run(at, {
    program: join(job, "action/start"), args: [], tool: fakeCurl,
    env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, RUNNER_TEMP: job, SUITES: "unit", ...files, ...env },
  });
  return { ...result, answer: readFileSync(files.GITHUB_OUTPUT, "utf8"), installed: readFileSync(files.GITHUB_PATH, "utf8").trim() || null };
}

/** The job's next step: the project's own test command. */
const runTests = (at, { installed }, env) => world.run(at, { tool: installed, env });

test("action: unknown code runs, code that passed ends the job early, a recorded failure fails it, and a re-run runs it again", async () => {
  const at = world.shop();
  const repository = world.service.addRepository();
  const env = jobLogin(repository);
  const unknown = await runAction(at, { env });
  assert.deepEqual([unknown.status, unknown.answer], [0, "answer=run\n"], unknown.output);
  const tests = await runTests(at, unknown, env);
  assert.deepEqual([tests.status, tests.ran], [0, everything], tests.output);

  const passed = await runAction(at, { env });
  assert.deepEqual([passed.status, passed.answer], [0, "answer=passed\n"], passed.output);

  await world.record(at, repository, { "till TestPay": "failed" });
  const failed = await runAction(at, { env });
  assert.deepEqual([failed.status, failed.answer], [1, "answer=failed\n"], failed.output);
  assert.match(failed.output, /till TestPay already failed/);
  const again = await runAction(at, { env: { ...env, GITHUB_RUN_ATTEMPT: "2" } });
  assert.deepEqual([again.status, again.answer], [0, "answer=run\n"], again.output);
  for (const { output } of [unknown, passed, failed, again]) assert.doesNotMatch(output, /eyJ|job-\d/, "a login is in the log");
});

test("action: without a login, as on a fork, everything runs and nothing looks like an error", async () => {
  const at = world.shop();
  const action = await runAction(at, { env: { DEJAVU_URL: world.url } });
  assert.deepEqual([action.status, action.answer, action.installed], [0, "answer=run\n", null], action.output);
  assert.doesNotMatch(action.output, /::(error|warning)::/);
  assert.match(action.output, /::notice::.*fork/);
  const tests = await runTests(at, action, {});
  assert.deepEqual([tests.status, tests.ran, tests.stdout.includes("ok")], [0, everything, true], tests.output);
});

test("action: in a pull_request_target workflow it warns, and does nothing", async () => {
  const at = world.shop();
  const { env } = await recordedPass(at);
  const action = await runAction(at, { env, event: "pull_request_target" });
  assert.deepEqual([action.status, action.answer, action.installed], [0, "answer=run\n", null], action.output);
  assert.match(action.output, /::warning::.*pull_request_target/);
});

/** Everything has passed on this code, so any `run` below is because of what is broken. */
async function recordedPass(at) {
  const repository = world.service.addRepository();
  await world.record(at, repository, allPassed);
  return { env: jobLogin(repository) };
}

const brokenInstalls = {
  "the download fails": { brokenCurl: "echo 'curl: (22) 404' >&2; exit 22" },
  "the download is cut off": { download: readFileSync(program).subarray(0, 100_000) },
  "the checksum is wrong": { download: script("echo passed") },
  "the download is empty": { download: "" },
  "the program can't run on this machine": { release: "not a program" },
  "the program is another version": { release: script("echo 9.9.9") },
};
for (const [what, options] of Object.entries(brokenInstalls)) {
  test(`action: if ${what}, it installs nothing and the plain tests decide`, { concurrency: true }, async () => {
    for (const [body, status] of [["", 0], [`t.Fatal("wrong total")`, 1]]) {
      const at = world.shop(body);
      const { env } = await recordedPass(at);
      const action = await runAction(at, { env, ...options });
      assert.deepEqual([action.status, action.answer, action.installed], [0, "answer=run\n", null], action.output);
      assert.match(action.output, /::warning::/);
      const tests = await runTests(at, action, env);
      assert.deepEqual([tests.status, tests.ran], [status, everything], tests.output);
    }
  });
}

const version = script(`[ "$1" = version ] && exec ${program} version`);
const brokenPrograms = {
  "crashes": "kill -SEGV $$",
  "hangs": "sleep 600",
  "says nothing": "exit 0",
  "prints nonsense": "head -c 5000 /dev/urandom; echo passed",
  "says passed but exits 1": "echo passed; exit 1",
  "says passed twice": "echo passed; echo passed",
  "says PASSED": "echo PASSED",
  "says failed but exits 0": "echo failed",
  "tries to write the answer itself": `echo "passed"; echo "answer=passed"`,
};
for (const [what, body] of Object.entries(brokenPrograms)) {
  test(`action: if the installed dejavu ${what}, the plain tests decide`, { concurrency: true }, async () => {
    const at = world.shop(`t.Fatal("wrong total")`);
    const { env: login } = await recordedPass(at);
    const env = { ...login, DEJAVU_HANG_LIMIT: "2" };
    const action = await runAction(at, { env, release: version + body + "\n" });
    assert.deepEqual([action.status, action.answer], [0, "answer=run\n"], action.output);
    const tests = await runTests(at, action, env);
    assert.deepEqual([tests.status, tests.ran], [1, everything], tests.output);
  });
}

test("action: without a service or a login that works, the tests decide", async () => {
  for (const [body, status] of [["", 0], [`t.Fatal("wrong total")`, 1]]) {
    const at = world.shop(body);
    const { env } = await recordedPass(at);
    for (const wrong of [{ DEJAVU_URL: "http://127.0.0.1:9" }, { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "unknown" }]) {
      const action = await runAction(at, { env: { ...env, ...wrong } });
      assert.deepEqual([action.status, action.answer], [0, "answer=run\n"], action.output);
      const tests = await runTests(at, action, { ...env, ...wrong });
      assert.deepEqual([tests.status, tests.ran], [status, everything], tests.output);
    }
  }
});

test("deleted-branch action: marks exactly that branch, and fails loudly if it can't", async () => {
  const at = world.shop();
  const repository = world.service.addRepository();
  const branches = ["agent/été#1%2F", "agent/other"];
  for (const branch of branches) await world.record(at, repository, {}, { branch });
  const report = (env) => world.run(at, { program: process.execPath, args: [join(root, "deleted-branch/report.mjs")], env: { INPUT_BRANCH: branches[0], ...env } });
  // GitHub names the default branch in the login, not the deleted one.
  const deleted = { event_name: "delete", ref: "refs/heads/main", head_ref: "" };
  const env = jobLogin(repository, deleted);
  const marked = async () => (await world.service.database.query(
    "select branch from runs join repositories on repositories.id = repository_id where github_id = $1 and branch_deleted_at is not null", [repository.githubId])).rows;

  const fromPullRequest = await report(jobLogin(repository, { head_ref: branches[0] }));
  assert.equal(fromPullRequest.status, 1, fromPullRequest.output);
  assert.match(fromPullRequest.output, /::error::.*the service answered 403/);
  assert.deepEqual(await marked(), []);

  const reported = await report(env);
  assert.equal(reported.status, 0, reported.output);
  assert.deepEqual(await marked(), [{ branch: branches[0] }]);

  const refusals = {
    "id-token: write": { DEJAVU_URL: world.url },
    "401": jobLogin({ githubId: 1, name: "example/unknown" }, deleted),
    "403": { ...env, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "unknown" },
    "branch": { ...env, INPUT_BRANCH: "" },
    "https": { ...env, DEJAVU_URL: "http://example.com" },
  };
  for (const [reason, wrong] of Object.entries(refusals)) {
    const { status, output } = await report(wrong);
    assert.equal(status, 1, output);
    assert.match(output, new RegExp(`::error::.*${reason}`));
  }
});
