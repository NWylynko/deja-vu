// The safety net. Each fake `dejavu` below is wrong in its own way.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { everything, startWorld, until } from "./project.js";
import { root } from "./service.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

const fakeTool = (script) => {
  const path = mkdtempSync(join(world.folder, "fake-"));
  writeFileSync(join(path, "dejavu"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(path, "dejavu"), 0o755);
  return path;
};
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
      tool, program, detached: true, env: { DEJAVU_HANG_LIMIT: "1", KILLS: kills }, during: ({ pid }) => { scriptPid = pid; },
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
    const { status, stdout, output } = await world.check(at, { tool: script === null ? null : fakeTool(script), env: { DEJAVU_HANG_LIMIT: "2" }, detached: true });
    assert.deepEqual([status, stdout], [0, "run\n"], `${what}: ${output}`);
  }));
});
