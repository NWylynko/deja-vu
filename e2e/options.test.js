// The two optional fields of a suite in dejavu.json: `one_result` and `max_age_hours`.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { allPassed, everything, goTestAll, outcomes, startWorld, unit } from "./project.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

/** Makes everything this repository has saved so far older. */
const age = (repository, hours) => world.service.database.query("update runs set recorded_at = recorded_at - make_interval(hours => $2) where repository_id = (select id from repositories where github_id = $1)", [repository.githubId, hours]);

test("one_result: a suite that dejavu could split is recorded whole, and runs whole", async () => {
  const at = world.shop(`if _, err := os.Stat(os.Getenv("OUTSIDE")); err == nil { t.Fatal("wrong total") }`, { suites: { unit: { ...unit, one_result: true } } });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  const name = JSON.stringify(goTestAll);
  writeFileSync(env.OUTSIDE, "");
  const failing = await world.run(at, { env });
  assert.deepEqual([failing.status, failing.ran, outcomes(world.saved.at(-1))], [1, everything, { [name]: "failed" }], failing.output);
  assert.deepEqual((await world.run(at, { env })).ran, [], "a recorded failure stops it");
  rmSync(env.OUTSIDE);
  const rerun = await world.run(at, { env, options: ["--rerun"] });
  assert.deepEqual([rerun.status, rerun.ran, outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [0, everything, { [name]: "passed" }, "complete"], rerun.output);
  assert.deepEqual((await world.run(at, { env })).ran, []);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
  const before = world.saved.length;
  const part = await world.run(at, { env, command: ["go", "test", "-count=1", "./cart"] });
  assert.deepEqual([part.status, part.ran.length, world.saved.length], [0, 3, before], "a part of it isn't the suite");
});

test("one_result: flags from outside that leave tests out still mean a plain run", async () => {
  const at = world.shop("", { suites: { unit: { ...unit, one_result: true } } });
  const before = world.saved.length;
  const { ran, output } = await world.run(at, { env: { ...(await world.login()).env, GOFLAGS: "-run=TestPay" } });
  assert.deepEqual([ran, world.saved.length], [["till.TestPay"], before], output);
  const node = { command: ["node", "--test", "cart.test.mjs"], language: `node@${process.versions.node}`, one_result: true };
  const nodeProject = world.project({ "cart.test.mjs": `import { test } from "node:test";\ntest("adds", () => {});\ntest("fails", () => { throw new Error("x"); });\n` }, { unit: node });
  const narrowed = await world.run(nodeProject, { command: node.command, env: { ...(await world.login()).env, NODE_OPTIONS: "--test-name-pattern=adds" } });
  assert.deepEqual([narrowed.status, world.saved.length], [0, before], narrowed.output);
});

test("max_age_hours: an older pass doesn't count for `run` or `check`; an older failure still does", async () => {
  const at = world.shop("", { suites: { unit: { ...unit, max_age_hours: 24 } } });
  const { env, repository } = await world.recorded(at, allPassed);
  await age(repository, 23);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
  assert.deepEqual((await world.run(at, { env })).ran, []);
  await age(repository, 2);
  assert.equal((await world.check(at, { env })).stdout, "run\n");
  await world.record(at, repository, { "cart TestAdd": "passed" });
  const part = await world.run(at, { env });
  assert.deepEqual([part.status, part.ran, world.saved.at(-1).completion], [0, everything.slice(1), "complete"], part.output);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
  await world.record(at, repository, { "till TestPay": "failed" });
  await age(repository, 100);
  assert.equal((await world.check(at, { env })).stdout, "failed\n");
  const stopped = await world.run(at, { env });
  assert.deepEqual([stopped.status, stopped.ran], [1, []], stopped.output);
});

test("max_age_hours: a pass counts until it is exactly that many hours old, by the service's clock", async () => {
  const at = world.shop("", { suites: { unit: { ...unit, max_age_hours: 24 } } });
  const { env, repository } = await world.recorded(at, allPassed);
  const ageBy = (interval) => world.service.database.query("update runs set recorded_at = recorded_at - $2::interval where repository_id = (select id from repositories where github_id = $1)", [repository.githubId, interval]);
  // The check itself takes a few seconds, which only makes the pass older.
  await ageBy("23 hours 59 minutes 30 seconds");
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
  await ageBy("30 seconds");
  assert.equal((await world.check(at, { env })).stdout, "run\n");
});

test("max_age_hours that isn't a whole number of hours above zero means a plain run", async () => {
  for (const max_age_hours of [0, -1, 1.5, "24"]) {
    const at = world.shop("", { suites: { unit: { ...unit, max_age_hours } } });
    const { env } = await world.recorded(at, allPassed);
    const { ran, output } = await world.run(at, { env });
    assert.deepEqual(ran, everything, `${max_age_hours}: ${output}`);
    assert.match(output, /dejavu\.json/);
    assert.equal((await world.check(at, { env })).stdout, "run\n");
  }
});
