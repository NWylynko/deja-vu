// `dejavu run` around `node --test`: what counts as a pass, and what Node may leave out.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { leftFolders, outcomes, startWorld, until, waysToStop } from "./project.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

const language = `node@${process.versions.node}`;
const command = ["node", "--test", "*.test.mjs"];
const unit = { command, language };
const head = `import { appendFileSync, existsSync } from "node:fs";
import { after, before, describe, it, test } from "node:test";
const mark = (name) => appendFileSync(process.env.MARKS, name + "\\n");
const outside = existsSync(process.env.OUTSIDE ?? "/nowhere");
`;
const project = (files, suite = unit) => world.project(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, name.endsWith(".mjs") ? head + text : text])), { unit: suite });
const run = (at, more = {}) => world.run(at, { command, ...more });
/** Names without the place in the file. */
const titles = (saved) => Object.fromEntries(Object.entries(outcomes(saved)).map(([name, outcome]) => [name.replace(/:\d+:\d+(:\(\d+\))? /, " "), outcome]));

const cart = `test("adds", () => mark("adds"));
describe("removing", () => { it("one", () => mark("one")); it("all", () => mark("all")); });
test("pays", async (t) => { mark("pays"); await t.test("in cash", () => mark("cash")); });
`;

test("Node: passes are saved by file, place and title, and the next run runs nothing", async () => {
  const at = project({ "cart.test.mjs": cart, "till.test.mjs": `test("opens", () => mark("opens"));\n` });
  const { env } = await world.login();
  const first = await run(at, { env });
  assert.deepEqual([first.status, first.ran], [0, ["adds", "all", "cash", "one", "opens", "pays"]], first.output);
  assert.match(first.stdout, /✔ adds/, "people see Node's usual output");
  const saved = world.saved.at(-1);
  assert.deepEqual([saved.completion, saved.environment.language, outcomes(saved)], ["complete", language, {
    "cart.test.mjs:5:1 adds": "passed", "cart.test.mjs:6:1 removing": "passed", "cart.test.mjs:7:1 pays": "passed", "till.test.mjs:5:1 opens": "passed",
  }]);
  const second = await run(at, { env });
  assert.deepEqual([second.status, second.ran], [0, []], second.output);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
  const everything = await run(at, { env, options: ["--no-skip"] });
  assert.deepEqual([everything.status, everything.ran.length], [0, 6], everything.output);
});

test("Node: what passed is left out with its hooks, a failure stops the next run, and --rerun runs only its file", async () => {
  const at = project({ "cart.test.mjs": `describe("shipping", () => { before(() => mark("setup")); it("sends", () => { mark("sends"); if (outside) throw new Error("no van"); }); it("tracks", () => mark("tracks")); });\ntest("weighs", () => mark("weighs"));\n`, "till.test.mjs": cart });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  writeFileSync(env.OUTSIDE, "");
  const first = await run(at, { env });
  assert.deepEqual([first.status, titles(world.saved.at(-1))["cart.test.mjs shipping"], world.saved.at(-1).completion], [1, "failed", "complete"], first.output);
  assert.match(first.output, /no van/);
  const stopped = await run(at, { env });
  assert.deepEqual([stopped.status, stopped.ran], [1, []], stopped.output);
  assert.match(stopped.output, /shipping already failed/);
  const failing = await run(at, { env, options: ["--rerun"] });
  assert.deepEqual([failing.status, failing.ran], [1, ["sends", "setup", "tracks", "weighs"]], "a rerun that fails again still fails");
  rmSync(env.OUTSIDE);
  const rerun = await run(at, { env, options: ["--rerun"] });
  assert.deepEqual([rerun.status, rerun.ran], [0, ["sends", "setup", "tracks", "weighs"]], rerun.output);
  assert.match(rerun.output, /leaving out 3 tests/);
  // Node reports the three it left out as passed too. They didn't run, so they aren't results.
  assert.deepEqual([titles(world.saved.at(-1)), world.saved.at(-1).completion], [{ "cart.test.mjs shipping": "passed", "cart.test.mjs weighs": "passed" }, "complete"]);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
});

test("Node: a rerun doesn't leave out a passed test that breaks a later one in its file", async () => {
  const at = project({ "cart.test.mjs": `let used = false;\ntest("adds", () => { mark("adds"); used = true; });\ntest("pays", () => { mark("pays"); if (used) throw new Error("already used"); });\n`, "till.test.mjs": `test("opens", () => mark("opens"));\n` });
  const { env } = await world.login();
  assert.deepEqual((await run(at, { env })).ran, ["adds", "opens", "pays"]);
  const rerun = await run(at, { env, options: ["--rerun"] });
  assert.deepEqual([rerun.status, rerun.ran], [1, ["adds", "pays"]], rerun.output);
  assert.equal((await world.check(at, { env })).stdout, "failed\n");
});

test("Node: tests made in a loop share a line, and only the ones that passed are left out", async () => {
  const at = project({ "cart.test.mjs": `for (const n of [1, 2, 3, 4]) test("size " + n, () => { mark("size " + n); if (outside && n % 2 === 0) throw new Error("too big"); });\n` });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  writeFileSync(env.OUTSIDE, "");
  assert.equal((await run(at, { env })).status, 1);
  const [one, two, three, four] = ["", ":(1)", ":(2)", ":(3)"].map((counter, i) => `cart.test.mjs:5:31${counter} size ${i + 1}`);
  assert.deepEqual(outcomes(world.saved.at(-1)), { [one]: "passed", [two]: "failed", [three]: "passed", [four]: "failed" });
  const again = await run(at, { env: { ...env, ...await world.passesOf(world.saved.at(-1)) } });
  assert.deepEqual([again.status, again.ran], [1, ["size 2", "size 4"]], again.output);
});

test("Node: when a loop makes other tests than before, nothing is left out by mistake", async () => {
  // What the loop makes depends on something outside the code, such as the tools a machine has.
  const at = project({ "cart.test.mjs": `test("last", { skip: true }, () => {});
for (const n of outside ? ["a", "b"] : ["b", "c"]) test("tool " + n, () => { mark("tool " + n); if (n === "a") throw new Error("a is broken"); });\n` });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  assert.equal((await run(at, { env })).status, 0);
  writeFileSync(env.OUTSIDE, "");
  const before = world.saved.length;
  const second = await run(at, { env });
  assert.deepEqual([second.status, second.ran], [1, ["tool a", "tool b"]], second.output);
  assert.match(second.output, /tool a[^]*nothing is recorded/);
  assert.equal(world.saved.length, before);
});

test("Node: a file that ends itself has not passed, whatever Node says", async () => {
  for (const [what, exit] of Object.entries({
    "at once": `test("exits", () => { process.exit(0); });`,
    "after others were reported": `test("exits", async () => { await new Promise((resolve) => setTimeout(resolve, 300)); process.exit(0); });`,
    "before any test": `process.exit(0);`,
  })) {
    const at = project({ "cart.test.mjs": `test("early", () => mark("early"));\n${exit}\ntest("broken", () => { throw new Error("never seen"); });\n`, "till.test.mjs": `test("opens", () => mark("opens"));\n` });
    const { env } = await world.login();
    const first = await run(at, { env });
    assert.equal(first.status, 0, "that is what plain `node --test` says");
    assert.deepEqual([titles(world.saved.at(-1)), world.saved.at(-1).completion], [{ "till.test.mjs opens": "passed" }, "incomplete"], what);
    assert.match(first.output, /cart\.test\.mjs/);
    assert.equal((await world.check(at, { env })).stdout, "run\n", what);
    const second = await run(at, { env });
    assert.ok(!second.ran.includes("opens"), second.output);
  }
});

test("Node: a file that breaks without naming a test records nothing of itself", async () => {
  for (const [what, breaks] of Object.entries({
    "an exit status of its own": `process.on("exit", () => { process.exitCode = 3; });`,
    "an error outside a test": `throw new Error("boom");`,
    "a syntax error": `const = 1;`,
    "stopped": `test("stops", () => process.kill(process.pid, "SIGKILL"));`,
  })) {
    const at = project({ "cart.test.mjs": `test("early", () => mark("early"));\n${breaks}\n`, "till.test.mjs": `test("opens", () => {});\n` });
    const { env } = await world.login();
    const first = await run(at, { env });
    assert.equal(first.status, 1, `${what}: ${first.output}`);
    assert.ok(first.ran.length <= 1, `${what}: Node named the file, so there is no second run`);
    assert.deepEqual([titles(world.saved.at(-1)), world.saved.at(-1).completion], [{ "till.test.mjs opens": "passed" }, "incomplete"], what);
    const second = await run(at, { env });
    assert.equal(second.status, 1, what);
    assert.doesNotMatch(second.output, /already failed/);
  }
});

test("Node: when a hook at the top of a file fails, or a test leaves an error behind, no pass of that file is recorded, and a rerun can still pass", async () => {
  const later = `test("fails", async () => { mark("fails"); await new Promise((resolve) => setTimeout(resolve, 100)); if (outside) throw new Error("wrong total"); });\n`;
  for (const [what, body, failed] of [
    ["after()", `after(() => { if (outside) throw new Error("left behind"); });\ntest("skipped", { skip: true }, () => {});\n`, {}],
    ["after() next to a failure", `after(() => { if (outside) throw new Error("left behind"); });\n${later}`, { "cart.test.mjs fails": "failed" }],
    ["a late error next to a failure", `test("throws late", () => { mark("late"); setTimeout(() => { if (outside) throw new Error("stray"); }, 20); });\n${later}`, { "cart.test.mjs fails": "failed" }],
    ["a rejected promise next to a failure", `test("rejects late", () => { mark("late"); setTimeout(() => { if (outside) Promise.reject(new Error("stray")); }, 20); });\n${later}`, { "cart.test.mjs fails": "failed" }],
  ]) {
    const at = project({ "cart.test.mjs": `test("adds", () => mark("adds"));\n${body}`, "till.test.mjs": `test("opens", () => mark("opens"));\n` });
    const { env: login } = await world.login();
    const env = { ...login, OUTSIDE: `${at.path}.outside` };
    writeFileSync(env.OUTSIDE, "");
    const first = await run(at, { env });
    assert.deepEqual([first.status, first.ran.filter((name) => name === "adds").length, titles(world.saved.at(-1)), world.saved.at(-1).completion], [1, 1, { ...failed, "till.test.mjs opens": "passed" }, "incomplete"], `${what}: ${first.output}`);
    rmSync(env.OUTSIDE);
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran.includes("adds"), rerun.ran.includes("opens")], [0, true, false], `${what}: ${rerun.output}`);
    assert.equal((await world.check(at, { env })).stdout, what === "after()" ? "run\n" : "passed\n", what);
  }
});

test("Node: a test that hits its own time limit fails the run but isn't recorded, nor is what shares its process", async () => {
  const slow = `if (outside) await new Promise((resolve) => setTimeout(resolve, 2000));`;
  const limit = `{ timeout: 200 }`;
  for (const [what, hangs] of Object.entries({
    "a test": `test("hangs", ${limit}, async () => { mark("hangs"); ${slow} });`,
    "a test inside another": `test("hangs", async (t) => { mark("hangs"); await t.test("inside", ${limit}, async () => { ${slow} }); });`,
    "next to a failure in the same group": `describe("hangs", () => { it("inside", ${limit}, async () => { mark("hangs"); ${slow} }); it("fails", () => { if (outside) throw new Error("wrong"); }); });`,
    "a whole group": `describe("hangs", ${limit}, () => { it("inside", async () => { mark("hangs"); ${slow} }); });`,
    "a hook": `describe("hangs", () => { before(async () => { mark("hangs"); ${slow} }, ${limit}); it("inside", () => {}); });`,
    "a hook for each test": `describe("hangs", () => { beforeEach(async () => { mark("hangs"); ${slow} }, ${limit}); it("inside", () => {}); });`,
  })) {
    const at = project({
      "cart.test.mjs": `import { beforeEach } from "node:test";\ntest("early", () => mark("early"));
test("fails", () => { mark("fails"); if (outside) throw new Error("wrong total"); });
test("gives up", async (t) => { mark("gives up"); await t.waitFor(() => { if (outside) throw new Error("not yet"); }, { timeout: 100 }); });
${hangs}\ntest("late", () => { mark("late"); if (outside) throw new Error("still busy"); });\n`,
      "till.test.mjs": `test("opens", () => mark("opens"));\n`,
    });
    const { env: login } = await world.login();
    const env = { ...login, OUTSIDE: `${at.path}.outside` };
    writeFileSync(env.OUTSIDE, "");
    const first = await run(at, { env });
    assert.deepEqual([first.status, first.ran, titles(world.saved.at(-1)), world.saved.at(-1).completion], [1, ["early", "fails", "gives up", "hangs", "late", "opens"],
      { "cart.test.mjs fails": "failed", "cart.test.mjs gives up": "failed", "till.test.mjs opens": "passed" }, "incomplete"], `${what}: ${first.output}`);
    rmSync(env.OUTSIDE);
    const second = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([second.status, second.ran, world.saved.at(-1).completion], [0, ["early", "fails", "gives up", "hangs", "late"], "complete"], `${what}: ${second.output}`);
  }
});

test("Node: a file whose process crashed or ran out of memory records nothing, and a failure in another file still counts", async () => {
  for (const [what, dies] of Object.entries({
    "a crash": `process.abort();`,
    "out of memory": `const all = []; for (;;) all.push(new Array(1000).fill({}).map(() => ({})));`,
  })) {
    const at = project({
      "cart.test.mjs": `test("early", () => mark("early"));\ntest("fails", () => { throw new Error("wrong total"); });\ntest("dies", () => { mark("dies"); ${dies} });\n`,
      "till.test.mjs": `test("opens", () => mark("opens"));\ntest("jams", () => { throw new Error("jammed"); });\n`,
      ".gitignore": "core*\n",
    });
    const { env } = await world.login();
    // Without this limit, running out of memory would take the whole machine's.
    const { status, ran, output } = await run(at, { env: { ...env, NODE_OPTIONS: "--max-old-space-size=60" } });
    if (what === "out of memory") assert.match(output, /heap out of memory/);
    assert.deepEqual([status, ran, titles(world.saved.at(-1)), world.saved.at(-1).completion], [1, ["dies", "early", "opens"], { "till.test.mjs opens": "passed", "till.test.mjs jams": "failed" }, "incomplete"], `${what}: ${output}`);
  }
});

test("Node: when Node fails without naming a test, the plain command decides and nothing is recorded", async () => {
  // Node writes the rerun file at the very end, which fails if a test put a folder in its place.
  const inTheWay = `import { mkdirSync, rmSync } from "node:fs";
test("adds", () => mark("adds"));
test("in the way", () => { const file = process.execArgv.find((arg) => arg.startsWith("--test-rerun-failures="))?.split("=")[1]; if (file) { rmSync(file); mkdirSync(file); } });\n`;
  for (const more of ["", `test("skipped", { skip: true }, () => {});\n`]) {
    const at = project({ "cart.test.mjs": inTheWay + more });
    const { env, repository } = await world.login();
    await world.record(at, repository, {}, { environment: { os: "linux", arch: process.arch, language }, results: [{ name: "cart.test.mjs:6:1 adds", outcome: "passed", milliseconds: 1 }] });
    const before = world.saved.length;
    for (let i = 0; i < 2; i++) {
      const { status, output, ran } = await run(at, { env });
      assert.match(output, /leaving out 1 tests/);
      // Newer versions of Node 24 stop our reporter too, so the reason differs.
      assert.match(output, /\.\n.*nothing is recorded/);
      assert.deepEqual([status, ran], [0, ["adds"]], output);
      assert.equal((await world.check(at, { env })).stdout, "run\n");
    }
    assert.equal(world.saved.length, before);
  }
});

test("Node: an exit status that a complete report doesn't explain means a plain run, also with a skipped test", async () => {
  // Only the process that has our reporter ends with 3, as if we had caused it.
  const exits = `if (process.execArgv.some((arg) => arg.includes("reporter.mjs"))) process.on("exit", () => { process.exitCode = 3; });\n`;
  const command = ["node", "--require=./exits.js", "--test", "*.test.mjs"];
  for (const more of ["", `test("skipped", { skip: true }, () => {});\n`]) {
    const at = project({ "exits.js": exits, "cart.test.mjs": `test("adds", () => mark("adds"));\n${more}` }, { command, language });
    const { env } = await world.login();
    const before = world.saved.length;
    const { status, output, ran } = await run(at, { env, command });
    assert.match(output, /Node failed without naming a test or a file\.\n.*nothing is recorded/);
    assert.deepEqual([status, ran], [0, ["adds", "adds"]], output);
    assert.equal(world.saved.length, before);
  }
});

/** Breaks our reporter, and nothing else, when it writes line `number` of its report. Only `--require` reaches it: Node loads `--import` in the test files alone. */
const breakReporter = (number) => `let left = ${number};
const { stringify } = JSON;
JSON.stringify = (...args) => { if (new Error().stack.includes("reporter.mjs") && --left === 0) throw new Error("the reporter broke"); return stringify(...args); };\n`;

test("Node: when our own report breaks, the plain command decides and nothing is recorded", async () => {
  // A folder where our report should go. Never a device such as /dev/full: reading that never ends.
  const inTheWay = join(world.folder, "in-the-way");
  mkdirSync(inTheWay);
  symlinkSync(join(world.realTool, "dejavu"), join(inTheWay, "dejavu"));
  writeFileSync(join(inTheWay, "mktemp"), `#!/bin/sh\nfolder=$(/usr/bin/mktemp "$@") && mkdir "$folder/report" && echo "$folder"\n`, { mode: 0o755 });
  const breaking = ["node", "--require=./break.js", "--test", "*.test.mjs"];
  for (const [what, more, suite, cause] of [["a report that can't be written", { tool: inTheWay }, unit, /EISDIR/], ["a reporter that breaks", { command: breaking }, { command: breaking, language }, /the reporter broke/]]) {
    for (const [body, status, outcome] of [["", 0, "passes"], [`throw new Error("boom");`, 1, "fails"]]) {
      const at = project({ "break.js": breakReporter(1), "cart.test.mjs": `test("adds", () => { mark("adds"); ${body} });\n` }, suite);
      const { env } = await world.login();
      const before = world.saved.length;
      const first = await run(at, { env, ...more });
      assert.match(first.output, cause, what);
      assert.match(first.output, /Node's report has no end\.\n.*nothing is recorded/, what);
      // Node can stop before the first run gets to the test.
      assert.deepEqual([first.status, [...new Set(first.ran)]], [status, ["adds"]], `${what}, a project that ${outcome}: ${first.output}`);
      assert.equal(world.saved.length, before, what);
      assert.equal((await world.check(at, { env })).stdout, "run\n", what);
    }
  }
});

test("Node: a failure that the report names counts without a second run, even if the report breaks after it", async () => {
  const breaking = ["node", "--require=./break.js", "--test", "--test-concurrency=1", "*.test.mjs"];
  const at = project({
    "break.js": breakReporter(4), // The first file has three lines.
    "a.test.mjs": `test("adds", () => { mark("adds"); throw new Error("boom"); });\n`,
    "b.test.mjs": `test("pays", () => mark("pays"));\n`,
  }, { command: breaking, language });
  const { env } = await world.login();
  const { status, ran, output } = await run(at, { env, command: breaking });
  assert.match(output, /the reporter broke/);
  assert.notEqual(status, 0, output);
  assert.deepEqual(ran, ["adds", "pays"], output);
  assert.deepEqual([titles(world.saved.at(-1)), world.saved.at(-1).completion], [{ "a.test.mjs adds": "failed" }, "incomplete"]);
  assert.equal((await world.check(at, { env })).stdout, "failed\n");
});

test("Node: no temporary files stay behind", async () => {
  const at = project({ "cart.test.mjs": `test("adds", () => { if (outside) throw new Error("x"); });\n` });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside`, TMPDIR: mkdtempSync(join(world.folder, "tmp-")) };
  writeFileSync(env.OUTSIDE, "");
  for (const options of [[], [], ["--rerun"], ["--no-skip"]]) {
    await run(at, { env, options });
    assert.deepEqual(readdirSync(env.TMPDIR).filter((name) => !name.startsWith("node-")), [], options.join());
  }
});

test("Node: skipped and to-do tests are never recorded, nor is a test with one inside", async () => {
  const at = project({ "cart.test.mjs": `test("fine", () => mark("fine"));
test("skipped", { skip: true }, () => {});
test("skips itself", (t) => { mark("skips itself"); t.skip("no network"); });
test("to do", { todo: true }, () => { throw new Error("not yet"); });
describe("group", () => { it("runs", () => mark("runs")); it("doesn't", { skip: true }, () => {}); });
test("parent", async (t) => { mark("parent"); await t.test("child", { todo: true }, () => {}); });\n` });
  const { env } = await world.login();
  const first = await run(at, { env });
  assert.equal(first.status, 0, first.output);
  assert.deepEqual([titles(world.saved.at(-1)), world.saved.at(-1).completion], [{ "cart.test.mjs fine": "passed" }, "incomplete"]);
  const second = await run(at, { env });
  assert.deepEqual([second.status, second.ran], [0, ["parent", "runs", "skips itself"]], second.output);
  assert.equal((await world.check(at, { env })).stdout, "run\n");
});

test("Node: tests that come from another file are never recorded or left out", async () => {
  const shared = `export const shared = () => test("shared", () => { mark("shared"); if (process.argv[1].endsWith("till.test.mjs")) throw new Error("till only"); });\n`;
  const at = project({ "shared.mjs": shared, "cart.test.mjs": `import { shared } from "./shared.mjs";\nshared();\ntest("adds", () => mark("adds"));\n`, "till.test.mjs": `import { shared } from "./shared.mjs";\nshared();\n` });
  const { env } = await world.login();
  const first = await run(at, { env });
  assert.deepEqual([first.status, titles(world.saved.at(-1)), world.saved.at(-1).completion], [1, { "cart.test.mjs adds": "passed" }, "incomplete"], first.output);
  const second = await run(at, { env });
  assert.deepEqual([second.status, second.ran], [1, ["shared", "shared"]], second.output);

  // One test file loads another. The same test passes in its own process and fails in the other.
  const loading = project({ "cart.test.mjs": `test("adds", () => { mark("adds"); if (!process.argv[1].endsWith("cart.test.mjs")) throw new Error("not here"); });\n`, "till.test.mjs": `import "./cart.test.mjs";\ntest("opens", () => mark("opens"));\n` });
  const login = await world.login();
  assert.equal((await run(loading, { ...login, command: ["node", "--test", "cart.test.mjs"] })).status, 0);
  assert.deepEqual(titles(world.saved.at(-1)), { "cart.test.mjs adds": "passed" });
  const both = await run(loading, login);
  assert.equal(both.status, 1, both.output);
  assert.match(both.output, /not here/);
});

test("Node: a rerun file that a test breaks never makes a pass", async () => {
  const breaks = `test("breaks it", () => { const flag = process.execArgv.find((arg) => arg.startsWith("--test-rerun-failures=")); if (flag) writeFileSync(flag.split("=")[1], "{broken"); });\n`;
  const at = project({ "a.test.mjs": `import { writeFileSync } from "node:fs";\ntest("passes", () => mark("passes"));\ntest("later", { skip: true }, () => {});\n${breaks}`, "b.test.mjs": `test("opens", () => { mark("opens"); if (outside) throw new Error("jammed"); });\n` }, { ...unit, command: ["node", "--test", "--test-concurrency=1", "*.test.mjs"] });
  const slow = ["node", "--test", "--test-concurrency=1", "*.test.mjs"];
  const { env: login, repository } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  writeFileSync(env.OUTSIDE, "");
  // Only one pass is known, so Node gets a rerun file and the breaking test runs.
  await world.record(at, repository, {}, { environment: { os: "linux", arch: process.arch, language }, results: [{ name: "a.test.mjs:6:1 passes", outcome: "passed", milliseconds: 1 }] });
  const { status, output } = await run(at, { env, command: slow });
  assert.equal(status, 1, output);
  for (const name of Object.keys(outcomes(world.saved.at(-1)))) assert.doesNotMatch(name, /opens/);
});

test("Node: programs that a test starts get none of our flags and can't change the report", async () => {
  const inner = `import { test } from "node:test";\ntest("inner", () => { throw new Error("inner"); });\n`;
  const at = project({
    "cart.test.mjs": `import { execFileSync, spawnSync } from "node:child_process";
test("starts Node", () => { const { NODE_TEST_CONTEXT, ...env } = process.env; mark(String(env.NODE_OPTIONS)); if (spawnSync(process.execPath, ["--test", "inner.js"], { env }).status !== 1) throw new Error("inner should fail"); });
test("adds", () => mark("adds"));\n`,
    "inner.js": inner, "package.json": `{"type":"module"}`,
  });
  const { env } = await world.login();
  const { status, ran, output } = await run(at, { env });
  assert.deepEqual([status, ran], [0, ["adds", "undefined"]], output);
  assert.deepEqual([titles(world.saved.at(-1)), world.saved.at(-1).completion], [{ "cart.test.mjs starts Node": "passed", "cart.test.mjs adds": "passed" }, "complete"]);
});

test("Node: fewer files share results but never complete the suite; other flags and NODE_OPTIONS mean a plain run", async () => {
  const at = project({ "cart.test.mjs": `test("adds", () => mark("adds"));\n`, "till.test.mjs": `test("opens", () => { mark("opens"); if (outside) throw new Error("jammed"); });\n` });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  writeFileSync(env.OUTSIDE, "");
  assert.equal((await run(at, { env, command: ["node", "--test", "till.test.mjs"] })).status, 1);
  const part = await run(at, { env, command: ["node", "--test", "./cart.test.mjs"] });
  assert.deepEqual([part.status, part.ran, world.saved.at(-1).completion], [0, ["adds"], "incomplete"], "the failure is in the other file");
  assert.deepEqual((await run(at, { env, command: ["node", "--test", "till.test.mjs"] })).ran, []);
  rmSync(env.OUTSIDE);
  const before = world.saved.length;
  for (const [says, more] of [
    [/isn't a flag/, { command: ["node", "--test", "--test-name-pattern=adds|opens", "*.test.mjs"] }],
    [/isn't a flag/, { command: ["node", "--test", "--test-force-exit", "*.test.mjs"] }],
    [/dejavu\.json/, { command: ["node", "--test", "--no-warnings", "*.test.mjs"] }],
    [/dejavu\.json/, { command: ["node", "--test"] }],
    [/NODE_OPTIONS/, { env: { ...env, NODE_OPTIONS: "--test-name-pattern=adds" }, ran: ["adds"] }],
  ]) {
    const { status, output, ran } = await run(at, { env, ...more });
    assert.deepEqual([status, ran], [0, more.ran ?? ["adds", "opens"]], output);
    assert.match(output, says);
  }
  assert.equal(world.saved.length, before);
});

// The script stops the program that `dejavu` names as the test command. It must never name its own helpers.
for (const [helper, slow] of Object.entries({
  rm: `sleep 0.5; exec "$real" "$@"`,
  mktemp: `"$real" "$@"; echo made >> "$MADE"; sleep 0.5`,
})) test(`Node: no temporary folder stays behind if a run is stopped while ${helper} is at work`, async () => {
  const at = project({ "a.test.mjs": `test("waits", async () => { mark("waits"); await new Promise((resolve) => setTimeout(resolve, 3_600_000)); });\n` });
  const tool = mkdtempSync(join(world.folder, "slow-"));
  symlinkSync(join(world.realTool, "dejavu"), join(tool, "dejavu"));
  const real = execFileSync("sh", ["-c", `command -v ${helper}`], { encoding: "utf8" }).trim();
  writeFileSync(join(tool, helper), `#!/bin/sh\nreal=${real}\n${slow}\n`, { mode: 0o755 });
  const TMPDIR = mkdtempSync(join(world.folder, "tmp-")), MADE = `${at.path}.made`;
  const { env } = await world.login();
  const { status, output } = await run(at, { tool, env: { ...env, TMPDIR, MADE }, during: async (script) => {
    // The script makes the first folder, and `dejavu` the second one.
    await until(() => helper === "rm" ? existsSync(at.marks) : existsSync(MADE) && readFileSync(MADE, "utf8") === "made\nmade\n");
    script.kill("SIGTERM");
  } });
  assert.equal(status, 130, output);
  assert.deepEqual(leftFolders(TMPDIR), {});
});

// Files would otherwise be written to the top of the disk, which only a missing permission prevents.
test("Node: if mktemp says that all is well but names no folder, every test runs and the last line says so", async () => {
  const at = project({ "a.test.mjs": `test("adds", () => mark("adds"));\n` });
  const real = execFileSync("sh", ["-c", "command -v mktemp"], { encoding: "utf8" }).trim();
  const { env } = await world.login();
  const before = world.saved.length;
  for (const [whose, mktemp, reason] of [
    ["the script's", `exit 0`, /there is no temporary folder/],
    ["dejavu's", `if [ -e "$MADE" ]; then exit 0; fi; : > "$MADE"; exec ${real} "$@"`, /`mktemp` made no folder/],
    ["dejavu's, by a relative name", `if [ -e "$MADE" ]; then echo somewhere; exit 0; fi; : > "$MADE"; exec ${real} "$@"`, /`mktemp` made no folder/],
  ]) {
    const tool = mkdtempSync(join(world.folder, "bad-"));
    symlinkSync(join(world.realTool, "dejavu"), join(tool, "dejavu"));
    writeFileSync(join(tool, "mktemp"), `#!/bin/sh\n${mktemp}\n`, { mode: 0o755 });
    const { status, ran, output } = await run(at, { tool, env: { ...env, MADE: join(tool, "made") } });
    assert.deepEqual([status, ran, world.saved.length], [0, ["adds"], before], `${whose}: ${output}`);
    assert.match(output.trimEnd().split("\n").at(-1), /Nothing was recorded/, whose);
    assert.match(output.trimEnd().split("\n").at(-1), reason, whose);
  }
});

for (const [how, stop] of Object.entries(waysToStop)) test(`Node: a run interrupted by ${how} saves the files that ended, and leaves no program behind`, async () => {
  const at = project({ "a.test.mjs": `test("adds", () => mark("adds"));\n`, "b.test.mjs": `test("early", () => {});\ntest("waits", async () => { mark("waits"); await new Promise((resolve) => setTimeout(resolve, 3_600_000)); });\n` });
  const { env } = await world.login();
  const { status, output } = await run(at, { env, detached: true, during: async (script) => {
    await until(() => existsSync(at.marks) && world.seen(at).length === 2);
    await new Promise((resolve) => setTimeout(resolve, 500)); // Node's own reporting takes a moment.
    stop(script);
  } });
  assert.equal(status, 130, output);
  await world.nothingLeft(at);
  assert.deepEqual([titles(world.saved.at(-1)), world.saved.at(-1).completion], [{ "a.test.mjs adds": "passed" }, "interrupted"]);
});
