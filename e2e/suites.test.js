// What a suite is: dejavu.json, parts of a suite, other flags, whole commands, `check` and `status`.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { allPassed, everything, goFile, goTest, goTestAll, goVersion, outcomes, startWorld, unit } from "./project.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

/** Everything ran, although there are passes and a failure that would have changed that. */
async function runsPlainly(at, says, more = {}) {
  const { env } = await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
  const before = world.saved.length;
  const { status, ran, output } = await world.run(at, { ...more, env: { ...env, ...more.env } });
  assert.deepEqual([status, ran], [0, more.ran ?? everything], output);
  assert.match(output, says);
  assert.match(output, /nothing is recorded/);
  assert.doesNotMatch(output, /no usable verdict/);
  assert.equal(world.saved.length, before, "nothing was saved");
}

test("part of a suite uses and shares results, but never makes the suite complete", async () => {
  const at = world.shop();
  const { env } = await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
  const part = await world.run(at, { env, command: ["go", "test", "-count=1", "./cart"] });
  assert.deepEqual([part.status, part.ran], [0, ["cart.TestAddTwo", "cart.TestRemove"]], part.output);
  assert.equal(world.saved.at(-1).completion, "incomplete");
  const failed = await world.run(at, { env, command: ["go", "test", "-count=1", "./till"] });
  assert.deepEqual([failed.status, failed.ran], [1, []], "a recorded failure in this part stops it");

  const clean = await world.login();
  for (const folder of ["./cart", "./till"]) await world.run(at, { ...clean, command: ["go", "test", "-count=1", folder] });
  assert.equal((await world.check(at, clean)).stdout, "run\n", "every test passed, but never as the whole suite");
  const whole = await world.run(at, clean);
  assert.deepEqual([whole.status, whole.ran, world.saved.at(-1).completion], [0, [], "complete"], whole.output);
  assert.equal((await world.check(at, clean)).stdout, "passed\n");
});

test("flags other than the suite's mean a plain run", async () => {
  const at = world.shop();
  for (const flag of ["-short", "-race=false", "-tags=other", "-v"]) await runsPlainly(at, /dejavu\.json|isn't a flag/, { command: ["go", "test", "-count=1", flag, "./..."] });
  await runsPlainly(at, /flag/, { command: ["go", "test", "-count=1", "-run", "TestAdd", "./..."], ran: ["cart.TestAdd", "cart.TestAddTwo", "till.TestAdd"] });
  await runsPlainly(at, /GOFLAGS/, { env: { GOFLAGS: "-run=TestAdd$" }, ran: ["cart.TestAdd", "till.TestAdd"] });
  await runsPlainly(at, /GOFLAGS/, { env: { GOFLAGS: "-mod=mod -short" } });
});

test("other Go settings from outside that can change the tests mean a plain run, and none of them does by being absent", async () => {
  const at = world.shop();
  await runsPlainly(at, /GODEBUG/, { env: { GODEBUG: "randseednop=0" } });
  await runsPlainly(at, /GOEXPERIMENT/, { env: { GOEXPERIMENT: "jsonv2" } });
  await runsPlainly(at, /go\.work/, { env: { GOWORK: "off" } });
  const above = `${at.path}.work`;
  mkdirSync(above);
  writeFileSync(join(above, "go.work"), `go 1.27\n\nuse ${at.path}\n`);
  await runsPlainly(at, /go\.work/, { env: { GOWORK: join(above, "go.work") } });
  const own = world.project({ "go.work": "go 1.27\n\nuse .\n", "cart/cart_test.go": goFile("cart", goTest("TestAdd")) });
  const before = world.saved.length;
  const { status, output } = await world.run(own, await world.login());
  assert.deepEqual([status, world.saved.length], [0, before + 1], output);
});

test("GOFLAGS that can't change a test are fine, and so are flags with a separate value or after the packages", async () => {
  const at = world.shop("", { suites: { unit: { command: ["go", "test", "-timeout", "5m", "./...", "-count=1"], language: `go@${goVersion}` } } });
  const { env } = await world.recorded(at, { "cart TestAdd": "passed" });
  const { status, ran, output } = await world.run(at, { env: { ...env, GOFLAGS: "-mod=mod" }, command: ["go", "test", "-timeout", "5m", "./...", "-count=1"] });
  assert.deepEqual([status, ran, world.saved.at(-1).completion], [0, everything.slice(1), "complete"], output);
});

test("the language version in dejavu.json is a claim: another real version means a plain run", async () => {
  const at = world.shop("", { suites: { unit: { ...unit, language: "go@1.0.0" } } });
  await runsPlainly(at, /expects go@1\.0\.0/);
});

test("without a usable dejavu.json, `run` runs plainly and `check` never passes", async () => {
  const files = {
    "no file": null,
    "not JSON": "{",
    "empty": "",
    "a list": "[]",
    "no suites": "{}",
    "suites is a list": `{"suites":[]}`,
    "another suite": JSON.stringify({ suites: { other: unit } }),
    "no command": JSON.stringify({ suites: { unit: { language: unit.language } } }),
    "an empty command": JSON.stringify({ suites: { unit: { ...unit, command: [] } } }),
    "a command as text": JSON.stringify({ suites: { unit: { ...unit, command: "go test ./..." } } }),
    "no language": JSON.stringify({ suites: { unit: { command: goTestAll } } }),
    "a field this version doesn't know": JSON.stringify({ suites: { unit: { ...unit, "newer-option": 1 } } }),
    "a top field this version doesn't know": JSON.stringify({ suites: { unit }, more: 1 }),
    "the suite twice": `{"suites":{"unit":${JSON.stringify(unit)},"unit":${JSON.stringify(unit)}}}`,
    "text after the end": JSON.stringify({ suites: { unit } }) + "x",
    "a suite name the service refuses": JSON.stringify({ suites: { unit, "Other Suite": unit } }),
  };
  await Promise.all(Object.entries(files).map(async ([what, text]) => {
    const at = world.shop("", { suites: text === "" ? " " : text });
    const { env } = await world.recorded(at, allPassed);
    const { status, ran, output } = await world.run(at, { env });
    assert.deepEqual([status, ran], [0, everything], `${what}: ${output}`);
    assert.match(output, /dejavu\.json/, what);
    assert.doesNotMatch(output, /no usable verdict/, what);
    const check = await world.check(at, { env });
    assert.deepEqual([check.status, check.stdout], [0, "run\n"], `${what}: ${check.output}`);
  }));
});

test("`check` never passes for an unknown suite or an empty list", async () => {
  const at = world.shop();
  const { env } = await world.recorded(at, allPassed);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
  for (const suites of ["", ",", "unit,", ",unit", "unit,other", "other", " ", "unit unit"]) {
    const { status, stdout, output } = await world.check(at, { env, suites });
    assert.deepEqual([status, stdout], [0, "run\n"], `"${suites}": ${output}`);
  }
  for (const args of [["check"], ["check", "--suites"], ["check", "unit"], ["check", "--suites", "unit", "--more"]]) {
    assert.deepEqual((({ status, stdout }) => [status, stdout])(await world.run(at, { env, args })), [0, "run\n"]);
  }
});

test("`check` works without Go, and says passed, run or failed", async () => {
  const lint = { command: ["sh", "lint.sh"], language: unit.language };
  const at = world.shop("", { suites: { unit, lint } });
  // Only what check needs: no go.
  const bare = { PATH: `${world.realTool}:/usr/bin:/bin` };
  const { env, repository } = await world.recorded(at, allPassed);
  assert.equal((await world.check(at, { env: { ...env, ...bare } })).stdout, "passed\n");
  assert.equal((await world.check(at, { env, suites: "unit,lint" })).stdout, "run\n", "lint never ran");
  await world.record(at, repository, { '["sh","lint.sh"]': "passed" }, { suite: "lint", completion: "complete" });
  assert.equal((await world.check(at, { env, suites: "unit,lint" })).stdout, "passed\n");
  await world.record(at, repository, { "till TestPay": "failed" });
  const failed = await world.check(at, { env, suites: "unit,lint" });
  assert.deepEqual([failed.status, failed.stdout], [1, "failed\n"]);
  assert.match(failed.output, /till TestPay/);
  const again = await world.check(at, { env: { ...env, GITHUB_ACTIONS: "true", GITHUB_RUN_ATTEMPT: "2" }, suites: "unit,lint" });
  assert.deepEqual([again.status, again.stdout], [0, "run\n"], "a new attempt runs the failure again");
});

test("`check` answers run when it can't know", async () => {
  const at = world.shop();
  const incomplete = await world.recorded(at, allPassed, { completion: "incomplete" });
  assert.equal((await world.check(at, incomplete)).stdout, "run\n");
  const empty = await world.login();
  assert.equal((await world.check(at, empty)).stdout, "run\n");
  const { env } = await world.recorded(at, allPassed);
  assert.equal((await world.check(at, { env: { DEJAVU_URL: env.DEJAVU_URL } })).stdout, "run\n", "no token");
  assert.equal((await world.check(at, { env: { ...env, DEJAVU_URL: "http://127.0.0.1:9" } })).stdout, "run\n", "no service");
  writeFileSync(join(at.path, "new-file"), "");
  assert.equal((await world.check(at, { env })).stdout, "run\n", "an untracked file");
  rmSync(join(at.path, "new-file"));
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
});

test("a command without its own support is one result", async () => {
  const lint = { command: ["sh", "lint.sh"], language: unit.language };
  const project = (script) => world.project({ "lint.sh": `echo lint.ran >> "$MARKS"\n${script}\n` }, { lint });
  const lints = (at, more) => world.run(at, { suite: "lint", command: lint.command, ...more });

  const good = project("echo looks fine");
  const { env } = await world.login();
  const first = await lints(good, { env });
  assert.deepEqual([first.status, first.ran], [0, ["lint.ran"]], first.output);
  assert.match(first.output, /looks fine/);
  assert.deepEqual([world.saved.at(-1).completion, outcomes(world.saved.at(-1))], ["complete", { '["sh","lint.sh"]': "passed" }]);
  const second = await lints(good, { env });
  assert.deepEqual([second.status, second.ran], [0, []], second.output);
  const other = await lints(good, { env, command: ["sh", "lint.sh", "one-file"] });
  assert.deepEqual([other.status, other.ran], [0, ["lint.ran"]], "another command isn't the suite");
  assert.match(other.output, /nothing is recorded/);

  const bad = project("exit 3");
  const failing = await world.login();
  assert.equal((await lints(bad, failing)).status, 3);
  const stopped = await lints(bad, failing);
  assert.deepEqual([stopped.status, stopped.ran], [1, []], stopped.output);

  for (const [script, status] of [["exit 127", 127], ["kill -KILL $$", 137]]) {
    const before = world.saved.length;
    const broken = await lints(project(script), await world.login());
    assert.equal(broken.status, status, broken.output);
    assert.equal(world.saved.length, before, `${script} says nothing about the code`);
  }
});

test("a suite in a folder counts only there", async () => {
  const suites = { unit: { ...unit, folder: "backend" } };
  const files = { "backend/go.mod": "module example.com/shop\n\ngo 1.27\n", "backend/cart/cart_test.go": goFile("cart", goTest("TestAdd")), "cart/cart_test.go": goFile("cart", goTest("TestAdd") + goTest("TestElsewhere")) };
  const at = world.project(files, suites);
  const { env } = await world.login();
  const inside = await world.run(at, { env, folder: "backend" });
  assert.deepEqual([inside.status, inside.ran, world.saved.at(-1).completion], [0, ["cart.TestAdd"], "complete"], inside.output);
  const before = world.saved.length;
  const outside = await world.run(at, { env });
  assert.deepEqual([outside.status, outside.ran], [0, ["cart.TestAdd", "cart.TestElsewhere"]], outside.output);
  assert.equal(world.saved.length, before);
});

test("a suite in a folder isn't recorded while Git was told not to look at a file elsewhere, or in a submodule", async () => {
  const price = (from) => ({ "cart/cart_test.go": goFile("cart", goTest("TestAdd", `if b, _ := os.ReadFile("${from}"); string(b) != "1" { t.Fatal("wrong price") }`)) });
  const hide = (git, file) => { git("update-index", "--assume-unchanged", "price"); writeFileSync(file, "1"); };
  const prices = world.project({ price: "2" });
  const ways = {
    elsewhere: () => {
      const at = world.project({ ...price("../price"), price: "2" }, { unit: { ...unit, folder: "cart" } });
      hide(at.git, join(at.path, "price"));
      return at;
    },
    "in a submodule": () => {
      const at = world.project(price("../prices/price"), { unit: { ...unit, folder: "cart" } });
      at.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", prices.path, "prices");
      at.git("commit", "-qm", "prices");
      hide((...args) => at.git("-C", "prices", ...args), join(at.path, "prices/price"));
      return at;
    },
  };
  for (const [where, make] of Object.entries(ways)) {
    const at = make();
    const before = world.saved.length;
    const { status, ran, output } = await world.run(at, { ...(await world.login()), folder: "cart" });
    assert.deepEqual([status, ran, world.saved.length], [0, ["cart.TestAdd"], before], `${where}: ${output}`);
    assert.match(output, /Git was told not to look at `.*price`/, where);
  }
});

test("`status` lists what passed, failed or is missing", async () => {
  const lint = { command: ["sh", "lint.sh"], language: unit.language };
  const at = world.shop("", { suites: { unit, lint } });
  const { env } = await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
  const all = await world.run(at, { env, args: ["status"], program: join(world.realTool, "dejavu") });
  assert.equal(all.status, 0, all.output);
  for (const line of [/^passed +example\.com\/shop\/cart TestAdd$/m, /^failed +example\.com\/shop\/till TestPay$/m, /^missing +example\.com\/shop\/cart TestRemove$/m, /^missing +\["sh","lint\.sh"\]$/m]) assert.match(all.stdout, line);
  assert.deepEqual(all.ran, [], "listing runs no test");
  const one = await world.run(at, { env, args: ["status", "--suites", "lint"] });
  assert.doesNotMatch(one.stdout, /shop/);
  const unknown = await world.run(at, { env, args: ["status", "--suites", "other"] });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.output, /other/);
});
