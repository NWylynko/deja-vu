// How this repository's own tests go through a released `dejavu`: `npm test`, which is run-tests.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { outcomes, startWorld } from "./project.js";
import { root } from "./service.js";

const read = (path) => readFileSync(join(root, path), "utf8");
const all = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);
const command = "node --test --test-timeout=90000";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

// If these drift apart, every test still runs, but nothing says that they are no longer recorded, or
// that something else gets the login.
test("CI and agents run our own tests through the same released dejavu, and only that step gets the login", () => {
  const workflow = read(".github/workflows/contract.yml");
  const pinned = all(workflow, /uses: NWylynko\/deja-vu@([0-9a-f]{40}) /g);
  assert.equal(pinned.length, 1, "contract.yml uses the action once, pinned by commit");
  assert.deepEqual(all(read("e2e/released-dejavu"), /^# .*\bcommit ([0-9a-f]{40})\b/gm), pinned);

  const suite = JSON.parse(read("dejavu.json")).suites.e2e;
  assert.deepEqual([suite.command.join(" "), suite.folder], [command, "e2e"]);
  assert.ok(read("e2e/run-tests").includes(`\nexec ./released-dejavu run --suite e2e -- ${command} "$@"\n`));

  assert.equal(all(workflow, /(id-token: write)/g).length, 1);
  const job = workflow.split(/^  (?=[\w-]+:$)/m).find((part) => part.startsWith("service-and-command:"));
  const steps = job.split(/^      - /m).slice(1);
  const asks = steps.filter((step) => step.includes("uses: NWylynko/deja-vu@"));
  assert.match(asks[0], /^ *if: github\.event_name == 'pull_request'$/m, "main never asks, so it runs every test");
  const shells = all(job, /^ *shell: (.*)$/gm);
  const withLogin = shells.filter((shell) => !shell.includes(" -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN "));
  assert.equal(withLogin.length, 1, `one step keeps the login: ${withLogin.join("\n")}`);
  assert.match(steps.find((step) => step.includes(`shell: ${withLogin[0]}`)), /^ *(run: )npm test$/m);
});

/** A small project laid out like this repository, with the real run-tests and safety net. */
function ownProject() {
  const prices = mkdtempSync(join(world.folder, "prices-"));
  writeFileSync(join(prices, "package.json"), JSON.stringify({ name: "prices", version: "2.0.0", main: "index.js" }));
  writeFileSync(join(prices, "index.js"), `module.exports = "new";\n`);
  execFileSync("npm", ["pack", "--silent", "--pack-destination", prices, prices]);
  const files = {
    ".gitignore": "node_modules/\nbuild/\n",
    "scripts/build": `#!/bin/sh\nset -eu\ncd "$(dirname "$0")/.."\nif [ -n "\${ACTIONS_ID_TOKEN_REQUEST_URL:-}\${DEJAVU_TOKEN:-}" ]; then echo "the build got the login" >&2; exit 1; fi\nmkdir -p build\ncp program.txt build/program\n`,
    "program.txt": "new",
    "e2e/run-tests": read("e2e/run-tests"),
    "e2e/released-dejavu": read("e2e/released-dejavu"),
    "e2e/package.json": JSON.stringify({ private: true, type: "module", scripts: { test: "./run-tests" }, dependencies: { older: "file:older" } }),
    "e2e/older/package.json": JSON.stringify({ name: "older", version: "0.0.0", private: true, dependencies: { prices: "file:../prices-2.0.0.tgz" } }),
    "e2e/prices-2.0.0.tgz": readFileSync(join(prices, "prices-2.0.0.tgz")),
    "e2e/shop.test.js": `import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
const prices = createRequire(new URL("./older/index.js", import.meta.url))("prices");
test("sells", () => appendFileSync(process.env.MARKS, "packages " + prices + ", build " + readFileSync("../build/program", "utf8") + "\\n"));
`,
  };
  const at = world.project(files, { e2e: { command: command.split(" "), language: `node@${process.versions.node}`, folder: "e2e" } });
  execFileSync("chmod", ["+x", "scripts/build", "e2e/run-tests", "e2e/released-dejavu"], { cwd: at.path });
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: join(at.path, "e2e"), stdio: "ignore" });
  at.git("add", ".");
  at.git("commit", "-qm", "lockfile");
  return at;
}
const npmTest = (at, more) => world.run(at, { program: "npm", args: ["test"], folder: "e2e", ...more });

test("npm test: packages and a build left over from other code are made again before anything is recorded", async () => {
  const at = ownProject();
  const old = join(at.path, "e2e/older/node_modules/prices");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "package.json"), JSON.stringify({ name: "prices", version: "2.0.0", main: "index.js" }));
  writeFileSync(join(old, "index.js"), `module.exports = "old";\n`);
  mkdirSync(join(at.path, "build"));
  writeFileSync(join(at.path, "build/program"), "old");
  assert.equal(at.git("status", "--porcelain"), "", "Git says nothing about the old files");

  const { env } = await world.login();
  const first = await npmTest(at, { env });
  assert.deepEqual([first.status, first.ran], [0, ["packages new, build new"]], first.output);
  assert.deepEqual(outcomes(world.saved.at(-1)), { "shop.test.js:5:1 sells": "passed" });
  assert.equal(world.saved.at(-1).completion, "complete");
  const second = await npmTest(at, { env });
  assert.deepEqual([second.status, second.ran], [0, []], second.output);
});

test("npm test: with a setting that makes the tests about something else, nothing runs or is recorded", async () => {
  const at = ownProject();
  const { env } = await world.login();
  const saved = world.saved.length;
  for (const name of ["DEJAVU_SERVICE_IMAGE", "DEJAVU_SERVICE_NETWORK"]) {
    const { status, ran, output } = await npmTest(at, { env: { ...env, [name]: "other" } });
    assert.deepEqual([status, ran, world.saved.length], [64, [], saved], output);
    assert.match(output, new RegExp(name));
  }
});
