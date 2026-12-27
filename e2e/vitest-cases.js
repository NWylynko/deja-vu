// `dejavu run` around `vitest run`: what counts as a pass, and what is left out. Each major version it supports has a
// file that makes these tests, so that they can run side by side. The call to `test` has to be in that file: `dejavu`
// never records a test that comes from another one.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { leftFolders, outcomes, startWorld, until, waysToStop } from "./project.js";

const language = `node@${process.versions.node}`;
const command = ["vitest", "run"];
const head = `import { appendFileSync, existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
const mark = (name) => appendFileSync(process.env.MARKS, name + "\\n");
const outside = existsSync(process.env.OUTSIDE ?? "/nowhere");
`;
/** Fails while the file OUTSIDE is there, which isn't part of the code. */
const jammed = (name) => `test("${name}", () => { mark("${name}"); if (outside) throw new Error("jammed"); });\n`;
const fine = (...names) => names.map((name) => `test("${name}", () => mark("${name}"));\n`).join("");

const world = await startWorld();
after(() => world.stop());

/** Every test, as its name and its body. */
export function vitestCases(version, folder) {
  const installed = realpathSync(join(import.meta.dirname, folder, "vitest"));
  const tool = mkdtempSync(join(world.folder, "tool-"));
  symlinkSync(join(world.realTool, "dejavu"), join(tool, "dejavu"));
  symlinkSync(join(installed, "vitest.mjs"), join(tool, "vitest"));
  const project = (files, suite = { command, language }) => {
    const all = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, /\.test\.\w+$/.test(name) ? head + text : text]));
    const at = world.project({ "package.json": `{"type":"module"}`, ".gitignore": "node_modules\n", ...all }, { unit: suite });
    mkdirSync(join(at.path, "node_modules"));
    symlinkSync(installed, join(at.path, "node_modules/vitest"));
    return at;
  };
  const run = (at, more = {}) => world.run(at, { tool, command, ...more });
  const last = () => [outcomes(world.saved.at(-1)), world.saved.at(-1).completion];
  /** A login, and OUTSIDE in place until `clear`. */
  const jam = async (at) => {
    const { env, repository } = await world.login();
    const OUTSIDE = `${at.path}.outside`;
    writeFileSync(OUTSIDE, "");
    return { env: { ...env, OUTSIDE }, repository, clear: () => rmSync(OUTSIDE) };
  };
  const cases = [];
  const vitest = (what, body) => cases.push([`${version}: ${what}`, body]);

  vitest("passes are saved by file and full title, and the next run runs nothing", async () => {
    const at = project({
      "cart.test.js": `${fine("adds")}describe("removing", () => { ${fine("one")} test.each([2, 3])("%i at once", (n) => mark("many " + n)); });\n`,
      "lib/[till] {a,b}.test.js": fine("opens"),
    });
    const { env } = await world.login();
    const first = await run(at, { env });
    assert.deepEqual([first.status, first.ran], [0, ["adds", "many 2", "many 3", "one", "opens"]], first.output);
    assert.match(first.stdout, /Test Files .*2 passed/, "people see Vitest's usual output");
    assert.deepEqual([...last(), world.saved.at(-1).environment.language], [{
      "cart.test.js > adds": "passed", "cart.test.js > removing > one": "passed", "cart.test.js > removing > 2 at once": "passed", "cart.test.js > removing > 3 at once": "passed", "cart.test.js (4 tests)": "passed",
      "lib/[till] {a,b}.test.js > opens": "passed", "lib/[till] {a,b}.test.js (1 tests)": "passed",
    }, "complete", language]);
    const second = await run(at, { env });
    assert.deepEqual([second.status, second.ran], [0, []], second.output);
    assert.equal((await world.check(at, { env })).stdout, "passed\n");
    const everything = await run(at, { env, options: ["--no-skip"] });
    assert.deepEqual([everything.status, everything.ran.length], [0, 5], everything.output);
  });

  vitest("a failure stops the next run; --rerun runs only its file, and doesn't load one that only has passes", async () => {
    const at = project({
      "cart.test.js": `mark("loads cart");\n${fine("adds")}describe("shipping", () => { beforeEach(() => mark("hook")); ${jammed("sends")} ${fine("tracks")} });\n`,
      "lib/[till] {a,b}.test.js": `mark("loads till");\n${fine("opens")}`,
      "lib/t.test.js": `mark("loads t");\n${jammed("counts")}`, // `[till]` as a pattern would match this one.
    });
    const { env, clear } = await jam(at);
    const first = await run(at, { env });
    assert.deepEqual([first.status, ...last()], [1, {
      "cart.test.js > adds": "passed", "cart.test.js > shipping > sends": "failed", "cart.test.js > shipping > tracks": "passed",
      "lib/[till] {a,b}.test.js > opens": "passed", "lib/[till] {a,b}.test.js (1 tests)": "passed", "lib/t.test.js > counts": "failed",
    }, "complete"], first.output);
    assert.match(first.output, /jammed/);
    const stopped = await run(at, { env });
    assert.deepEqual([stopped.status, stopped.ran], [1, []], stopped.output);
    assert.match(stopped.output, /cart\.test\.js > shipping > sends already failed/);
    assert.equal((await world.check(at, { env })).stdout, "failed\n");
    const partly = { ...env, ...await world.passesOf(world.saved.at(-1)) };
    const both = ["adds", "counts", "hook", "hook", "loads cart", "loads t", "sends", "tracks"];
    const failing = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([failing.status, failing.ran], [1, both], failing.output);
    clear();
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran, last()[1]], [0, both, "complete"], rerun.output);
    assert.match(rerun.output, /leaving out 1 tests/);
    assert.equal((await world.check(at, { env })).stdout, "passed\n");

    // With passes and no failure, single tests are left out too.
    const rest = await run(at, { env: partly });
    assert.deepEqual([rest.status, rest.ran], [0, ["counts", "hook", "loads cart", "loads t", "sends"]], rest.output);
    assert.match(rest.output, /leaving out 3 tests/);
    // What was left out isn't a result, but its file is known to be whole now.
    assert.deepEqual(last(), [{
      "cart.test.js > shipping > sends": "passed", "cart.test.js (3 tests)": "passed", "lib/t.test.js > counts": "passed", "lib/t.test.js (1 tests)": "passed",
    }, "complete"]);
  });

  vitest("a rerun doesn't leave out a passed test that breaks a later one in its process", async () => {
    for (const [what, config, ran] of [["each file has its own", "{}", ["adds", "pays"]], ["one for all files", "{ isolate: false, fileParallelism: false }", ["adds", "opens", "pays"]]]) {
      const at = project({
        "vitest.config.js": `export default { test: ${config} };\n`,
        "cart.test.js": `let used = false;\ntest("adds", () => { mark("adds"); used = true; });\ntest("pays", () => { mark("pays"); if (used) throw new Error("already used"); });\n`,
        "till.test.js": fine("opens"),
      });
      const { env } = await world.login();
      assert.deepEqual((await run(at, { env })).ran, ["adds", "opens", "pays"]);
      const rerun = await run(at, { env, options: ["--rerun"] });
      assert.deepEqual([rerun.status, rerun.ran], [1, ran], `${what}: ${rerun.output}`);
      assert.equal((await world.check(at, { env })).stdout, "failed\n");
    }
  });

  vitest("a file's old pass doesn't hide a newer failure in it", async () => {
    const at = project({ "cart.test.js": fine("adds") + jammed("pays"), "till.test.js": `test.skip("later", () => {});\n` });
    const { env, clear } = await jam(at);
    clear();
    assert.equal((await run(at, { env })).status, 0);
    writeFileSync(env.OUTSIDE, "");
    assert.equal((await run(at, { env, options: ["--no-skip"] })).status, 1);
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran], [1, ["adds", "pays"]], rerun.output);
  });

  vitest("skipped, to-do and retried tests are never recorded, and their file is loaded again", async () => {
    const at = project({ "cart.test.js": `${fine("adds")}
test.skip("skipped", () => {}); test.todo("to do"); test("skips itself", (t) => { mark("skips itself"); t.skip("no network"); });
let tries = 0; test("flaky", { retry: 2 }, () => { mark("flaky"); if (tries++ === 0) throw new Error("first"); });
describe.skip("group", () => { ${fine("inside")} });
test("same name", () => mark("same 1")); test("same name", () => mark("same 2"));\n`, "till.test.js": fine("opens") });
    const { env } = await world.login();
    const first = await run(at, { env });
    assert.equal(first.status, 0, first.output);
    assert.deepEqual(last(), [{ "cart.test.js > adds": "passed", "till.test.js > opens": "passed", "till.test.js (1 tests)": "passed" }, "incomplete"]);
    const second = await run(at, { env });
    assert.deepEqual([second.status, second.ran], [0, ["flaky", "flaky", "same 1", "same 2", "skips itself"]], second.output);
    assert.equal(world.saved.at(-1).completion, "incomplete");
    assert.equal((await world.check(at, { env })).stdout, "run\n");
  });

  vitest("a file that breaks without naming a test records no pass of itself, and is never a pass", async () => {
    for (const [what, breaks] of Object.entries({
      "a syntax error": `const = 1;`,
      "an error while loading": `throw new Error("boom");`,
      "beforeAll": `beforeAll(() => { throw new Error("boom"); });`,
      "afterAll": `describe("group", () => { afterAll(() => { throw new Error("boom"); }); ${fine("in group")} });`,
    })) {
      const at = project({ "cart.test.js": `${fine("early")}${breaks}\n`, "till.test.js": fine("opens") });
      const { env } = await world.login();
      const first = await run(at, { env });
      assert.equal(first.status, 1, `${what}: ${first.output}`);
      assert.equal(first.ran.filter((name) => name === "opens").length, 1, `${what}: Vitest named the file, so there is no second run`);
      assert.deepEqual(last(), [{ "till.test.js > opens": "passed", "till.test.js (1 tests)": "passed" }, "incomplete"], what);
      const second = await run(at, { env });
      assert.deepEqual([second.status, second.ran.includes("opens")], [1, false], `${what}: ${second.output}`);
      assert.doesNotMatch(second.output, /already failed/);
    }
  });

  vitest("a process that ends, is killed or runs out of memory is never a pass, nor is an error outside the tests", async () => {
    for (const [what, breaks] of Object.entries({
      "ends with status 0": `process.reallyExit(0);`,
      "killed": `process.kill(process.pid, "SIGKILL");`,
      "out of memory": `const all = []; for (;;) all.push(new Array(1000).fill({}).map(() => ({})));`,
      "an unhandled rejection": `Promise.reject(new Error("nobody waits"));`,
    })) {
      // Without this limit, running out of memory would take the whole machine's.
      const limit = `export default { test: { execArgv: ["--max-old-space-size=60"] } };\n`;
      const at = project({ "vitest.config.js": limit, "cart.test.js": `${fine("early")}test("breaks", async () => { mark("breaks"); ${breaks} });\n`, "till.test.js": fine("opens") });
      const { env } = await world.login();
      const saved = world.saved.length;
      const { status, ran, output } = await run(at, { env });
      assert.equal(status, 1, `${what}: ${output}`);
      if (what === "out of memory") assert.match(output, /heap out of memory/);
      assert.equal(ran.filter((name) => name === "breaks").length, 1, `${what}: no second run`);
      assert.equal(world.saved.length, saved, `${what}: any test can be to blame, so nothing is recorded`);
      assert.equal((await world.check(at, { env })).stdout, "run\n", what);
    }
    // Vitest turns `process.exit` into an error, so that test fails under its own name.
    const at = project({ "cart.test.js": `${fine("early")}test("exits", () => { process.exit(0); });\n` });
    const { env } = await world.login();
    const { status, output } = await run(at, { env });
    assert.deepEqual([status, last()[0]], [1, { "cart.test.js > early": "passed", "cart.test.js > exits": "failed" }], output);
  });

  vitest("a test that hits its own time limit fails the run but isn't recorded, nor is what shares its process", async () => {
    const slow = `if (outside) await new Promise((resolve) => setTimeout(resolve, 2000));`;
    for (const [what, hangs, config = "{}"] of [
      ["a test", `test("hangs", { timeout: 200 }, async () => { mark("hangs"); ${slow} });`],
      ["a test that is tried again", `test("hangs", { timeout: 200, retry: 1 }, async () => { if (!outside) mark("hangs"); ${slow} });`],
      ["a hook", `describe("group", () => { beforeAll(async () => { mark("hangs"); ${slow} }, 200); test("inside", () => {}); });`],
      ["a hook for each test", `describe("group", () => { beforeEach(async () => { mark("hangs"); ${slow} }, 200); test("inside", () => {}); });`],
      ["one process for all files", `test("hangs", { timeout: 200 }, async () => { mark("hangs"); ${slow} });`, `{ isolate: false, fileParallelism: false }`],
    ]) {
      const at = project({
        "vitest.config.js": `export default { test: ${config} };\n`,
        "cart.test.js": `${fine("early")}${jammed("fails")}test("gives up", async () => { mark("gives up"); await expect.poll(() => outside, { timeout: 100 }).toBe(false); });\n${hangs}\n${jammed("late")}`,
        "till.test.js": fine("opens"),
      });
      const { env, clear } = await jam(at);
      const shared = what === "one process for all files";
      const first = await run(at, { env });
      assert.deepEqual([first.status, first.ran.filter((name) => name !== "hangs"), ...last()], [1, ["early", "fails", "gives up", "late", "opens"], {
        "cart.test.js > fails": "failed", "cart.test.js > gives up": "failed", ...(!shared && { "till.test.js > opens": "passed", "till.test.js (1 tests)": "passed" }),
      }, "incomplete"], `${what}: ${first.output}`);
      clear();
      const second = await run(at, { env, options: ["--rerun"] });
      assert.deepEqual([second.status, second.ran, last()[1]], [0, ["early", "fails", "gives up", "hangs", "late", ...(shared ? ["opens"] : [])], "complete"], `${what}: ${second.output}`);
    }
  });

  vitest("a failure that really happened is recorded, even if the process dies later", async () => {
    const at = project({ "cart.test.js": `${fine("early")}test("fails", () => { throw new Error("wrong total"); });
test("waits", async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); });\ntest("dies", () => { process.kill(process.pid, "SIGKILL"); });\n`, "till.test.js": fine("opens") });
    const { env } = await world.login();
    const { status, output } = await run(at, { env });
    assert.deepEqual([status, ...last()], [1, { "cart.test.js > fails": "failed" }, "incomplete"], output);
  });

  vitest("a test that is expected to fail is never recorded, because running out of time counts too", async () => {
    const at = project({ "cart.test.js": `${fine("adds")}test.fails("known bug", { timeout: 200 }, async () => { mark("known bug"); await new Promise((resolve) => setTimeout(resolve, 1000)); });\n` });
    const { env } = await world.login();
    const { status, output } = await run(at, { env });
    assert.deepEqual([status, ...last()], [0, { "cart.test.js > adds": "passed" }, "incomplete"], output);
    assert.deepEqual((await run(at, { env })).ran, ["known bug"]);
  });

  vitest("errors that the project's config ignores still record nothing", async () => {
    const at = project({ "vitest.config.js": `export default { test: { dangerouslyIgnoreUnhandledErrors: true } };\n`, "cart.test.js": `${fine("early")}test("leaks", () => { Promise.reject(new Error("nobody waits")); });\n` });
    const { env } = await world.login();
    const saved = world.saved.length;
    const { status, output } = await run(at, { env });
    assert.deepEqual([status, world.saved.length], [0, saved], output);
  });

  vitest("when our reporter breaks, or its report is cut short or disagrees with the exit status, the plain command decides", async () => {
    const ours = `process.argv.some((arg) => arg.includes("reporter.mjs"))`;
    const patch = (body) => `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";\nif (${ours}) { ${body} }\nexport default {};\n`;
    const inTheWay = mkdtempSync(join(world.folder, "in-the-way-"));
    for (const name of ["dejavu", "vitest"]) symlinkSync(join(tool, name), join(inTheWay, name));
    writeFileSync(join(inTheWay, "mktemp"), `#!/bin/sh\nfolder=$(/usr/bin/mktemp "$@") && mkdir "$folder/report" && echo "$folder"\n`, { mode: 0o755 });
    const write = (change) => patch(`const write = fs.writeFileSync; fs.writeFileSync = (path, text, ...more) => { if (String(path).endsWith("/report")) { ${change} } return write(path, text, ...more); }; syncBuiltinESMExports();`);
    for (const [what, config, reason, more = {}, bodies = [["", 0], [`throw new Error("boom");`, 1]]] of [
      ["can't be written", "export default {};\n", /report has no end/, { tool: inTheWay }],
      ["is missing", write("return;"), /report has no end/],
      ["is cut short", write(`text = text.slice(0, 5);`), /report has no end/],
      ["breaks", patch(`const { stringify } = JSON; JSON.stringify = (...args) => { if (new Error().stack.includes("reporter.mjs")) throw new Error("the reporter broke"); return stringify(...args); };`), /report has no end/],
      ["says passed, but the status is 3", patch(`process.on("exit", () => { process.exitCode = 3; });`), /failed without naming/, {}, [["", 0]]],
      ["says failed, but the status is 0", `process.on("exit", () => { process.exitCode = 0; });\nexport default {};\n`, /says that a test failed/, {}, [[`throw new Error("boom");`, 0]]],
    ]) {
      for (const [body, status] of bodies) {
        const at = project({ "vitest.config.js": config, "cart.test.js": `test("adds", () => { mark("adds"); ${body} });\n` });
        const { env } = await world.login();
        const saved = world.saved.length;
        const first = await run(at, { env, ...more });
        assert.match(first.output, reason, what);
        assert.match(first.output, /nothing is recorded/, what);
        assert.deepEqual([first.status, first.ran, world.saved.length], [status, ["adds", "adds"], saved], `${what}: ${first.output}`);
        assert.equal((await world.check(at, { env })).stdout, "run\n", what);
      }
    }
  });

  vitest("when tests are left out and the file breaks, or another test has the name now, everything runs again", async () => {
    for (const [what, body, status, ran] of [
      ["our own setup file could be the cause", `${fine("adds")}${jammed("pays")}if (outside) throw new Error("boom");\n`, 1, []],
      ["another test with that name", `${fine("adds")}${jammed("pays")}if (outside) test("adds", () => { mark("other"); throw new Error("other"); });\n`, 1, ["adds", "other", "pays"]],
    ]) {
      const at = project({ "cart.test.js": body, "till.test.js": `test.skip("later", () => {});\n` });
      const { env, repository } = await jam(at);
      await world.record(at, repository, {}, { environment: { os: "linux", arch: process.arch, language }, results: [{ name: "cart.test.js > adds", outcome: "passed", milliseconds: 1 }] });
      const saved = world.saved.length;
      const result = await run(at, { env });
      assert.match(result.output, /nothing is recorded/, what);
      assert.deepEqual([result.status, [...new Set(result.ran)], world.saved.length], [status, ran, saved], `${what}: ${result.output}`);
    }
  });

  vitest("projects are told apart, and one that has passed isn't even set up", async () => {
    const setup = (name) => `import { appendFileSync } from "node:fs";\nexport default () => appendFileSync(process.env.MARKS, "setup ${name}\\n");\n`;
    const one = (name, include) => `{ test: { name: "${name}", include: ["${include}"], globalSetup: ["./${name}.js"], env: { WHICH: "${name}" } } }`;
    const at = project({
      "vitest.config.js": `export default { test: { projects: [${one("unit", "shared/*.test.js")}, ${one("slow", "**/*.test.js")}] } };\n`,
      "unit.js": setup("unit"), "slow.js": setup("slow"),
      "shared/cart.test.js": `test("adds", () => { mark(process.env.WHICH); if (outside && process.env.WHICH === "slow") throw new Error("jammed"); });\n`,
    });
    const { env, clear } = await jam(at);
    const first = await run(at, { env });
    assert.deepEqual([first.status, first.ran, ...last()], [1, ["setup slow", "setup unit", "slow", "unit"], {
      "|unit| shared/cart.test.js > adds": "passed", "|unit| shared/cart.test.js (1 tests)": "passed", "|slow| shared/cart.test.js > adds": "failed",
    }, "complete"], first.output);
    const part = await run(at, { env, command: [...command, "--project", "unit"] });
    assert.deepEqual([part.status, part.ran], [0, []], `the failure is in the other project: ${part.output}`);
    assert.equal((await run(at, { env, command: [...command, "--project=slow"] })).ran.length, 0);
    clear();
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran], [0, ["setup slow", "slow"]], rerun.output);
    assert.equal((await world.check(at, { env })).stdout, "passed\n");
  });

  vitest("fewer files share results but never complete the suite; other flags and settings mean a plain run", async () => {
    const at = project({ "cart.test.js": fine("adds"), "till.test.js": jammed("opens") });
    const { env, clear } = await jam(at);
    assert.equal((await run(at, { env, command: [...command, "till"] })).status, 1);
    const part = await run(at, { env, command: [...command, "cart"] });
    assert.deepEqual([part.status, part.ran, world.saved.at(-1).completion], [0, ["adds"], "incomplete"], part.output);
    assert.deepEqual((await run(at, { env, command: [...command, "till"] })).ran, []);
    clear();
    const saved = world.saved.length;
    for (const [says, more] of [
      [/isn't a flag/, { command: [...command, "--testNamePattern=adds|opens"] }],
      [/isn't a flag/, { command: [...command, "--retry=2"] }],
      [/dejavu\.json/, { command: [...command, "--maxWorkers=1"] }],
      [/NODE_OPTIONS/, { env: { ...env, NODE_OPTIONS: "--conditions=other" } }],
      [/VITEST_/, { env: { ...env, VITEST_FS_MODULE_CACHE: "false" } }],
    ]) {
      const { status, output, ran } = await run(at, { env, ...more });
      assert.deepEqual([status, ran], [0, ["adds", "opens"]], output);
      assert.match(output, says);
    }
    assert.equal(world.saved.length, saved);
  });

  vitest("what the reporter doesn't understand runs plainly, before any test starts", async () => {
    for (const [config, reason] of [
      [`{ typecheck: { enabled: true, checker: "true" } }`, /typecheck/],
      [`{ experimental: { preParse: true } }`, /preParse/],
    ]) {
      const at = project({ "vitest.config.js": `export default { test: ${config} };\n`, "cart.test.js": fine("adds") });
      const { env } = await world.login();
      const saved = world.saved.length;
      const { output, ran } = await run(at, { env });
      assert.match(output, reason);
      assert.deepEqual([ran, world.saved.length], [["adds"], saved], output);
    }
  });

  vitest("with coverage, tests are recorded but never left out, because it needs all of them", async () => {
    const provider = `const provider = { name: "custom", initialize() {}, resolveOptions: () => ({ enabled: true, reporter: [], reportsDirectory: "coverage" }), clean() {}, onAfterSuiteRun() {}, generateCoverage: () => ({}), reportCoverage() {} };
export default { getProvider: () => provider, startCoverage() {}, takeCoverage() {}, stopCoverage() {} };\n`;
    const config = `export default { test: { coverage: { enabled: true, provider: "custom", customProviderModule: "./provider.js" } } };\n`;
    const at = project({ "vitest.config.js": config, "provider.js": provider, "cart.test.js": fine("adds"), "till.test.js": jammed("opens") });
    const { env, clear } = await jam(at);
    assert.equal((await run(at, { env })).status, 1);
    assert.equal(outcomes(world.saved.at(-1))["cart.test.js > adds"], "passed");
    clear();
    const saved = world.saved.length;
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran, world.saved.length], [0, ["adds", "opens"], saved], rerun.output);
    assert.match(rerun.output, /coverage needs every test/);
  });

  vitest("an interrupted run saves nothing, and no program and no temporary file stays behind", async () => {
    const at = project({ "a.test.js": fine("adds"), "b.test.js": `test("waits", { timeout: 3_600_000 }, async () => { mark("waits"); if (outside) await new Promise(() => {}); });\n` });
    const { env: login, clear } = await jam(at);
    const env = { ...login, TMPDIR: mkdtempSync(join(world.folder, "tmp-")) };
    const saved = world.saved.length;
    for (const [how, stop] of Object.entries(waysToStop)) {
      const { status, output } = await run(at, { env, detached: true, during: async (script) => {
        await until(() => script.exitCode !== null || existsSync(at.marks) && world.seen(at).includes("waits"));
        stop(script);
      } });
      assert.deepEqual([status, world.saved.length], [130, saved], `${how}: ${output}`);
      await world.nothingLeft(at);
      assert.deepEqual(leftFolders(env.TMPDIR), {}, how);
    }
    clear();
    for (const options of [[], ["--no-skip"]]) assert.equal((await run(at, { env, options })).status, 0);
    // Vitest's own have names of 21 characters, and stay when it is killed.
    assert.deepEqual(leftFolders(env.TMPDIR), {});
  });
  return cases;
}
