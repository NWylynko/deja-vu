// What `dejavu run` saves, and what a second run then does with it.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { allPassed, everything, goFile, goTest, goVersion, outcomes, startWorld, unit, until, waysToStop } from "./project.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

for (const [what, own] of [["a GitHub token", false], ["a repository token", true]]) {
  test(`what passed is saved with ${what}, and the next run on the same code runs nothing`, async () => {
    const at = world.shop();
    const { env } = await world.login({ own });
    const first = await world.run(at, { env });
    assert.deepEqual([first.status, first.ran], [0, everything], first.output);
    const run = world.saved.at(-1);
    assert.deepEqual(
      { ...run, id: 0, results: run.results.map(({ name }) => name.replace("example.com/shop/", "").replace(" ", ".")).sort() },
      { id: 0, tree: at.tree, commit: at.commit, branch: "agent/cart", suite: "unit", rerun: false, completion: "complete", environment: { os: "linux", arch: process.arch, language: `go@${goVersion}` }, results: everything },
    );
    // Another commit with the same code, as after a rebase that changes nothing.
    at.git("commit", "-q", "--allow-empty", "-m", "again");
    const second = await world.run(at, { env });
    assert.deepEqual([second.status, second.ran], [0, []], second.output);
    assert.match(second.output, /every test of suite `unit` has passed on this code/);
  });
}

// Fails while the file that OUTSIDE names exists. That file isn't part of the code.
const flaky = `if _, err := os.Stat(os.Getenv("OUTSIDE")); err == nil { t.Fatal("wrong total") }`;

for (const [how, again] of Object.entries({
  "--rerun": { options: ["--rerun"] },
  "a second attempt on GitHub": { more: { GITHUB_ACTIONS: "true", GITHUB_RUN_ATTEMPT: "2", GITHUB_HEAD_REF: "agent/cart" } },
})) {
  test(`a failure stops the next run, until ${how} runs it again and replaces it`, async () => {
    const at = world.shop(flaky);
    const outside = `${at.path}.outside`;
    writeFileSync(outside, "");
    const { env: login } = await world.login();
    const env = { ...login, OUTSIDE: outside };
    const first = await world.run(at, { env });
    assert.deepEqual([first.status, first.ran, outcomes(world.saved.at(-1))["cart TestAdd"], world.saved.at(-1).completion], [1, everything, "failed", "complete"], first.output);
    rmSync(outside);
    const stopped = await world.run(at, { env });
    assert.deepEqual([stopped.status, stopped.ran], [1, []], stopped.output);
    assert.match(stopped.output, /cart TestAdd.*already failed[^]*--rerun/);
    const attempt = { env: { ...env, ...again.more }, options: again.options };
    const rerun = await world.run(at, attempt);
    assert.deepEqual([rerun.status, rerun.ran, world.saved.at(-1).rerun], [0, ["cart.TestAdd", "cart.TestAddTwo", "cart.TestRemove"], true], "its package runs, the other is left out");
    assert.equal((await world.check(at, { env })).stdout, "passed\n");
  });
}

test("a rerun that fails again still fails, and a later pass doesn't hide it", async () => {
  const at = world.shop(flaky);
  const outside = `${at.path}.outside`;
  writeFileSync(outside, "");
  const { env: login, repository } = await world.login();
  const env = { ...login, OUTSIDE: outside };
  assert.equal((await world.run(at, { env })).status, 1);
  assert.equal((await world.run(at, { env, options: ["--rerun"] })).status, 1);
  await world.record(at, repository, { "cart TestAdd": "passed" });
  assert.deepEqual((({ status, ran }) => [status, ran])(await world.run(at, { env })), [1, []], "the failure stands");
});

test("Go: a rerun doesn't leave out a passed test that breaks a later one in its package", async () => {
  const at = world.project({
    "cart/cart_test.go": goFile("cart", "var used bool\n" + goTest("TestAdd", "used = true") + goTest("TestPay", `if used { t.Fatal("already used") }`)),
    "till/till_test.go": goFile("till", goTest("TestAdd")),
  });
  const { env } = await world.login();
  assert.deepEqual((await world.run(at, { env })).ran, ["cart.TestAdd", "cart.TestPay", "till.TestAdd"]);
  const rerun = await world.run(at, { env, options: ["--rerun"] });
  assert.deepEqual([rerun.status, rerun.ran], [1, ["cart.TestAdd", "cart.TestPay"]], rerun.output);
  assert.equal((await world.check(at, { env })).stdout, "failed\n");
});

test("--no-skip runs everything, past Go's own cache too, and replaces what was recorded", async () => {
  const command = ["go", "test", "./..."];
  const at = world.shop("", { suites: { unit: { ...unit, command } } });
  const { env, repository } = await world.login();
  assert.equal((await world.run(at, { env, command })).status, 0);
  await world.record(at, repository, { "till TestPay": "failed" });
  const { status, ran, output } = await world.run(at, { env, command, options: ["--no-skip"] });
  assert.deepEqual([status, ran, world.saved.at(-1).rerun, world.saved.at(-1).results.length], [0, everything, true, 5], output);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
});

test("Go: a recorded pass has run, although Go's own cache has it; a run that records nothing uses that cache", async () => {
  const command = ["go", "test", "./..."];
  const cached = async (at, env) => {
    const before = world.saved.length;
    const { status, ran, output } = await world.run(at, { env, command });
    assert.deepEqual([status, ran, world.saved.length], [0, [], before], output);
    assert.match(output, /\(cached\)/);
  };
  for (const [suite, results] of [
    [{ ...unit, command }, allPassed],
    [{ ...unit, command, one_result: true }, { [JSON.stringify(command)]: "passed" }],
  ]) {
    const at = world.shop("", { suites: { unit: suite } });
    assert.deepEqual((await world.run(at, { command })).ran, everything, "without a login, this only fills Go's cache");
    await cached(at, {});

    // `dejavu` runs Go with -json, which Go caches apart from the runs above. Another login knows no results.
    assert.deepEqual((await world.run(at, { ...(await world.login()), command })).ran, everything, "this fills that cache too");
    const { env } = await world.login();
    const { status, ran, output } = await world.run(at, { env, command });
    assert.deepEqual([status, ran, outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [0, everything, results, "complete"], output);
    assert.doesNotMatch(output, /\(cached\)/);
    // It still is the suite of dejavu.json, for the tests and for a job that only asks.
    assert.deepEqual((await world.run(at, { env, command })).ran, []);
    assert.equal((await world.check(at, { env })).stdout, "passed\n");

    writeFileSync(join(at.path, "new-file"), "");
    await cached(at, env);
  }
});

test("Go: recorded passes stay left out while the rest runs past Go's cache", async () => {
  const command = ["go", "test", "./..."];
  const at = world.shop("", { suites: { unit: { ...unit, command } } });
  const run = async () => world.run(at, { ...(await world.recorded(at, { "cart TestAdd": "passed" })), command });
  for (const { ran, output } of [await run(), await run()]) {
    assert.deepEqual(ran, everything.filter((name) => name !== "cart.TestAdd"), output);
    assert.doesNotMatch(output, /\(cached\)/);
  }
});

test("Go: a project's own -count stays, also one that dejavu can't record", async () => {
  for (const [count, more, saves] of [[["-count=2"], {}, 0], [["-count", "2"], { one_result: true }, 1]]) {
    const command = ["go", "test", ...count, "./..."];
    const at = world.shop("", { suites: { unit: { ...unit, command, ...more } } });
    const before = world.saved.length;
    const { status, ran, output } = await world.run(at, { ...(await world.login()), command });
    assert.deepEqual([status, ran, world.saved.length - before], [0, everything.flatMap((name) => [name, name]), saves], output);
  }
});

test("with files that aren't committed, everything runs, nothing is recorded, and it says to commit", async () => {
  const ways = {
    untracked: (at) => writeFileSync(join(at.path, "new-file"), ""),
    "untracked, and Git told not to show it": (at) => { at.git("config", "status.showUntrackedFiles", "no"); writeFileSync(join(at.path, "new-file"), ""); },
    "ignored, but only on this machine": (at) => { writeFileSync(join(at.path, ".git/info/exclude"), "new-*\n"); writeFileSync(join(at.path, "new-file"), ""); },
    "ignored by the settings of this user": (at) => { writeFileSync(`${at.path}.ignore`, "new-folder/\n"); at.git("config", "core.excludesFile", `${at.path}.ignore`); mkdirSync(join(at.path, "new-folder")); writeFileSync(join(at.path, "new-folder/file"), ""); },
    changed: (at) => writeFileSync(join(at.path, "go.mod"), "module example.com/shop\n\ngo 1.27.0\n"),
    staged: (at) => { writeFileSync(join(at.path, "new-file"), ""); at.git("add", "."); },
    "changed, and hidden from git status": (at) => { at.git("update-index", "--assume-unchanged", "go.mod"); writeFileSync(join(at.path, "go.mod"), "module example.com/shop\n\ngo 1.27.0\n"); },
    "made executable, and Git told not to compare that": (at) => { at.git("config", "core.fileMode", "false"); chmodSync(join(at.path, "go.mod"), 0o755); },
    "changed, and Git's file monitor says that nothing did": (at) => {
      writeFileSync(`${at.path}.monitor`, "#!/bin/sh\nprintf 'nothing\\0'\n", { mode: 0o755 });
      at.git("config", "core.fsmonitor", `${at.path}.monitor`);
      at.git("update-index", "--fsmonitor");
      at.git("status");
      writeFileSync(join(at.path, "go.mod"), "module example.com/shop\n\ngo 1.27.0\n");
    },
    "changed, with its old size and time, and Git told not to look further": async (at) => {
      // Git compares what is in a file that is as new as its index, so this one has to be older.
      const file = join(at.path, "go.mod"), old = new Date(Date.now() - 100_000);
      utimesSync(file, old, old);
      at.git("config", "core.trustctime", "false");
      at.git("status");
      // It compares whole seconds.
      const looked = Date.now();
      await until(() => Date.now() - looked > 1000);
      writeFileSync(file, "module example.com/shop\n\ngo 1.26\n");
      utimesSync(file, old, old);
    },
  };
  for (const [how, change] of Object.entries(ways)) {
    const at = world.shop();
    const { env } = await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
    await change(at);
    const before = world.saved.length;
    const { status, ran, output } = await world.run(at, { env });
    assert.deepEqual([status, ran, world.saved.length], [0, everything, before], `${how}: ${output}`);
    assert.match(output, /[Cc]ommit/, how);
  }
});

test("nothing is recorded when files change while the tests run", async () => {
  const at = world.shop(`os.WriteFile("../left-behind", nil, 0o644)`);
  const before = world.saved.length;
  const { status, output } = await world.run(at, await world.login());
  assert.deepEqual([status, world.saved.length], [0, before], output);
  assert.match(output, /left-behind/);
});

test("nothing is recorded when another commit was checked out while the tests ran, also if the first one is back", async () => {
  const wait = (path) => `for { if _, err := os.Stat(os.Getenv("OUTSIDE") + "${path}"); err == nil { break }; time.Sleep(20 * time.Millisecond) }`;
  const at = world.project({
    "cart/cart_test.go": goFile("cart", goTest("TestAdd", `${wait("fixed")}; price, _ := os.ReadFile("../price"); mark("read"); ${wait("back")}; if string(price) != "1" { t.Fatal("wrong price") }`), ["time"]),
    price: "2",
  });
  at.git("checkout", "-q", "-b", "fix");
  writeFileSync(join(at.path, "price"), "1");
  at.git("commit", "-qam", "fix");
  at.git("checkout", "-q", "agent/cart");
  const { env } = await world.login();
  const OUTSIDE = `${at.path}.`;
  const marked = (name) => until(() => existsSync(at.marks) && world.seen(at).includes(name));
  const before = world.saved.length;
  const { status, output } = await world.run(at, { env: { ...env, OUTSIDE }, during: async () => {
    await marked("cart.TestAdd");
    at.git("checkout", "-q", "fix");
    writeFileSync(`${OUTSIDE}fixed`, "");
    await marked("cart.read");
    at.git("checkout", "-q", "agent/cart");
    writeFileSync(`${OUTSIDE}back`, "");
  } });
  assert.deepEqual([status, world.saved.length], [0, before], output);
  assert.match(output, /the code changed while the tests ran/);
});

test("Go: skipped tests, skipped subtests and tests that share a name", async () => {
  const at = world.project({
    "cart/cart_test.go": goFile("cart", goTest("TestAdd", `t.Run("one", func(t *testing.T) {}); t.Run("two", func(t *testing.T) { t.Run("deep", func(t *testing.T) { t.Skip() }) })`) + goTest("TestLater", "t.Skip()") + goTest("TestParts", `t.Run("one", func(t *testing.T) {})`)),
    "till/till_test.go": goFile("till", goTest("TestAdd") + goTest("TestParts", `t.Run("one", func(t *testing.T) { t.Fail() })`)),
  });
  const { env } = await world.login();
  const { status, output } = await world.run(at, { env });
  assert.equal(status, 1, output);
  assert.deepEqual(outcomes(world.saved.at(-1)), { "cart TestParts": "passed", "till TestAdd": "passed", "till TestParts": "failed" });
  assert.equal(world.saved.at(-1).completion, "incomplete");
  const again = await world.run(at, { env, options: ["--rerun"] });
  assert.deepEqual(again.ran, ["cart.TestAdd", "cart.TestLater", "till.TestAdd", "till.TestParts"], again.output);
});

test("Go: a panic halfway names its test; the ones after it have no result", async () => {
  const at = world.project({ "cart/cart_test.go": goFile("cart", goTest("TestA") + goTest("TestB", `panic("boom")`) + goTest("TestC")) });
  const { status, output } = await world.run(at, await world.login());
  assert.equal(status, 1, output);
  assert.match(output, /boom/);
  assert.deepEqual([outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [{ "cart TestA": "passed", "cart TestB": "failed" }, "incomplete"]);
});

test("Go: when a test never finished, only a failure that really happened is recorded, and no pass of that package", async () => {
  for (const [what, dies, says] of [
    ["time limit", `time.Sleep(time.Hour)`, /test timed out after 5s/],
    ["time limit in a subtest", `t.Run("inside", func(t *testing.T) { time.Sleep(time.Hour) })`, /test timed out after 5s/],
    ["killed", `syscall.Kill(os.Getpid(), syscall.SIGKILL); time.Sleep(time.Minute)`, /signal: killed/],
    ["crash", `debug.SetMaxStack(1 << 20); var deep func(int) int; deep = func(n int) int { return deep(n+1) + 1 }; deep(0)`, /stack overflow/],
    // Without this limit on its own address space, it would take the whole machine's memory.
    ["out of memory", `limit := syscall.Rlimit{Cur: 1 << 30, Max: 1 << 30}; if err := syscall.Setrlimit(syscall.RLIMIT_AS, &limit); err != nil { t.Fatal(err) }; all := [][]byte{}; for { part := make([]byte, 1<<20); for i := range part { part[i] = 1 }; all = append(all, part) }`, /cannot allocate memory|out of memory/],
  ]) {
    const imports = [...(dies.includes("time.") ? ["time"] : []), ...(dies.includes("syscall.") ? ["syscall"] : []), ...(dies.includes("debug.") ? ["runtime/debug"] : [])];
    const at = world.project({
      "cart/cart_test.go": goFile("cart", goTest("TestEarly") + goTest("TestFails", `t.Error("wrong total")`) + goTest("TestDies", dies) + goTest("TestLate"), imports),
      "till/till_test.go": goFile("till", goTest("TestPay")),
    }, { unit: { ...unit, command: ["go", "test", "-timeout=5s", "./..."] } });
    const { env } = await world.login();
    const { status, output, ran } = await world.run(at, { env, command: ["go", "test", "-timeout=5s", "./..."] });
    assert.match(output, says, what);
    assert.deepEqual([status, ran, outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [1, ["cart.TestDies", "cart.TestEarly", "cart.TestFails", "till.TestPay"], { "cart TestFails": "failed", "till TestPay": "passed" }, "incomplete"], `${what}: ${output}`);
  }
});

test("Go: a package that breaks without naming a test records nothing of itself", async () => {
  const broken = {
    "doesn't compile": goTest("TestA") + goTest("TestB", "undefined()"),
    "a test stops the process": goTest("TestA") + goTest("TestB", "os.Exit(3)"),
    "fails after its tests": goTest("TestA") + `func TestMain(m *testing.M) { m.Run(); os.Exit(1) }\n`,
  };
  for (const [what, tests] of Object.entries(broken)) {
    const at = world.project({ "cart/cart_test.go": goFile("cart", tests), "till/till_test.go": goFile("till", goTest("TestPay")) });
    const { env } = await world.login();
    const { status, output } = await world.run(at, { env });
    assert.notEqual(status, 0, output);
    assert.deepEqual([outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [{ "till TestPay": "passed" }, "incomplete"], what);
    const next = await world.run(at, { env });
    assert.notEqual(next.status, 0, `${what}: the next run fails too`);
    assert.doesNotMatch(next.output, /already failed/);
  }
});

test("Go: a package that ends without running its tests isn't complete, and a hidden failure still fails", async () => {
  const early = world.project({ "cart/cart_test.go": goFile("cart", goTest("TestA") + `func TestMain(m *testing.M) { os.Exit(0) }\n`), "till/till_test.go": goFile("till", goTest("TestPay")) });
  const first = await world.run(early, await world.login());
  assert.deepEqual([first.status, world.saved.at(-1).completion], [0, "incomplete"], first.output);
  const hidden = world.project({ "cart/cart_test.go": goFile("cart", goTest("TestA", "t.Fail()") + `func TestMain(m *testing.M) { m.Run(); os.Exit(0) }\n`) });
  const second = await world.run(hidden, await world.login());
  assert.deepEqual([second.status, outcomes(world.saved.at(-1))], [1, { "cart TestA": "failed" }], second.output);
});

test("Go: two tests with one name in one package are never recorded", async () => {
  const outside = goFile("cart", goTest("TestAdd", "t.Fail()")).replace("package cart", "package cart_test");
  const at = world.project({ "cart/cart_test.go": goFile("cart", goTest("TestAdd") + goTest("TestPay")), "cart/outside_test.go": outside });
  const { env } = await world.login();
  const { status, ran, output } = await world.run(at, { env });
  assert.deepEqual([status, ran], [1, ["cart.TestAdd", "cart.TestAdd", "cart.TestPay"]], output);
  assert.deepEqual([outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [{ "cart TestPay": "passed" }, "incomplete"]);
  assert.equal((await world.run(at, { env })).status, 1, "it fails again");
});

test("Ctrl-C, which reaches every program at once, never records a failure or a complete run", async () => {
  const at = world.project({ "cart/cart_test.go": goFile("cart", goTest("TestA") + goTest("TestC", "time.Sleep(time.Hour)"), ["time"]) });
  const before = world.saved.length;
  const { status, output } = await world.run(at, { ...(await world.login()), detached: true, during: async (script) => {
    await until(() => existsSync(at.marks) && world.seen(at).includes("cart.TestC"));
    process.kill(-script.pid, "SIGINT");
  } });
  assert.equal(status, 130, output);
  await world.nothingLeft(at);
  assert.deepEqual(world.saved.slice(before), [], "nor a pass from the process that was stopped");
});

test("nothing is recorded when a committed link points outside the repository, or a submodule isn't checked out", async () => {
  const tests = { "sub/cart/cart_test.go": goFile("cart", goTest("TestAdd")) };
  const suites = { unit: { ...unit, folder: "sub" } };
  const prices = world.project({ price: "1", "more/price": "2" });
  const link = (target, where = "sub/price") => () => {
    const at = world.project({ ...tests, price: "1", ".gitignore": "build/\n" }, suites);
    symlinkSync(target, join(at.path, where));
    return at;
  };
  const submodule = (change) => () => {
    const at = world.project(tests, suites);
    at.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", prices.path, "prices");
    change(at);
    return at;
  };
  const ways = [
    [link("../../prices/price"), /`sub\/price`/],
    [link("/etc/hostname"), /`sub\/price`/],
    [link("sub/../..", "a \"b\" ü"), /`a "b" ü`/],
    [submodule((at) => at.git("submodule", "--quiet", "deinit", "-f", "prices")), /`prices`/],
    [link("../price"), null],
    [link("..", "sub/all"), null],
    [link("../build/not-there-yet"), null],
    [submodule(() => {}), null],
  ];
  for (const [make, reason] of ways) {
    const at = make();
    at.git("add", ".");
    at.git("commit", "-q", "--allow-empty", "-m", "more");
    const before = world.saved.length;
    const { status, ran, output } = await world.run(at, { ...(await world.login()), folder: "sub" });
    assert.deepEqual([status, ran, world.saved.length - before], [0, ["cart.TestAdd"], reason ? 0 : 1], `${make}: ${output}`);
    if (reason) assert.match(output, reason);
  }
});

for (const [how, stop] of Object.entries(waysToStop)) test(`Go: a run interrupted by ${how} saves only the passes of packages that ended, and leaves no program behind`, async () => {
  const at = world.project({
    "cart/cart_test.go": goFile("cart", goTest("TestA") + goTest("TestB", "t.Error()") + goTest("TestC", "time.Sleep(time.Hour)") + goTest("TestD"), ["time"]),
    "till/till_test.go": goFile("till", goTest("TestPay")),
  });
  const { env } = await world.login();
  const { status, output } = await world.run(at, { env, detached: true, during: async (script) => {
    let shown = "";
    script.stdout.on("data", (text) => { shown += text; });
    await until(() => shown.includes("ok  \texample.com/shop/till") && world.seen(at).includes("cart.TestC"));
    stop(script);
  } });
  assert.equal(status, 130, output);
  await world.nothingLeft(at);
  const run = world.saved.at(-1);
  assert.deepEqual([run.tree, run.completion, outcomes(run)], [at.tree, "interrupted", { "till TestPay": "passed" }], output);
  assert.equal((await world.check(at, { env })).stdout, "run\n");
});

test("Go: after an interrupted run, a test that breaks a later one in its package isn't left out", async () => {
  const at = world.project({ "cart/cart_test.go": goFile("cart", `var full bool\n${goTest("TestA", "full = true")}${goTest("TestB", `if os.Getenv("SLOW") != "" { time.Sleep(time.Hour) }`)}${goTest("TestC", `if full { t.Fatal("wrong total") }`)}`, ["time"]) });
  const { env } = await world.login();
  const stopped = await world.run(at, { env: { ...env, SLOW: "1" }, during: async (script) => {
    await until(() => existsSync(at.marks) && world.seen(at).includes("cart.TestB"));
    script.kill("SIGTERM");
  } });
  assert.equal(stopped.status, 130, stopped.output);
  const next = await world.run(at, { env });
  assert.deepEqual([next.status, next.ran], [1, ["cart.TestA", "cart.TestB", "cart.TestC"]], next.output);
});

test("a service that can't save, or is slow, changes nothing about the result", async (t) => {
  t.after(() => { delete world.answers.save; });
  const [good, bad] = [world.shop(), world.shop("t.Fail()")];
  const { env } = await world.login();
  const answers = {
    "500": (response) => response.writeHead(500).end("{}"),
    "413": (response) => response.writeHead(413).end("{}"),
    "silence": () => {},
  };
  for (const [what, answer] of Object.entries(answers)) {
    world.answers.save = answer;
    const started = Date.now();
    const [passed, failed] = await Promise.all([world.run(good, { env }), world.run(bad, { env })]);
    assert.deepEqual([passed.status, passed.ran, failed.status], [0, everything, 1], `${what}: ${passed.output}`);
    for (const { output } of [passed, failed]) {
      assert.match(output, /could not save/, what);
      assert.doesNotMatch(output, /no usable verdict/, what);
    }
    assert.ok(Date.now() - started < 30_000, what);
  }
});

test("in a GitHub job, it asks GitHub for a login itself, for the lookup and again for saving", async (t) => {
  const at = world.shop();
  const { env, repository } = await world.recorded(at, { "cart TestAdd": "passed" });
  const login = world.service.issuer.token(repository, { claims: { head_ref: "agent/from-github" } });
  const asked = [];
  const github = createServer((request, response) => {
    asked.push([request.url, request.headers.authorization]);
    response.end(JSON.stringify({ count: 1, value: login }));
  }).listen(0, "127.0.0.1");
  await once(github, "listening");
  t.after(() => github.close());
  const { status, ran, output } = await world.run(at, { env: {
    DEJAVU_URL: env.DEJAVU_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "for-this-job", ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${github.address().port}/token?api-version=2.0`,
    GITHUB_ACTIONS: "true", GITHUB_RUN_ATTEMPT: "1", GITHUB_HEAD_REF: "agent/from-github",
  } });
  assert.deepEqual([status, ran, world.saved.at(-1).branch], [0, everything.slice(1), "agent/from-github"], output);
  assert.deepEqual(asked, Array(2).fill(["/token?api-version=2.0&audience=https%3A%2F%2Fdejavu.wylynko.dev", "Bearer for-this-job"]));
  assert.ok(!output.includes("for-this-job") && !output.includes(login));
});

test("GitHub's login saves under its own branch, for every event our projects use", async () => {
  const main = { ref: "refs/heads/main", head_ref: "" };
  const jobs = [
    [{ event_name: "pull_request", ref: "refs/pull/7/merge", head_ref: "agent/deja/cart" }, "agent/deja/cart"],
    [{ event_name: "push", ...main }, "main"],
    [{ event_name: "workflow_dispatch", ref: "refs/heads/release/1.0", head_ref: "" }, "release/1.0"],
    [{ event_name: "schedule", ...main }, "main"],
    [{ event_name: "delete", ...main }, "main"],
    [{ event_name: "push", ref: "refs/tags/main", head_ref: "" }, null],
  ];
  const at = world.shop();
  at.git("checkout", "-q", "--detach"); // As actions/checkout leaves it.
  for (const [claims, branch] of jobs) {
    const { env, repository } = await world.login({ claims });
    const { status, output } = await world.run(at, { env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: claims.event_name, GITHUB_REF: claims.ref, GITHUB_HEAD_REF: claims.head_ref } });
    assert.equal(status, 0, output);
    assert.match(output, /saved 5 results/, claims.event_name);
    const { rows } = await world.service.database.query("select branch from runs join repositories on repositories.id = repository_id where github_id = $1", [repository.githubId]);
    assert.deepEqual(rows, [{ branch }], claims.event_name);
  }
});

test("a save under another branch than the login's is refused, and the tests' own result still counts", async () => {
  const at = world.shop(flaky);
  const { env, repository } = await world.login({ claims: { head_ref: "agent/another" } });
  const outside = `${at.path}.outside`;
  writeFileSync(outside, "");
  for (const [broken, expected] of [[{}, 0], [{ OUTSIDE: outside }, 1]]) {
    const { status, ran, output } = await world.run(at, { env: { ...env, ...broken } });
    assert.deepEqual([status, ran], [expected, everything], output);
    assert.match(output, /could not save the results: .*403/);
    assert.doesNotMatch(output, /saved \d+ results/);
  }
  const { rows } = await world.service.database.query("select 1 from runs join repositories on repositories.id = repository_id where github_id = $1", [repository.githubId]);
  assert.deepEqual(rows, []);
});

test("without a branch, as for a tag, the run is saved without one", async () => {
  const at = world.shop();
  at.git("checkout", "-q", "--detach");
  const { output } = await world.run(at, await world.login({ own: true }));
  assert.match(output, /saved 5 results/);
  assert.equal("branch" in world.saved.at(-1), false);
});

test("it works inside make and npm run", async () => {
  const script = `${join(import.meta.dirname, "../scripts/dejavu")} run --suite unit -- go test -count=1 ./...`;
  for (const program of ["make", "npm"]) {
    const at = world.project({
      "cart/cart_test.go": goFile("cart", goTest("TestAdd", flaky) + goTest("TestAddTwo")),
      Makefile: `test:\n\t${script}\n`,
      "package.json": JSON.stringify({ scripts: { test: script } }),
    });
    const { env: login } = await world.login();
    const env = { ...login, OUTSIDE: `${at.path}.outside` };
    const args = program === "make" ? ["test"] : ["run", "test"];
    const first = await world.run(at, { env, program, args });
    assert.deepEqual([first.status, first.ran.length], [0, 2], first.output);
    const second = await world.run(at, { env, program, args });
    assert.deepEqual([second.status, second.ran], [0, []], second.output);
    writeFileSync(env.OUTSIDE, "");
    const failing = await world.run(at, { env: { ...env, ...(await world.login()).env }, program, args });
    assert.notEqual(failing.status, 0, failing.output);
  }
});
