// The safety net. Each fake `dejavu` below is wrong in its own way.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { everything, startWorld, unit, until } from "./project.js";
import { root } from "./service.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

const fakeTool = (script) => world.fakeTool(script);
const verdict = (line) => `echo '${line}' > "$DEJAVU_REPORT_DIR/verdict"`;
const broken = {
  "is missing": null,
  "exits 0 without running anything": "exit 0",
  "crashes": "kill -SEGV $$",
  "prints garbage": "head -c 5000 /dev/urandom; echo PASS; echo 'dejavu-verdict-1 passed exit=0 ran=5 skipped=0'",
  "leaves a garbage verdict": `head -c 5000 /dev/urandom > "$DEJAVU_REPORT_DIR/verdict"`,
  "leaves an empty verdict": `: > "$DEJAVU_REPORT_DIR/verdict"`,
  "claims a pass without a single test": verdict("dejavu-verdict-1 passed exit=0 ran=0 skipped=0"),
  "claims a pass but exits 1": `${verdict("dejavu-verdict-1 passed exit=0 ran=5 skipped=0")}; exit 1`,
  "claims a failure but exits 0": verdict("dejavu-verdict-1 failed exit=1 ran=5 skipped=0"),
  "calls a failing status a pass": `${verdict("dejavu-verdict-1 passed exit=1 ran=5 skipped=0")}; exit 1`,
  "speaks another version": verdict("dejavu-verdict-2 passed exit=0 ran=5 skipped=0"),
  "adds a second line": `${verdict("dejavu-verdict-1 passed exit=0 ran=5 skipped=0")}; echo more >> "$DEJAVU_REPORT_DIR/verdict"`,
  "hangs": "sleep 600",
  "hangs after starting something": `sleep 0.1 & echo $! > "$DEJAVU_REPORT_DIR/child"; sleep 600`,
  "hangs after naming process 0": `echo 0 > "$DEJAVU_REPORT_DIR/child"; sleep 600`,
};

for (const [what, script] of Object.entries(broken)) {
  test(`safety net: if dejavu ${what}, the plain command decides`, { concurrency: true }, async () => {
    const tool = script === null ? null : fakeTool(script);
    const env = { DEJAVU_HANG_LIMIT: "2", DEJAVU_TOKEN: "x" };
    const detached = true; // Its own process group, so a script that stops process 0 can't stop these tests.
    const failing = world.shop(`t.Fatal("wrong total")`);
    const passing = world.shop();
    const [bad, good] = await Promise.all([world.run(failing, { tool, env, detached }), world.run(passing, { tool, env, detached })]);
    assert.deepEqual([bad.status, bad.ran], [1, everything], bad.output);
    assert.deepEqual([good.status, good.ran], [0, everything], good.output);
  });
}

// Stopping process 1 for real could stop the whole machine. So this runs a copy of the script whose
// `kill` only writes down what it was asked: a function, because the shell never looks for `kill` in PATH.
const namedAsChild = { "0": false, "000": false, "1": false, "0001": false, "$PPID": false, "0$PPID": false, "$!": true };
for (const [child, stopped] of Object.entries(namedAsChild)) {
  test(`safety net: a hanging dejavu that names ${child} as its child gets it ${stopped ? "" : "not "}stopped`, { concurrency: true }, async () => {
    const tool = fakeTool(`echo $$ > "$KILLS.tool"; sleep 0.1 & echo "${child}" > "$DEJAVU_REPORT_DIR/child"; echo $! > "$KILLS.started"
tries=0; until [ -s "$KILLS" ] || [ $tries = 100 ]; do sleep 0.1; tries=$((tries + 1)); done`);
    const kills = join(tool, "kills");
    const program = join(tool, "harmless-script");
    const script = readFileSync(join(root, "scripts/dejavu"), "utf8");
    writeFileSync(program, script.replace("\n", `\nkill() { echo "$2" >> "$KILLS"; }\n`), { mode: 0o755 });
    let scriptPid;
    const { status, ran, output } = await world.run(world.shop(), {
      tool, program, detached: true, env: { DEJAVU_HANG_LIMIT: "1", DEJAVU_TOKEN: "x", KILLS: kills }, during: ({ pid }) => { scriptPid = pid; },
    });
    const numbers = (file) => readFileSync(file, "utf8").trim().split("\n").map(Number);
    const asked = numbers(kills);
    assert.ok(asked.includes(numbers(`${kills}.tool`)[0]), "the script used the harmless kill");
    assert.deepEqual([0, 1, scriptPid].filter((pid) => asked.includes(pid)), []);
    assert.equal(asked.includes(numbers(`${kills}.started`)[0]), stopped);
    assert.match(output, /dejavu hangs/);
    assert.deepEqual([status, ran], [0, everything], output);
  });
}

test("safety net: if dejavu is killed halfway, the plain command decides", async () => {
  const at = world.shop(`time.Sleep(3 * time.Second); t.Fatal("wrong total")`, { imports: ["time"] });
  const { status, ran, output } = await world.run(at, {
    ...(await world.recorded(at)),
    during: async (script) => {
      await until(() => existsSync(at.marks));
      const [pid] = execFileSync("pgrep", ["-P", String(script.pid), "-f", "^dejavu run"], { encoding: "utf8" }).split("\n");
      process.kill(Number(pid), "SIGKILL");
    },
  });
  assert.equal(status, 1, output);
  assert.match(output, /no usable verdict/);
  assert.ok(ran.includes("till.TestPay"), output);
});

test("safety net: stopping the script stops the tests and never passes", async () => {
  const at = world.shop("select {}");
  const { status, output } = await world.run(at, {
    ...(await world.recorded(at)),
    during: async (child) => {
      await until(() => existsSync(at.marks));
      child.kill("SIGTERM");
    },
  });
  assert.equal(status, 130, output);
});

test("safety net: no broken dejavu can make `check` say that everything passed", { concurrency: true }, async (t) => {
  const at = world.shop();
  const checks = {
    ...broken,
    "says passed but crashes": "echo passed; kill -SEGV $$",
    "says passed but exits 1": "echo passed; exit 1",
    "says passed and more": "echo passed; echo passed",
    "says failed but exits 0": "echo failed",
  };
  await Promise.all(Object.entries(checks).map(async ([what, script]) => {
    const { status, stdout, output } = await world.check(at, { tool: script === null ? null : fakeTool(script), env: { DEJAVU_HANG_LIMIT: "2", DEJAVU_TOKEN: "x" }, detached: true });
    assert.deepEqual([status, stdout], [0, "run\n"], `${what}: ${output}`);
  }));
});

// A shell without job control starts a program in the background with SIGINT and SIGQUIT ignored, and all
// that it starts inherits that. A test that stops its own program with SIGINT would then hang.
const ways = { "without dejavu": { tool: null }, "through dejavu": {}, "through dejavu, when nothing can be recorded": { dirty: true } };
for (const [how, { dirty, ...more }] of Object.entries(ways)) {
  test(`signals: a test command ignores none and SIGINT stops it, ${how}`, async () => {
    const command = ["sh", "-c", "grep SigIgn /proc/self/status; kill -INT $$; echo it goes on"];
    const at = world.project({}, { unit: { ...unit, command } });
    if (dirty) writeFileSync(join(at.path, "new-file"), "");
    const { env } = await world.login();
    const { status, stdout, output } = await world.run(at, { env, command, ...more });
    assert.equal(status, 130, output);
    const ignored = BigInt(`0x${stdout.match(/^SigIgn:\t([0-9a-f]+)\n$/)[1]}`);
    // The system's C library keeps 32 and 33 for itself, so no test can use them. Blood ignores them.
    assert.equal(ignored & ~(3n << 31n), 0n, output);

    const stops = world.shop(`program := exec.Command("sleep", "60"); program.Start(); program.Process.Signal(os.Interrupt); if program.Wait() == nil { t.Fatal("it went on") }; if program.ProcessState.String() != "signal: interrupt" { t.Fatal(program.ProcessState) }`, { imports: ["os/exec"] });
    if (dirty) writeFileSync(join(stops.path, "new-file"), "");
    const run = await world.run(stops, { env, ...more });
    assert.deepEqual([run.status, run.ran], [0, everything], run.output);
  });
}

test("signals: Ctrl-C never records a failure of a test that fails when it is interrupted, also if the script reacts late", async () => {
  const sleep = execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim();
  const command = ["sh", "-c", `trap 'echo interrupted; exit 1' INT; echo cart.started >> "$MARKS"; while :; do ${sleep} 0.1; done`];
  const at = world.project({}, { unit: { ...unit, command } });
  // The script acts on Ctrl-C only once its own `sleep` has ended. On a busy machine that can take a while.
  const tool = world.fakeTool(`exec "${join(world.realTool, "dejavu")}" "$@"`);
  writeFileSync(join(tool, "sleep"), `#!/bin/sh\ntrap '' INT\nexec ${sleep} 1\n`, { mode: 0o755 });
  const before = world.saved.length;
  const { status, output } = await world.run(at, { ...(await world.login()), command, tool, detached: true, during: async (script) => {
    await until(() => existsSync(at.marks));
    process.kill(-script.pid, "SIGINT");
  } });
  assert.deepEqual([status, world.saved.length], [130, before], output);
  await world.nothingLeft(at);
});

// The image: a `dejavu` that claims a pass decides only where the code's own image runs.
const digest = (character) => `sha256:${character.repeat(64)}`;
const named = `example.com/shop-dev:1@${digest("a")}`;
const other = `example.com/shop-dev:2@${digest("b")}`;
const inDevImage = (devImage) => world.project({ "sub/folder/kept": "", ...(devImage !== undefined && { ".dev-image": devImage }) });

/** Whether `dejavu` was used, for a test command that fails. `asked` is what `dejavu` got. */
async function used(at, { env = {}, option = [], command = ["sh", "-c", "echo plain; exit 3"], ...more } = {}) {
  const tool = fakeTool(`for argument; do printf '[%s]' "$argument"; done > "$ASKED"; ${verdict("dejavu-verdict-1 passed exit=0 ran=5 skipped=0")}`);
  const asked = join(tool, "asked");
  const result = await world.run(at, {
    tool, args: ["run", "--suite", "unit", ...option, "--", ...command],
    env: { ASKED: asked, DEJAVU_TOKEN: "x", ...env }, ...more,
  });
  const usedIt = existsSync(asked);
  assert.equal(result.status, usedIt ? 0 : 3, result.output);
  return { usedIt, asked: usedIt && readFileSync(asked, "utf8"), output: result.output, stdout: result.stdout };
}

test("dev image: dejavu is used in the image that the code names, whatever its name and tag", async () => {
  for (const image of [named, `example.com/copy@${digest("a")}`])
    for (const folder of ["", "sub/folder"]) assert.ok((await used(inDevImage(`${named}\n`), { env: { DEV_IMAGE: image }, folder })).usedIt, `${image} ${folder}`);
  assert.ok((await used(inDevImage(named), { env: { DEV_IMAGE: named } })).usedIt, "without a line end");
});

test("dev image: without .dev-image nothing changes", async () => {
  for (const env of [{}, { DEV_IMAGE: other }]) assert.ok((await used(inDevImage(), { env })).usedIt);
});

test("dev image: in another image, or an unknown one, the plain command decides", async () => {
  const at = inDevImage(`${named}\n`);
  for (const folder of ["", "sub/folder"]) {
    const { usedIt, output } = await used(at, { env: { DEV_IMAGE: other }, folder });
    assert.equal(usedIt, false);
    assert.ok(output.includes(digest("a")) && output.includes(digest("b")), output);
  }
  const unknown = [undefined, "", "example.com/shop-dev:1", digest("a"), `example.com/shop-dev@${digest("a").slice(0, -1)}`, `${named}0`, `${named}\n${named}`, `${named} `];
  for (const image of unknown) {
    const { usedIt, output } = await used(at, { env: image === undefined ? {} : { DEV_IMAGE: image } });
    assert.equal(usedIt, false, image);
    assert.match(output, /DEV_IMAGE doesn't say/);
  }
});

test("dev image: a .dev-image in doubt never counts as none", async () => {
  const files = ["", "\n", "example.com/shop-dev:1\n", `${named}\n${named}\n`, `${named}\n\n`, `# ours\n${named}\n`, `${named}\r\n`, `${named.slice(0, -1)}\n`, `${named.toUpperCase()}\n`];
  const doubtful = files.map((text) => inDevImage(text));
  const folder = inDevImage();
  mkdirSync(join(folder.path, ".dev-image"));
  const nowhere = inDevImage();
  symlinkSync("missing", join(nowhere.path, ".dev-image"));
  for (const at of [...doubtful, folder, nowhere]) {
    const { usedIt, output } = await used(at, { env: { DEV_IMAGE: named } });
    assert.equal(usedIt, false, output);
    assert.match(output, /\.dev-image isn't one line/);
  }
});

test("dev image: if Git doesn't show the top of the repository, the plain command decides", async () => {
  const at = inDevImage(`${named}\n`);
  // As when the folder belongs to someone else, which is common in a container.
  const { usedIt, output } = await used(at, { env: { DEV_IMAGE: named, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } });
  assert.equal(usedIt, false);
  assert.match(output, /Git doesn't say/);
});

test("dev image: the plain command doesn't get the login", async () => {
  const command = ["sh", "-c", 'echo "login:$DEJAVU_TOKEN$ACTIONS_ID_TOKEN_REQUEST_TOKEN."; exit 3'];
  const env = { DEV_IMAGE: other, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "y" };
  assert.match((await used(inDevImage(named), { env, command })).output, /^login:\.$/m);
});

test("dev image: --outside-dev-image counts only before `--`, and dejavu never sees it", async () => {
  const at = inDevImage(`${named}\n`);
  const command = ["echo", "two  words", "", "*", "--outside-dev-image", "--", "a'b"];
  const rest = command.map((argument) => `[${argument}]`).join("");
  const { usedIt, asked } = await used(at, { option: ["--outside-dev-image", "--rerun"], command });
  assert.ok(usedIt);
  assert.equal(asked, `[run][--suite][unit][--rerun][--]${rest}`);

  const { usedIt: without, stdout } = await used(at, { command: ["sh", "-c", 'printf "[%s]" "$@"; exit 3', "sh", ...command] });
  assert.equal(without, false, "after `--` it is the test command's");
  assert.ok(stdout.endsWith(rest), stdout);
});
