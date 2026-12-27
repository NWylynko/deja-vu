// `dejavu run` around `playwright test`: what counts as a pass, and what is left out. The newest and the oldest version
// it knows each have a file that makes these tests, so that they can run side by side. The call to `test` has to be in
// that file: `dejavu` never records a test that comes from another one. Only the test that says so starts the
// machine's Chromium; the others need no page.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { after } from "node:test";
import { leftFolders, outcomes, startWorld, until, waysToStop } from "./project.js";

const language = `node@${process.versions.node}`;
const command = ["playwright", "test"];
const head = `import { appendFileSync, existsSync } from "node:fs";
import { expect, test } from "@playwright/test";
const mark = (name) => appendFileSync(process.env.MARKS, name + "\\n");
const outside = existsSync(process.env.OUTSIDE ?? "/nowhere");
`;
const marking = (name) => `import { appendFileSync } from "node:fs";\nexport default () => appendFileSync(process.env.MARKS, "${name}\\n");\n`;
/** Fails while the file OUTSIDE is there, which isn't part of the code. */
const jammed = (name) => `test("${name}", () => { mark("${name}"); if (outside) throw new Error("jammed"); });\n`;
const fine = (...names) => names.map((name) => `test("${name}", () => mark("${name}"));\n`).join("");
const config = (fields = "") => ({ "playwright.config.js": `export default { workers: 1, ${fields} };\n` });
const chromium = `launchOptions: { executablePath: "/usr/bin/chromium" }`;

const world = await startWorld();
after(() => world.stop());

/** The sample projects and their runs, with the Playwright installed in this folder. */
function withPlaywright(folder) {
  const installed = realpathSync(join(import.meta.dirname, folder, "@playwright/test"));
  const tool = mkdtempSync(join(world.folder, "tool-"));
  symlinkSync(join(world.realTool, "dejavu"), join(tool, "dejavu"));
  const starts = join(tool, "starts");
  writeFileSync(join(tool, "playwright"), `#!/bin/sh\necho "$*" >> "${starts}"\nexec "${join(installed, "cli.js")}" "$@"\n`, { mode: 0o755 });
  const project = (files, suite = { command, language }) => {
    const all = Object.fromEntries(Object.entries({ ...config(), ...files }).map(([name, text]) => [name, /\.(spec|setup)\.js$/.test(name) ? head + text : text]));
    const at = world.project({ "package.json": `{"type":"module"}`, ".gitignore": "node_modules\ntest-results\nignored\ncore*\n", ...all }, { unit: suite });
    mkdirSync(join(at.path, "node_modules/@playwright"), { recursive: true });
    symlinkSync(installed, join(at.path, "node_modules/@playwright/test"));
    return at;
  };
  /** `starts` holds the arguments of each start of Playwright. */
  const run = async (at, more = {}) => {
    rmSync(starts, { force: true });
    const ended = await world.run(at, { tool, command, ...more });
    return { ...ended, starts: existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n") : [] };
  };
  return { installed, tool, project, run };
}

/** Every test, as its name and its body. */
export function playwrightCases(version, folder) {
  const { installed, tool, project, run } = withPlaywright(folder);
  const last = () => [outcomes(world.saved.at(-1)), world.saved.at(-1).completion];
  /** A login, and OUTSIDE in place until `clear`. */
  const jam = async (at) => {
    const { env, repository } = await world.login();
    const OUTSIDE = `${at.path}.outside`;
    writeFileSync(OUTSIDE, "");
    return { env: { ...env, OUTSIDE }, repository, clear: () => rmSync(OUTSIDE) };
  };
  const cases = [];
  const playwright = (what, body) => cases.push([`${version}: ${what}`, body]);

  playwright("passes are saved by project, file and full title, and the next run runs nothing", async () => {
    const at = project({
      ...config(`projects: [{ name: "desktop" }, { name: "mobile", testMatch: "lib/**" }], reporter: [["./own-reporter.js"]]`),
      "own-reporter.js": `import { appendFileSync } from "node:fs";\nexport default class { onEnd() { appendFileSync(process.env.MARKS, "own reporter\\n"); } }\n`,
      "cart.spec.js": `${fine("adds")}test.describe("removing", () => { ${fine("one")} for (const n of [2, 3]) test(n + " at once", () => mark("many " + n)); });\n`,
      "lib/[till] {a,b}.spec.js": fine("opens > closes"),
    });
    const { env } = await world.login();
    const first = await run(at, { env });
    assert.deepEqual([first.status, first.ran], [0, ["adds", "many 2", "many 3", "one", "opens > closes", "opens > closes", "own reporter"]], first.output);
    assert.equal(first.starts.length, 1, first.starts.join("\n"));
    assert.deepEqual([...last(), world.saved.at(-1).environment.language], [{
      "[desktop] cart.spec.js › adds": "passed", "[desktop] cart.spec.js › removing › one": "passed", "[desktop] cart.spec.js › removing › 2 at once": "passed", "[desktop] cart.spec.js › removing › 3 at once": "passed",
      "[desktop] lib/[till] {a,b}.spec.js › opens > closes": "passed", "[mobile] lib/[till] {a,b}.spec.js › opens > closes": "passed",
    }, "complete", language]);
    const second = await run(at, { env });
    assert.deepEqual([second.status, second.ran], [0, []], second.output);
    assert.equal((await world.check(at, { env })).stdout, "passed\n");
    const everything = await run(at, { env, options: ["--no-skip"] });
    assert.deepEqual([everything.status, everything.ran.length], [0, 7], everything.output);
  });

  playwright("a failure stops the next run; --rerun runs its project, and a serial group runs whole or not at all", async () => {
    const serial = (name, body) => `test.describe("${name}", () => { test.describe.configure({ mode: "serial" }); ${body} });\n`;
    const at = project({
      // As text, `sends > parcels` would also mean the group, and `sends` everything in it.
      "cart.spec.js": `${fine("adds")}${jammed("sends")}test.describe("sends", () => { ${jammed("parcels")} ${fine("letters")} });\ntest("sends > parcels", () => mark("lookalike"));\n`,
      "till.spec.js": serial("day", fine("opens", "closes")) + serial("night", `${fine("locks")}test.describe("inner", () => { ${jammed("alarms")} });\n`),
    });
    const { env, clear } = await jam(at);
    const first = await run(at, { env });
    assert.deepEqual([first.status, ...last()], [1, {
      "cart.spec.js › adds": "passed", "cart.spec.js › sends": "failed", "cart.spec.js › sends › parcels": "failed", "cart.spec.js › sends › letters": "passed", "cart.spec.js › sends > parcels": "passed",
      "till.spec.js › day › opens": "passed", "till.spec.js › day › closes": "passed", "till.spec.js › night › locks": "passed", "till.spec.js › night › inner › alarms": "failed",
    }, "complete"], first.output);
    const stopped = await run(at, { env });
    assert.deepEqual([stopped.status, stopped.ran], [1, []], stopped.output);
    assert.match(stopped.output, /cart\.spec\.js › sends already failed/);
    assert.equal((await world.check(at, { env })).stdout, "failed\n");
    const partly = { ...env, ...await world.passesOf(world.saved.at(-1)) };
    clear();
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran.length, last()[1]], [0, 9, "complete"], rerun.output);
    assert.equal((await world.check(at, { env })).stdout, "passed\n");

    // With passes and no failure, single tests are left out too.
    const rest = await run(at, { env: partly });
    assert.deepEqual([rest.status, rest.ran], [0, ["alarms", "locks", "parcels", "sends"]], rest.output);
    assert.match(rest.output, /leaving out 5 tests/);
    assert.deepEqual(last(), [{
      "cart.spec.js › sends": "passed", "cart.spec.js › sends › parcels": "passed", "till.spec.js › night › locks": "passed", "till.spec.js › night › inner › alarms": "passed",
    }, "complete"]);
  });

  playwright("a rerun doesn't leave out a passed test that breaks another file of its project, which has the same process", async () => {
    const at = project({
      ...config(`projects: [{ name: "shop", testMatch: "*.spec.js" }, { name: "alone", testMatch: "alone.js" }]`),
      "a.spec.js": `test("adds", () => { mark("adds"); globalThis.used = true; });\n`,
      "b.spec.js": `test("pays", () => { mark("pays"); if (globalThis.used) throw new Error("already used"); });\n`,
      "alone.js": `${head}${fine("stands")}`,
    });
    const { env } = await world.login();
    assert.deepEqual((await run(at, { env })).ran, ["adds", "pays", "stands"]);
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran], [1, ["adds", "pays"]], rerun.output);
    assert.equal((await world.check(at, { env })).stdout, "failed\n");
  });

  playwright("skipped, fixme, flaky and doubtful tests are never recorded, and run again with their serial group", async () => {
    const at = project({
      ...config(`retries: 1, projects: [{ name: "" }, { name: "twice", testMatch: "till.spec.js", repeatEach: 2 }]`),
      "cart.spec.js": `${fine("adds")}
test.skip("skipped", () => {}); test.fixme("fixme", () => {}); test("skips itself", () => { mark("skips itself"); test.skip(true, "no network"); });
test("flaky", ({}, info) => { mark("flaky"); if (info.retry === 0) throw new Error("first"); });
test("skips a step", async () => { mark("skips a step"); await test.step.skip("later", () => {}); });
test("known to fail", () => { test.fail(); mark("known to fail"); throw new Error("known"); });
test.describe("serial", () => { test.describe.configure({ mode: "serial" }); ${fine("starts")} test.fixme("stops", () => {}); });\n`,
      "till.spec.js": fine("opens"),
    });
    const { env } = await world.login();
    const first = await run(at, { env });
    assert.equal(first.status, 0, first.output);
    assert.deepEqual(last(), [{ "cart.spec.js › adds": "passed", "cart.spec.js › serial › starts": "passed", "till.spec.js › opens": "passed" }, "incomplete"]);
    const second = await run(at, { env });
    assert.deepEqual([second.status, second.ran], [0, ["flaky", "flaky", "known to fail", "opens", "opens", "skips a step", "skips itself", "starts"]], second.output);
    assert.equal(world.saved.at(-1).completion, "incomplete");
    assert.equal((await world.check(at, { env })).stdout, "run\n");
  });

  playwright("when a test is blamed for what another one did, no pass of that file is recorded", async () => {
    for (const [what, body] of Object.entries({
      "afterAll": `${fine("early")}test.afterAll(() => { if (outside) throw new Error("boom"); });\n${fine("blamed")}`,
      "a promise nobody waited for": `test("early", () => { mark("early"); if (outside) globalThis.leak = () => Promise.reject(new Error("boom")); });\ntest("blamed", async () => { mark("blamed"); globalThis.leak?.(); await new Promise((resolve) => setTimeout(resolve, 300)); });\n`,
    })) {
      const at = project({ "cart.spec.js": body, "till.spec.js": fine("opens") });
      const { env, clear } = await jam(at);
      const first = await run(at, { env });
      assert.deepEqual([first.status, first.ran, ...last()], [1, ["blamed", "early", "opens"], { "cart.spec.js › blamed": "failed", "till.spec.js › opens": "passed" }, "incomplete"], `${what}: ${first.output}`);
      clear();
      const rerun = await run(at, { env, options: ["--rerun"] });
      assert.deepEqual([rerun.status, rerun.ran, last()[1]], [0, ["blamed", "early", "opens"], "complete"], `${what}: ${rerun.output}`);
    }
  });

  playwright("a promise left behind in one file that fails a test in the next one takes the first file's passes", async () => {
    const at = project({
      "cart.spec.js": `${fine("early")}test("leaks", () => { mark("leaks"); if (outside) globalThis.leak = () => Promise.reject(new Error("boom")); });\n`,
      "till.spec.js": `test("blamed", async () => { mark("blamed"); globalThis.leak?.(); await new Promise((resolve) => setTimeout(resolve, 300)); });\n`,
    });
    const { env } = await jam(at);
    const { status, output } = await run(at, { env });
    assert.deepEqual([status, ...last()], [1, { "till.spec.js › blamed": "failed" }, "incomplete"], output);
  });

  playwright("a test that never finished fails the run but isn't recorded, nor is any pass from its process", async () => {
    const at = project({
      "a.spec.js": fine("same process"),
      "cart.spec.js": `${fine("early")}
test("ends with status 0", () => { mark("ends"); if (outside) process.exit(0); });
test("is killed", () => { mark("killed"); if (outside) process.kill(process.pid, "SIGKILL"); });
test("dies while cleaning up", () => mark("cleanup"));
test.afterEach(({}, info) => { if (outside && info.title === "dies while cleaning up") process.kill(process.pid, "SIGKILL"); });
test("leaves a bomb", () => { mark("bomb"); if (outside) globalThis.bomb = () => process.exit(0); });
test("gets the bomb", async () => { mark("victim"); globalThis.bomb?.(); });
test("runs out of memory", () => { mark("memory"); const all = []; while (outside) all.push(new Array(1000).fill({}).map(() => ({}))); });
${fine("before the hang")}
test("hangs", async () => { mark("hangs"); if (outside) { test.setTimeout(300); await new Promise(() => {}); } });\n`,
      "till.spec.js": fine("opens"),
    });
    const { env: login, clear } = await jam(at);
    // Without this limit, running out of memory would take the whole machine's.
    const env = { ...login, NODE_OPTIONS: "--max-old-space-size=120" };
    const { status, ran, output } = await run(at, { env });
    assert.match(output, /heap out of memory/);
    const others = ["before the hang", "bomb", "cleanup", "early", "ends", "hangs", "killed", "memory", "same process", "victim"];
    assert.deepEqual([status, ran, ...last()], [1, [...others, "opens"].sort(), { "till.spec.js › opens": "passed" }, "incomplete"], output);
    assert.equal((await world.check(at, { env })).stdout, "run\n");
    clear();
    const next = await run(at, { env });
    assert.deepEqual([next.status, next.ran, last()[1]], [0, others, "complete"], `no one has to ask for a re-run: ${next.output}`);
  });

  playwright("a test that breaks in a hook, or whose expect gives up after its own limit, is a failure", async () => {
    const at = project({ "cart.spec.js": `test("gives up", async () => { mark("gives up"); await expect.poll(() => 1, { timeout: 200 }).toBe(2); });
test.describe("hooks", () => { test.beforeEach(() => { throw new Error("boom"); }); ${fine("never starts")} });
test.describe("groups", () => { test.beforeAll(() => { throw new Error("boom"); }); ${fine("first")} });\n` });
    const { env } = await world.login();
    const { status, ran, output } = await run(at, { env });
    assert.deepEqual([status, ran, last()[0]], [1, ["gives up"], { "cart.spec.js › gives up": "failed", "cart.spec.js › hooks › never starts": "failed", "cart.spec.js › groups › first": "failed" }], output);
  });

  playwright("with an error outside the tests, nothing is recorded", async () => {
    for (const [what, files, twice] of [
      ["globalSetup", { ...config(`globalSetup: "./broken.js"`), "cart.spec.js": fine("adds") }, false],
      ["globalTeardown", { ...config(`globalTeardown: "./broken.js"`), "cart.spec.js": fine("adds") }, false],
      ["a worker's own cleanup", { "cart.spec.js": `const it = test.extend({ shared: [async ({}, use) => { await use(); throw new Error("boom"); }, { scope: "worker", auto: true }] });\nit("adds", () => mark("adds"));\n` }, false],
      ["a file that can't be loaded", { "cart.spec.js": fine("adds"), "till.spec.js": "const = 1;" }, false],
      ["a forgotten test.only", { "cart.spec.js": `${fine("adds")}test.only("pays", () => mark("pays"));\n` }, true],
    ]) {
      const at = project({ "broken.js": `export default () => { throw new Error("boom"); };\n`, ...files });
      const { env } = await world.login();
      const saved = world.saved.length;
      const { status, output } = await run(at, { env });
      assert.deepEqual([status, world.saved.length], [twice ? 0 : 1, saved], `${what}: ${output}`);
      assert.equal((await world.check(at, { env })).stdout, "run\n", what);
    }
  });

  const plainDecides = async (cases) => {
    for (const [what, files, reason, body, status, more = {}] of cases) {
      const at = project({ ...files, "cart.spec.js": `test("adds", () => { mark("adds"); ${body} });\n` });
      const { env } = await world.login();
      const saved = world.saved.length;
      const first = await run(at, { env, ...more });
      assert.match(first.output, reason, what);
      assert.match(first.output, /nothing is recorded/, what);
      assert.deepEqual([first.status, first.ran, world.saved.length], [status, ["adds", "adds"], saved], `${what}: ${first.output}`);
    }
  };
  const boom = `throw new Error("boom");`;
  const patch = (body) => ({ "playwright.config.js": `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";\nif (process.argv.some((arg) => arg.includes("reporter.mjs"))) { ${body} }\nexport default { workers: 1 };\n` });

  playwright("when our reporter breaks, or its report is missing or cut short, the plain command decides", async () => {
    const write = (change) => patch(`const write = fs.writeFileSync; fs.writeFileSync = (path, text, ...more) => { if (String(path).endsWith("/report")) { ${change} } return write(path, text, ...more); }; syncBuiltinESMExports();`);
    const inTheWay = mkdtempSync(join(world.folder, "in-the-way-"));
    for (const name of ["dejavu", "playwright"]) symlinkSync(join(tool, name), join(inTheWay, name));
    writeFileSync(join(inTheWay, "mktemp"), `#!/bin/sh\nfolder=$(/usr/bin/mktemp "$@") && mkdir "$folder/report" && echo "$folder"\n`, { mode: 0o755 });
    await plainDecides([
      ["can't be written", config(), /report has no end/, "", 0, { tool: inTheWay }],
      ["is missing", write("return;"), /report has no end/, "", 0],
      ["is missing after a failure", write("return;"), /report has no end/, boom, 1],
      ["is cut short", write(`text = text.slice(0, 5);`), /report has no end/, boom, 1],
      ["breaks", patch(`const { stringify } = JSON; JSON.stringify = (...args) => { if (new Error().stack.includes("reporter.mjs")) throw new Error("the reporter broke"); return stringify(...args); };`), /report has no end/, "", 0],
    ]);
  });

  playwright("when our report disagrees with the exit status, the plain command decides", () => plainDecides([
    ["says passed, but the status is 3", patch(`process.on("exit", () => { process.exitCode = 3; process.reallyExit(3); });`), /failed without naming/, "", 0],
    ["says failed, but the status is 0", patch(`process.on("exit", () => process.reallyExit(0));`), /says that a test failed/, boom, 1],
  ]));

  playwright("setup and teardown projects run whenever a test needs them, and only then", async () => {
    const at = project({
      ...config(`projects: [
        { name: "setup", testMatch: "log-in.setup.js", teardown: "cleanup" }, { name: "cleanup", testMatch: "log-out.setup.js" },
        { name: "shop", testMatch: "*.spec.js", dependencies: ["setup"] }, { name: "alone", testMatch: "alone.js" }]`),
      "log-in.setup.js": jammed("logs in"), "log-out.setup.js": fine("logs out"), "cart.spec.js": fine("adds") + jammed("pays"), "alone.js": `${head}${jammed("stands")}`,
    });
    const { env, clear } = await jam(at);
    const first = await run(at, { env });
    assert.deepEqual([first.status, first.ran, ...last()], [1, ["logs in", "logs out", "stands"], {
      "[setup] log-in.setup.js › logs in": "failed", "[cleanup] log-out.setup.js › logs out": "passed", "[alone] alone.js › stands": "failed",
    }, "incomplete"], first.output);
    assert.match((await run(at, { env })).output, /logs in already failed/);
    clear();
    const all = ["adds", "logs in", "logs out", "pays"];
    const second = await run(at, { env, options: ["--rerun"], command: [...command, "--project", "shop"] });
    assert.deepEqual([second.status, second.ran], [0, all], second.output);
    const none = await run(at, { env, command: [...command, "--project=shop"] });
    assert.deepEqual([none.status, none.ran], [0, []], `all its tests are left out, so it needs no setup: ${none.output}`);
    writeFileSync(env.OUTSIDE, "");
    assert.equal((await run(at, { env, options: ["--no-skip"], command: [...command, "--project=shop"] })).status, 1);
    clear();
    const third = await run(at, { env, options: ["--rerun"], command: [...command, "--project=shop"] });
    assert.deepEqual([third.status, third.ran], [0, all], `the setup failed since, so its tests don't count: ${third.output}`);
  });

  playwright("fewer files share results but never complete the suite; other flags and settings mean a plain run", async () => {
    const at = project({ "cart.spec.js": fine("adds"), "till.spec.js": jammed("opens") });
    const { env, clear } = await jam(at);
    assert.equal((await run(at, { env, command: [...command, "till"] })).status, 1);
    const part = await run(at, { env, command: [...command, "cart"] });
    assert.deepEqual([part.status, part.ran, world.saved.at(-1).completion], [0, ["adds"], "incomplete"], part.output);
    assert.deepEqual((await run(at, { env, command: [...command, "till"] })).ran, []);
    clear();
    const saved = world.saved.length;
    for (const [says, more] of [
      [/isn't a flag/, { command: [...command, "--grep=adds|opens"] }],
      [/isn't a flag/, { command: [...command, "--shard=1/1"] }],
      [/isn't a flag/, { command: [...command, "--retries=2"] }],
      [/dejavu\.json/, { command: [...command, "-j", "1"] }],
      [/PLAYWRIGHT_TEST_BASE_URL/, { env: { ...env, PLAYWRIGHT_TEST_BASE_URL: "http://localhost:1" } }],
    ]) {
      const { status, output, ran } = await run(at, { env, ...more });
      assert.deepEqual([status, ran], [0, ["adds", "opens"]], output);
      assert.match(output, says);
    }
    assert.equal(world.saved.length, saved);
  });

  playwright("a config that makes a pass worth less runs plainly, before any test or server starts", async () => {
    const other = createServer((request, response) => response.end("other code")).listen(0, "localhost").unref();
    await once(other, "listening");
    const address = `http://localhost:${other.address().port}`;
    const server = `{ command: "echo server >> $MARKS && exec sleep 60", url: "${address}", reuseExistingServer: true }`;
    for (const [fields, reason] of [
      [`shard: { current: 1, total: 1 }`, /shards/],
      [`updateSnapshots: "missing"`, /updateSnapshots/],
      [`projects: [{ name: "" , ignoreSnapshots: true }]`, /ignoreSnapshots/],
      [`use: { baseURL: "${address}" }`, /nothing in Playwright's config starts the server/],
      [`projects: [{ name: "here" }, { name: "there", testMatch: "none", use: { baseURL: "https://staging.example.com" } }], webServer: { command: "exec sleep 60" }`, /staging\.example\.com is on another machine/],
      [`webServer: ${server}`, /already runs at/],
      [`webServer: [${server}]`, /already runs at/],
    ]) {
      const at = project({ ...config(`${fields}, globalTeardown: "./teardown.js"`), "teardown.js": marking("teardown"), "cart.spec.js": fine("adds") });
      const { env } = await world.login();
      const saved = world.saved.length;
      const { status, output, ran } = await run(at, { env });
      assert.match(output, reason);
      assert.deepEqual([status, ran, world.saved.length], [0, ["adds", "teardown"], saved], output);
    }
    other.close();
  });

  playwright("in a real browser: a server from the config, and a missing snapshot is never a pass", async () => {
    const free = createServer().listen(0, "localhost");
    await once(free, "listening");
    const { port } = free.address();
    free.close();
    await once(free, "close");
    const snapshots = (folder) => ({
      ...config(`snapshotPathTemplate: "${folder}/{arg}{ext}", use: { baseURL: "http://localhost:${port}", ${chromium} },
        webServer: { command: "node server.js", url: "http://localhost:${port}", reuseExistingServer: true }`),
      "server.js": `import { appendFileSync } from "node:fs"; import { createServer } from "node:http";\nappendFileSync(process.env.MARKS, "server\\n");
createServer((request, response) => response.setHeader("content-type", "text/html").end("<button onclick='this.textContent = 2'>1</button>")).listen(${port}, "localhost");\n`,
      "cart.spec.js": `test("counts", async ({ page }) => { mark("counts"); await page.goto("/"); await page.click("button"); await expect(page.locator("button")).toHaveText(outside ? "3" : "2", { timeout: 1000 }); });
test("looks right", async ({ page }) => { mark("looks right"); await page.goto("/"); await expect(page.locator("button")).toHaveScreenshot("button.png"); });\n`,
    });
    const at = project(snapshots("shown"));
    const { env, clear } = await jam(at);
    const saved = world.saved.length;
    const written = await run(at, { env });
    assert.deepEqual([written.status, written.ran, world.saved.length], [1, ["counts", "looks right", "server"], saved], written.output);
    assert.match(written.output, /the code changed while the tests ran/);

    at.git("add", ".");
    at.git("commit", "-qm", "snapshot");
    const failing = await run(at, { env });
    assert.deepEqual([failing.status, ...last()], [1, { "cart.spec.js › counts": "failed", "cart.spec.js › looks right": "passed" }, "complete"], failing.output);
    clear();
    const rerun = await run(at, { env, options: ["--rerun"] });
    assert.deepEqual([rerun.status, rerun.ran, last()[1]], [0, ["counts", "looks right", "server"], "complete"], rerun.output);
    assert.deepEqual((await run(at, { env })).ran, []);

    // Git doesn't notice this one.
    const hidden = project(snapshots("ignored"));
    const { env: login } = await world.login();
    const first = await run(hidden, { env: login });
    assert.deepEqual([first.status, last()[0]], [1, { "cart.spec.js › counts": "passed", "cart.spec.js › looks right": "failed" }], first.output);
  });

  playwright("an interrupted run saves nothing, and no program and no temporary file stays behind", async () => {
    const at = project({ "a.spec.js": fine("adds"), "b.spec.js": `test("waits", async () => { test.setTimeout(0); mark("waits"); if (outside) await new Promise((resolve) => setInterval(resolve, 3_600_000)); });\n` });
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
    assert.deepEqual(leftFolders(env.TMPDIR), {});
  });
  return cases;
}

/** The same for a version that is too old. `why` is what `dejavu` says about it. */
export function tooOldPlaywrightCases(version, folder, why) {
  const { project, run } = withPlaywright(folder);
  return [[`${version}: it is too old, so the plain command runs everything once and nothing is recorded`, async () => {
    const at = project({
      ...config(`globalSetup: "./setup.js"`),
      "setup.js": marking("setup"),
      "cart.spec.js": fine("adds", "removes") + jammed("pays"),
    });
    const { env, repository } = await world.login();
    const environment = { os: "linux", arch: process.arch, language };
    await world.record(at, repository, { "[] cart.spec.js › adds": "passed" }, { environment });
    const saved = world.saved.length;
    const OUTSIDE = `${at.path}.outside`;
    for (const status of [0, 1]) {
      if (status === 1) writeFileSync(OUTSIDE, "");
      const plain = await run(at, { env: { ...env, OUTSIDE } });
      assert.deepEqual([plain.status, plain.ran], [status, ["adds", "pays", "removes", "setup"]], plain.output);
      assert.match(plain.output, why);
      assert.match(plain.output, /Every test runs, and nothing is recorded/);
      assert.equal(plain.starts.at(-1), "test");
      assert.equal(world.saved.length, saved, plain.output);
      assert.equal((await world.check(at, { env })).stdout, "run\n");
    }
  }]];
}
