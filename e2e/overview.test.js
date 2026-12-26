// The overview for the operator's dashboard: what it counts, who gets it, and that lookups and saves never wait for it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { request } from "node:http";
import { after, before, test } from "node:test";
import { startService } from "./service.js";

const overviewToken = randomBytes(32).toString("hex");
let running;
before(async () => { running = await startService({ settings: { DEJAVU_OVERVIEW_TOKEN: overviewToken } }); });
after(() => running.stop());

const environment = { os: "linux", arch: "x64", language: "go@1.27.5" };
const run = (tree, results, more = {}) => ({
  id: randomUUID(), tree: String(tree).repeat(40), commit: "a".repeat(40), branch: "agent/cart", suite: "unit", environment, rerun: false, completion: "complete",
  results: Object.entries(results).map(([name, outcome]) => ({ name, outcome, milliseconds: 10 })), ...more,
});
/** Saves with a repository's own token, and gives the time of the run. */
const save = async (token, body) => {
  const answer = await running.call("POST", "/v1/runs", { token, body: JSON.stringify(body) });
  assert.equal(answer.status, 201);
  return answer.body.recordedAt;
};
const lookUp = (token, tree) => running.call("GET", `/v1/results?${new URLSearchParams({ tree: String(tree).repeat(40), suite: "unit", ...environment })}`, { token });
const askOverview = (options) => running.call("GET", "/v1/overview", { token: overviewToken, ...options });
const overview = async () => {
  const { status, body } = await askOverview();
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};
const emptyDatabase = () => running.database.query("truncate repositories cascade");
const age = (id, interval) => running.database.query("update runs set recorded_at = recorded_at - $1::interval where run_id = $2", [interval, id]);

test("it counts each repository's last day, and the failures that still block a commit", async () => {
  await emptyDatabase();
  assert.deepEqual({ ...(await overview()), now: "" }, { now: "", repositories: [], failures: { total: 0, shown: [] } });

  const [shop, quiet] = [running.addRepository(), running.addRepository("example/quiet")].map(running.createToken);
  running.addRepository("example/new");
  const old = run(1, { TestOld: "failed" });
  await save(quiet, old);
  await age(old.id, "7 days 1 minute");
  const twoDays = run(2, { TestTwoDays: "failed", TestFine: "passed" });
  await save(quiet, twoDays);
  await age(twoDays.id, "2 days");

  // Passed again on purpose: no longer blocks. A normal pass doesn't help, and neither does a rerun without the test.
  await save(shop, run(3, { TestRepaired: "failed", TestStands: "failed" }));
  await save(shop, run(3, { TestRepaired: "passed" }, { rerun: true }));
  const stands = await save(shop, run(3, { TestStands: "failed", TestAfterRerun: "passed" }));
  await save(shop, run(3, { TestStands: "passed" }));
  await save(shop, run(4, { TestAgain: "failed" }));
  await save(shop, run(4, { TestAgain: "passed" }, { rerun: true }));
  const again = await save(shop, run(4, { TestAgain: "failed" }));
  // On a deleted branch nobody waits. But the same code on another branch is still blocked, and a rerun counts wherever it was.
  await save(shop, run(5, { TestGone: "failed" }, { branch: "gone" }));
  const alsoHere = await save(shop, run(6, { TestBoth: "failed" }, { branch: "main" }));
  await save(shop, run(6, { TestBoth: "failed" }, { branch: "gone" }));
  await save(shop, run(7, { TestRerunThere: "failed" }));
  await save(shop, run(7, { TestRerunThere: "passed" }, { branch: "gone", rerun: true }));
  assert.equal((await running.call("DELETE", "/v1/branches/gone", { token: shop })).status, 204);
  // Another environment is another failure, a tag has no branch, and a title is shown next to the name.
  const arm = await save(shop, run(4, { TestAgain: "failed" }, { environment: { ...environment, arch: "arm64" } }));
  const tagged = run(8, {}, { branch: undefined, results: [{ name: "test/cart.test.js:1:1", title: "adds “one”", outcome: "failed", milliseconds: 2 ** 31 - 1 }] });
  const tag = await save(shop, tagged);

  const { rows } = await running.database.query("select to_char(recorded_at at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as at from runs where run_id = $1", [twoDays.id]);
  const { now, repositories, failures } = await overview();
  assert.ok(Date.parse(now) >= Date.parse(tag));
  assert.deepEqual(repositories, [
    { name: "example/shop", runs: 14, passed: 5, failed: 11, milliseconds: 150 + 2 ** 31 - 1, lastRunAt: tag },
    { name: "example/new", runs: 0, passed: 0, failed: 0, milliseconds: 0 },
    { name: "example/quiet", runs: 0, passed: 0, failed: 0, milliseconds: 0, lastRunAt: rows[0].at },
  ]);
  const failure = (name, recordedAt, more) => ({ repository: "example/shop", branch: "agent/cart", suite: "unit", name, recordedAt, ...more });
  const { branch, ...withoutBranch } = failure("test/cart.test.js:1:1", tag, { title: "adds “one”" });
  assert.deepEqual(failures, {
    total: 6,
    shown: [
      withoutBranch, failure("TestAgain", arm), failure("TestBoth", alsoHere, { branch: "main" }), failure("TestAgain", again), failure("TestStands", stands),
      failure("TestTwoDays", rows[0].at, { repository: "example/quiet" }),
    ],
  });
});

test("its failures are those of the lookups, whatever was saved in whatever order", async (t) => {
  await emptyDatabase();
  const tokens = [running.addRepository(), running.addRepository("example/other")].map(running.createToken);
  const saved = [];
  for (let i = 0; i < 60; i++) {
    const results = Object.fromEntries(["A", "B", "C"].filter(() => randomInt(3) > 0).map((name) => [`Test${name}`, randomInt(2) ? "passed" : "failed"]));
    const [repository, tree, rerun] = [randomInt(2), randomInt(1, 4), randomInt(4) === 0];
    await save(tokens[repository], run(tree, results, { rerun }));
    saved.push({ repository, tree, rerun, results });
    const lookups = await Promise.all(tokens.flatMap((token) => [1, 2, 3].map((tree) => lookUp(token, tree))));
    const blocking = lookups.flatMap(({ body }) => body.results.filter(({ outcome }) => outcome === "failed").map(({ name, recordedAt }) => `${recordedAt} ${name}`)).sort().reverse();
    const { total, shown } = (await overview()).failures;
    const times = (list) => list.map((text) => text.split(" ")[0]);
    const found = shown.map(({ recordedAt, name }) => `${recordedAt} ${name}`);
    const about = JSON.stringify(saved);
    assert.equal(total, blocking.length, about);
    // Of failures saved in the same moment, any may be shown.
    assert.deepEqual(times(found), times(blocking.slice(0, 6)), about);
    for (const one of found) assert.ok(blocking.includes(one), about);
  }
  t.diagnostic(`${saved.length} runs`);
});

test("inside a cluster it needs only the token: another host name, plain HTTP and no address header", async () => {
  const ask = (headers) => new Promise((resolve, reject) => {
    request(`${running.url}/v1/overview`, { headers: { Host: "dejavu.example.internal", ...headers } }, (response) => {
      let text = "";
      response.on("data", (data) => (text += data)).on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    }).on("error", reject).end();
  });
  const right = await ask({ Authorization: `Bearer ${overviewToken}` });
  assert.deepEqual([right.status, Object.keys(right.body)], [200, ["now", "repositories", "failures"]]);
  assert.equal((await ask({})).status, 401);
  assert.equal((await ask({ Authorization: `Bearer ${randomBytes(32).toString("hex")}` })).status, 401);
});

test("only its whole token opens it, wrong ones are counted, and it only reads", async () => {
  for (const token of ["", overviewToken.slice(0, -1), `${overviewToken}0`, overviewToken.toUpperCase(), `dejavu_${overviewToken}`]) {
    assert.equal((await askOverview({ token })).status, 401, token);
  }
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await running.call(method, "/v1/overview", { token: overviewToken })).status, 405, method);

  const address = randomUUID();
  for (let i = 0; i < 100; i++) assert.equal((await askOverview({ token: "wrong", address })).status, 401);
  const blocked = await askOverview({ address });
  assert.deepEqual([blocked.status, blocked.body.code], [429, "too_many_failed_logins"]);
  assert.equal((await askOverview()).status, 200);
  assert.ok(!running.log.join("").includes(overviewToken));
});

test("a slow overview holds up no lookup or save, others are refused meanwhile, and it ends by itself", async () => {
  await emptyDatabase();
  const token = running.createToken(running.addRepository());
  await save(token, run(1, { TestAdd: "failed" }));
  const locked = await running.database.connect();
  // Of what a lookup or this overview reads, only the overview needs this table.
  const holdBack = () => locked.query("begin; lock table repositories in access exclusive mode");
  /** Sends many at once. All but one are answered while the lock holds. Gives that one, and its process in Postgres. */
  const askMany = async () => {
    const waiting = new Set();
    const refused = [];
    await new Promise((resolve, reject) => {
      for (let i = 0; i < 20; i++) {
        const asked = askOverview();
        waiting.add(asked);
        asked.then(({ status, body }) => {
          waiting.delete(asked);
          refused.push([status, body.code]);
          if (refused.length === 19) resolve();
        }, reject);
      }
    });
    assert.deepEqual(refused, Array(19).fill([503, "unavailable"]));
    const atTheLock = async () => (await running.database.query("select pid from pg_stat_activity where wait_event_type = 'Lock'")).rows;
    let rows;
    while ((rows = await atTheLock()).length === 0); // It has the turn, and is on its way to Postgres.
    assert.equal(rows.length, 1);
    return { slow: [...waiting][0], pid: rows[0].pid };
  };

  try {
    await holdBack();
    const { slow, pid } = await askMany();
    // Now only its own process is slow, and everything else is free.
    process.kill(pid, "SIGSTOP");
    try {
      await locked.query("rollback");
      const answers = await Promise.all(Array.from({ length: 12 }, (_, n) => [lookUp(token, 1), save(token, run(2, { [`Test${n}`]: "passed" }))]).flat());
      assert.equal(answers.filter((answer) => answer.status === 200).length, 12);
      assert.equal((await askOverview()).status, 503);
    } finally {
      process.kill(pid, "SIGCONT");
    }
    assert.equal((await slow).status, 200);

    await holdBack();
    const stopped = await (await askMany()).slow;
    assert.deepEqual([stopped.status, stopped.body.code], [503, "unavailable"]);
    await locked.query("rollback");
    assert.equal((await overview()).repositories[0].runs, 13);
  } finally {
    locked.release(true);
  }
});

test("without the setting there is no overview, and with an unsafe one the service doesn't start", async () => {
  const off = await startService();
  try {
    for (const token of [overviewToken, off.createToken(off.addRepository())]) {
      const answer = await off.call("GET", "/v1/overview", { token });
      assert.deepEqual([answer.status, answer.body.code], [404, "not_found"]);
    }
    assert.equal((await off.call("GET", "/v1/overview")).status, 401);
    for (const token of ["a".repeat(31), `${"a".repeat(32)}\n`, `${"a".repeat(32)} b`, "é".repeat(32), `dejavu_${overviewToken}`]) {
      assert.throws(
        () => execFileSync(off.program, [], { env: { ...off.env, DEJAVU_OVERVIEW_TOKEN: token }, stdio: "pipe", timeout: 10_000 }),
        ({ status, stderr }) => status === 1 && String(stderr).includes("DEJAVU_OVERVIEW_TOKEN") && !String(stderr).includes(token.trim()),
        JSON.stringify(token),
      );
    }
  } finally {
    await off.stop();
  }
});
