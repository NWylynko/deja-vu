// How this repository's own tests go through a released `dejavu`: `npm test`, which is run-tests, the
// contract's `npm run check` and `npm run test-image`.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { outcomes, startWorld } from "./project.js";
import { root } from "./service.js";

const read = (path) => readFileSync(join(root, path), "utf8");
const all = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);
const command = "node --test --test-concurrency=2 --test-timeout=90000";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

// If these drift apart, every test still runs, but nothing says that they are no longer recorded, or
// that something else gets the login.
test("CI and agents run our own tests through the same released dejavu, and only those steps get the login", () => {
  const workflow = read(".github/workflows/contract.yml");
  const jobs = workflow.split(/^  (?=[\w-]+:$)/m).filter((part) => part.includes("uses: NWylynko/deja-vu@"));
  assert.deepEqual(jobs.map((job) => job.split(":")[0]), ["contract", "service-and-command"]);
  const pinned = all(workflow, /uses: NWylynko\/deja-vu@([0-9a-f]{40}) /g);
  assert.equal(pinned.length, 2, "each asks once, with the action pinned by commit");
  assert.equal(new Set(pinned).size, 1, "both with the same one");
  assert.deepEqual(all(read("e2e/released-dejavu"), /^# .*\bcommit ([0-9a-f]{40})\b/gm), [pinned[0]]);

  const { suites } = JSON.parse(read("dejavu.json"));
  for (const [suite, folder, line, file] of [
    ["contract", "contract", "\nexec ../e2e/run-suite contract -- node check.js\n", "contract/run-check"],
    ["e2e", "e2e", `\nexec ./run-suite e2e -- ${command} "$@"\n`, "e2e/run-tests"],
    ["service-image", "e2e", `"./run-suite service-image -- node service-image.js"`, "e2e/package.json"],
  ]) {
    assert.equal(suites[suite].folder, folder);
    assert.ok(line.includes(` -- ${suites[suite].command.join(" ")}`), `${suite} runs its own command`);
    assert.ok(read(file).includes(line), file);
  }
  assert.deepEqual(all(workflow, /^ *suites: (.*)$/gm), ["contract", "e2e,service-image"]);
  assert.equal(all(workflow, /^ *(if: github\.event_name == 'pull_request')$/gm).length, 2, "main never asks whether a test already failed");

  // The aliases stand for the text that their anchor names.
  const anchors = Object.fromEntries([...workflow.matchAll(/^ *shell: &([\w-]+) (.*)$/gm)].map(([, name, text]) => [name, text]));
  const withLogin = jobs.flatMap((job) => job.split(/^      - /m).slice(1)).filter((step) => {
    const shell = step.match(/^ *shell: (?:&[\w-]+ )?(.*)$/m)?.[1];
    return shell && !(anchors[shell.slice(1)] ?? shell).includes(" -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN ");
  });
  assert.deepEqual(withLogin.map((step) => step.match(/^ *run: .*?(npm .*)$/m)[1]), ["npm run check", "npm test", "npm run test-image"]);
  assert.equal(all(workflow, /(id-token: write)/g).length, 1);
  assert.equal(all(workflow, /(permissions: \*with-login)/g).length, 1);
  assert.equal(all(workflow, /^ *(defaults: [&*]without-login)$/gm).length, 2, "every other step loses it");
});

const contractProject = {
  "contract/run-check": read("contract/run-check"),
  "contract/package.json": JSON.stringify({ private: true, type: "module", scripts: JSON.parse(read("contract/package.json")).scripts, dependencies: { older: "file:older" } }),
  "contract/older/package.json": JSON.stringify({ name: "older", version: "0.0.0" }),
  "contract/check.js": `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(process.env.MARKS, "checked, " + (existsSync("node_modules/left-over") ? "old" : "new") + " packages\\n");
`,
};

/** A small project laid out like this repository, with the real run-tests and safety net. */
function ownProject(more = {}) {
  const prices = mkdtempSync(join(world.folder, "prices-"));
  writeFileSync(join(prices, "package.json"), JSON.stringify({ name: "prices", version: "2.0.0", main: "index.js" }));
  writeFileSync(join(prices, "index.js"), `module.exports = "new";\n`);
  execFileSync("npm", ["pack", "--silent", "--pack-destination", prices, prices]);
  const files = {
    ".gitignore": "node_modules/\nbuild/\n",
    "scripts/build": `#!/bin/sh\nset -eu\ncd "$(dirname "$0")/.."\nif [ -n "\${ACTIONS_ID_TOKEN_REQUEST_URL:-}\${DEJAVU_TOKEN:-}" ]; then echo "the build got the login" >&2; exit 1; fi\nmkdir -p build\ncp program.txt build/program\n`,
    "program.txt": "new",
    "e2e/run-tests": read("e2e/run-tests"),
    "e2e/prepare": read("e2e/prepare"),
    "e2e/service-image.js": read("e2e/service-image.js"),
    "e2e/run-suite": read("e2e/run-suite"),
    "e2e/released-dejavu": read("e2e/released-dejavu"),
    "e2e/package.json": JSON.stringify({ private: true, type: "module", scripts: JSON.parse(read("e2e/package.json")).scripts, dependencies: { older: "file:older" } }),
    "e2e/older/package.json": JSON.stringify({ name: "older", version: "0.0.0", private: true, dependencies: { prices: "file:../prices-2.0.0.tgz" } }),
    "e2e/prices-2.0.0.tgz": readFileSync(join(prices, "prices-2.0.0.tgz")),
    "e2e/shop.test.js": `import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
const prices = createRequire(new URL("./older/index.js", import.meta.url))("prices");
test("sells", () => appendFileSync(process.env.MARKS, "packages " + prices + ", build " + readFileSync("../build/program", "utf8") + "\\n"));
`,
  };
  const language = `node@${process.versions.node}`;
  const at = world.project({ ...files, ...more }, {
    e2e: { command: command.split(" "), language, folder: "e2e" },
    "service-image": { command: ["node", "service-image.js"], language, folder: "e2e" },
    contract: { command: ["node", "check.js"], language, folder: "contract" },
  });
  const scripts = ["scripts/build", "e2e/run-tests", "e2e/prepare", "e2e/run-suite", "e2e/released-dejavu", "contract/run-check"];
  execFileSync("chmod", ["+x", ...scripts.filter((path) => existsSync(join(at.path, path)))], { cwd: at.path });
  for (const folder of ["e2e", "contract"].filter((name) => existsSync(join(at.path, name)))) {
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: join(at.path, folder), stdio: "ignore" });
  }
  at.git("add", ".");
  at.git("commit", "-qm", "lockfile");
  return { ...at, tree: at.git("rev-parse", "HEAD^{tree}"), commit: at.git("rev-parse", "HEAD") };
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

test("npm test and npm run check record by themselves: the login comes from scripts/dejavu-token, and the build and packages don't get it", async () => {
  const at = ownProject({ ...contractProject, "scripts/dejavu-token": `#!/bin/sh\necho "$SECRET"\n` });
  const { env: { DEJAVU_URL, DEJAVU_TOKEN: SECRET } } = await world.login({ own: true });
  const env = { DEJAVU_URL, SECRET };
  for (const [folder, args, expected] of [["e2e", ["test"], "packages new, build new"], ["contract", ["run", "check"], "checked, new packages"]]) {
    const first = await world.run(at, { program: "npm", args, folder, env });
    assert.deepEqual([first.status, first.ran], [0, [expected]], first.output);
    const second = await world.run(at, { program: "npm", args, folder, env });
    assert.deepEqual([second.status, second.ran], [0, []], second.output);
    assert.ok(!(first.output + second.output).includes(SECRET), "the token is in the output");
  }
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

/** Stands in for Docker. $DOCKER is `here`, `elsewhere` (its containers don't reach us) or `broken`. */
const id = `sha256:${"a".repeat(64)}`;
const docker = `#!/bin/sh
[ "$DOCKER" != broken ] || exit 1
case $1 in
  build)
    for context; do :; done
    echo "built from $(cat "$context/program")" >> "$MARKS"
    while [ "$1" != --iidfile ]; do shift; done
    echo ${id} > "$2" ;;
  run)
    [ "$DOCKER" = here ] || exit 7
    while [ "$1" != --entrypoint ]; do shift; done
    shift
    [ "$1 $2" = "curl ${id}" ] || exit 1
    shift 2
    exec curl "$@" ;;
esac
`;
const imageTests = `import { appendFileSync } from "node:fs";
import { test } from "node:test";
test("plays", () => {
  appendFileSync(process.env.MARKS, "tested " + process.env.DEJAVU_SERVICE_IMAGE + " in " + process.env.DEJAVU_SERVICE_NETWORK + "\\n");
  if (process.env.IMAGE_BROKEN) throw new Error("broken");
});
`;
function withDocker() {
  const tool = mkdtempSync(join(world.folder, "docker-"));
  symlinkSync(join(root, "build/dejavu"), join(tool, "dejavu"));
  writeFileSync(join(tool, "docker"), docker, { mode: 0o755 });
  return tool;
}

/** Each `npm` command that a workflow tests with, for each event but a pull request that starts it. */
function fullRuns() {
  const runs = new Map();
  for (const name of ["contract", "release", "service-release"]) {
    const [, triggers, jobs] = read(`.github/workflows/${name}.yml`).match(/^on:\n(.*?)^(?=\S)(.*)/ms);
    const events = all(triggers, /^  (\w+):/gm).filter((event) => event !== "pull_request");
    const steps = jobs.split(/^      - /m).filter((step) => /^ *run: .*\bnpm /m.test(step));
    assert.doesNotMatch(jobs, /^ *run:.*dejavu["' ]+(run|check)\b/m, `${name}.yml runs its tests only through npm`);
    assert.ok(events.length > 0 && steps.length > 0, `${name}.yml runs tests, and not only for a pull request`);
    for (const event of events) {
      for (const step of steps) {
        const args = step.match(/\bnpm (.+)$/m)[1].split(" ");
        const folder = step.match(/^ *working-directory: (.+)$/m)[1];
        runs.set(`${event}: npm ${args.join(" ")}`, { event, args, folder });
      }
    }
  }
  return runs;
}
const onGitHub = (event) => ({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: "1" });

// The worst case: `dejavu` is installed, has a login and knows every result. Only a pull request may use it.
for (const outcome of ["passed", "failed"]) {
  test(`main and both releases run every test, also when dejavu knows that each has ${outcome}`, async () => {
    const at = ownProject({ ...contractProject, "e2e/contract.test.js": imageTests });
    const { repository, env } = await world.login();
    const language = `node@${process.versions.node}`;
    for (const [suite, ...names] of [
      ["contract", '["node","check.js"]'],
      ["e2e", "shop.test.js:5:1 sells", "contract.test.js:3:1 plays"],
      ["service-image", '["node","service-image.js"]'],
    ]) await world.record(at, repository, {}, {
      suite, completion: "complete", environment: { os: "linux", arch: process.arch, language },
      results: names.map((name) => ({ name, outcome, milliseconds: 1 })),
    });
    const run = ({ event, args, folder }) => world.run(at, {
      program: "npm", args, folder, tool: withDocker(), env: { ...env, ...onGitHub(event), DOCKER: "here", SERVICE_IMAGE_NETWORK: "ours" },
    });
    const everything = {
      "npm run check": ["checked, new packages"],
      "npm test": ["packages new, build new", "tested undefined in undefined"],
      "npm run test-image": ["built from new", `tested ${id} in ours`],
    };

    const runs = fullRuns();
    assert.deepEqual([...new Set([...runs.values()].map(({ event }) => event))].sort(), ["push", "schedule", "workflow_dispatch"]);
    for (const [name, full] of runs) {
      const { status, ran, output } = await run(full);
      assert.deepEqual([status, ran], [0, everything[name.split(": ")[1]]], `${name}\n${output}`);
      assert.match(output, /This isn't a pull request, so every test runs, without dejavu/, name);
    }
    // The same results do count for a pull request, or the runs above would prove nothing.
    for (const full of [...runs.values()].filter(({ event }) => event === "push")) {
      const { ran, output } = await run({ ...full, event: "pull_request" });
      assert.deepEqual(ran, [], output);
    }
  });
}

test("npm run test-image: a pass or a failure is only recorded for an image that was built and tested", async () => {
  const at = ownProject({ "e2e/contract.test.js": imageTests });
  const tool = withDocker();
  const { env } = await world.login();
  const testImage = (more) => world.run(at, { program: "npm", args: ["run", "test-image"], folder: "e2e", tool, env: { ...env, SERVICE_IMAGE_NETWORK: "ours", ...more } });
  mkdirSync(join(at.path, "build"));
  writeFileSync(join(at.path, "build/program"), "old");

  const saved = world.saved.length;
  for (const [DOCKER, ran] of [["broken", []], ["elsewhere", ["built from new"]]]) {
    const { status, output, ...rest } = await testImage({ DOCKER });
    assert.deepEqual([status, rest.ran, world.saved.length], [126, ran, saved], output);
    assert.match(output, /The image wasn't tested, and nothing is recorded/);
  }

  const passed = await testImage({ DOCKER: "here" });
  assert.deepEqual([passed.status, passed.ran], [0, ["built from new", `tested ${id} in ours`]], passed.output);
  assert.deepEqual(outcomes(world.saved.at(-1)), { '["node","service-image.js"]': "passed" });
  assert.equal(world.saved.at(-1).completion, "complete");
  const again = await testImage({ DOCKER: "broken" });
  assert.deepEqual([again.status, again.ran], [0, []], again.output);

  writeFileSync(join(at.path, "program.txt"), "newer");
  at.git("commit", "-qam", "other code");
  const failed = await testImage({ DOCKER: "here", IMAGE_BROKEN: "1" });
  assert.deepEqual([failed.status, failed.ran], [1, ["built from newer", `tested ${id} in ours`]], failed.output);
  assert.deepEqual(outcomes(world.saved.at(-1)), { '["node","service-image.js"]': "failed" });
});

test("the contract's npm run check: old packages are made again, and a pass is left out the next time", async () => {
  const at = ownProject(contractProject);
  mkdirSync(join(at.path, "contract/node_modules/left-over"), { recursive: true });

  const { env } = await world.login();
  const check = () => world.run(at, { program: "npm", args: ["run", "check"], folder: "contract", env });
  const first = await check();
  assert.deepEqual([first.status, first.ran], [0, ["checked, new packages"]], first.output);
  assert.deepEqual([outcomes(world.saved.at(-1)), world.saved.at(-1).suite], [{ '["node","check.js"]': "passed" }, "contract"]);
  const second = await check();
  assert.deepEqual([second.status, second.ran], [0, []], second.output);
});
