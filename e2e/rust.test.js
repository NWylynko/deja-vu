// `dejavu run` around Rust's tests: `cargo test` becomes cargo-nextest and `cargo test --doc`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { outcomes, startWorld, until, waysToStop } from "./project.js";
import { root } from "./service.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

const language = `rust@${execFileSync("rustc", ["--version"], { encoding: "utf8" }).split(" ")[1]}`;
const command = ["cargo", "test"];
const manifest = `[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2024"\n`;
const mark = (name) => `{ use std::io::Write; std::fs::OpenOptions::new().append(true).create(true).open(std::env::var("MARKS").unwrap()).unwrap().write_all(b"${name}\\n").unwrap(); }`;
const rustTest = (name, body = "", attributes = "") => `#[test] ${attributes} fn ${name}() { ${mark(name)} ${body} }\n`;
const outside = `std::path::Path::new(&std::env::var("OUTSIDE").unwrap_or_default()).exists()`;
const project = (files, suite = { command, language }) => world.project({ "Cargo.toml": manifest, ".gitignore": "target\nCargo.lock\n", ...files }, { unit: suite });
const run = (at, more = {}) => world.run(at, { command, ...more });

test("Rust: passes are saved by binary and test, and the next run runs nothing", async () => {
  const at = project({ "src/main.rs": `fn main() {}\n${rustTest("adds")}`, "tests/cart.rs": rustTest("adds") + `mod inner { ${rustTest("removes")} }\n` });
  const { env } = await world.login();
  const first = await run(at, { env });
  assert.deepEqual([first.status, first.ran], [0, ["adds", "adds", "removes"]], first.output);
  assert.deepEqual([outcomes(world.saved.at(-1)), world.saved.at(-1).completion, world.saved.at(-1).environment.language], [
    { "shop::bin/shop adds": "passed", "shop::cart adds": "passed", "shop::cart inner::removes": "passed" }, "complete", language,
  ]);
  const second = await run(at, { env });
  assert.deepEqual([second.status, second.ran], [0, []], second.output);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
});

test("Rust: only what passed is left out, in its own binary; a failure stops the next run until a rerun", async () => {
  const at = project({ "src/main.rs": `fn main() {}\n${rustTest("adds")}`, "tests/cart.rs": rustTest("adds", `if ${outside} { panic!("wrong total") }`) + rustTest("removes") });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  writeFileSync(env.OUTSIDE, "");
  const first = await run(at, { env });
  assert.deepEqual([first.status, first.ran, outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [100, ["adds", "adds", "removes"], { "shop::bin/shop adds": "passed", "shop::cart adds": "failed", "shop::cart removes": "passed" }, "complete"], first.output);
  assert.match(first.output, /wrong total/);
  const stopped = await run(at, { env });
  assert.deepEqual([stopped.status, stopped.ran], [1, []], stopped.output);
  assert.match(stopped.output, /shop::cart adds already failed/);
  assert.equal((await run(at, { env, options: ["--rerun"] })).status, 100);
  rmSync(env.OUTSIDE);
  const rerun = await run(at, { env, options: ["--rerun"] });
  assert.deepEqual([rerun.status, rerun.ran, outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [0, ["adds"], { "shop::cart adds": "passed" }, "complete"], rerun.output);
  assert.equal((await world.check(at, { env })).stdout, "passed\n");
});

// Cargo compares the times of files, not what is in them.
test("Rust: a recorded pass is never one of an older program that Cargo takes for this code", async () => {
  const files = (sum) => ({ "src/lib.rs": rustTest("adds", `assert_eq!(1 + 1, ${sum});`) });
  const moved = (suite) => async (env) => {
    const at = project(files(2), suite);
    writeFileSync(`${at.path}.new`, files(3)["src/lib.rs"]);
    assert.equal((await run(at, { env, command: suite?.command ?? command })).status, 0);
    renameSync(`${at.path}.new`, join(at.path, "src/lib.rs"));
    at.git("commit", "-qam", "wrong");
    return at;
  };
  for (const [what, make, more = {}] of [
    ["an older file was moved into place", moved()],
    ["the same, with the command as one result", moved({ command: ["cargo", "test", "--offline"], language, one_result: true }), { command: ["cargo", "test", "--offline"] }],
    ["another checkout built last in the same folder", async (env) => {
      const at = project(files(3));
      assert.equal((await run(project(files(2)), { env })).status, 0);
      return at;
    }, { env: { CARGO_TARGET_DIR: join(world.folder, "one-target") } }],
  ]) {
    const env = { ...(await world.login()).env, ...more.env };
    const at = await make(env);
    const { status, ran, output } = await run(at, { ...more, env });
    assert.notEqual(status, 0, `${what}: ${output}`);
    assert.deepEqual([ran, Object.values(outcomes(world.saved.at(-1)))], [["adds"], ["failed"]], `${what}: ${output}`);
  }
});

test("Rust: the older programs are deleted only before a run that is recorded, and if that isn't certain, nothing is", async () => {
  // Writes down what it is asked, and can refuse to clean, like a Cargo that doesn't know how.
  const tools = `${world.folder}/noting-cargo`;
  mkdirSync(tools);
  const real = execFileSync("sh", ["-c", "command -v cargo"], { encoding: "utf8" }).trim();
  writeFileSync(join(tools, "cargo"), `#!/bin/sh\necho "$*" >> "$ASKED"\n[ "$1" != clean ] || [ -z "$NO_CLEAN" ] || { echo "error: unexpected argument" >&2; exit 1; }\nexec ${real} "$@"\n`, { mode: 0o755 });
  const files = { "src/lib.rs": rustTest("adds") };
  const whole = (...flags) => { const argv = ["cargo", "test", "--offline", ...flags]; return { command: argv, language, one_result: true }; };
  const attempt = async (at, env, suite, more = {}) => {
    const asked = `${at.path}.asked`, before = world.saved.length;
    writeFileSync(asked, "");
    const PATH = [tools, join(root, "build"), process.env.PATH].join(":");
    const { status, ran, output } = await run(at, { command: suite.command, env: { ...env, ...more, ASKED: asked, PATH } });
    assert.equal(status, 0, output);
    return { cleaned: readFileSync(asked, "utf8").split("\n").filter((line) => line.startsWith("clean")), saved: world.saved.length - before, ran: ran.length };
  };
  const typed = { command, language };
  for (const [suite, clean] of [[typed, "clean --workspace"], [whole(), "clean --workspace --offline"]]) {
    const at = project(files, suite);
    const { env } = await world.login();
    const none = { cleaned: [], saved: 0, ran: 1 };
    assert.deepEqual(await attempt(at, {}, suite), none, "without a login");
    writeFileSync(join(at.path, "new-file"), "");
    assert.deepEqual(await attempt(at, env, suite), none, "with a file that isn't committed");
    rmSync(join(at.path, "new-file"));
    const refused = await attempt(at, env, suite, { NO_CLEAN: "1" });
    assert.deepEqual([refused.cleaned.length, refused.saved, refused.ran], [1, 0, 1], "when Cargo can't");
    assert.deepEqual(await attempt(at, env, suite), { cleaned: [clean], saved: 1, ran: 1 });
    assert.deepEqual(await attempt(at, env, suite), { ...none, ran: 0 }, "when everything has passed");
  }
  for (const flags of [["--target-dir", "other"], ["--target-dir=other"], ["--manifest-path", "Cargo.toml"], ["--config", "build.jobs=2"], ["--profile", "dev"]]) {
    const suite = whole(...flags);
    assert.deepEqual(await attempt(project(files, suite), (await world.login()).env, suite), { cleaned: [], saved: 0, ran: 1 }, flags.join(" "));
  }
  const suite = whole("--release", "--lib", "--", "--nocapture", "--test-threads=1");
  assert.deepEqual(await attempt(project(files, suite), (await world.login()).env, suite), { cleaned: ["clean --workspace --offline --release"], saved: 1, ran: 1 }, "what follows `--` is for the tests");
});

test("Rust: doc tests always run, so a suite with one is never complete, and a failing one fails", async () => {
  const lib = (total) => `/// \`\`\`\n/// assert_eq!(shop::add(1, 2), ${total});\n/// \`\`\`\npub fn add(a: i32, b: i32) -> i32 { a + b }\n${rustTest("adds")}`;
  const good = project({ "src/lib.rs": lib(3) });
  const { env } = await world.login();
  for (const ran of [["adds"], []]) {
    const { status, output, ran: marks } = await run(good, { env });
    assert.deepEqual([status, marks, world.saved.at(-1).completion], [0, ran, "incomplete"], output);
    assert.match(output, /running 1 test\n/);
  }
  const bad = project({ "src/lib.rs": lib(4) });
  const login = await world.login();
  for (let i = 0; i < 2; i++) {
    const { status, output } = await run(bad, login);
    assert.notEqual(status, 0, output);
    assert.equal((await world.check(bad, login)).stdout, "run\n");
  }
  const none = project({ "src/lib.rs": rustTest("adds") });
  assert.equal((await run(none, await world.login())).status, 0);
  assert.equal(world.saved.at(-1).completion, "complete", "without doc tests, nothing is missing");
});

test("Rust: ignored tests, tests that end the process and tests that pass on a retry are never recorded", async () => {
  const flaky = `if !${outside} { std::fs::write(std::env::var("OUTSIDE").unwrap(), "").unwrap(); panic!("first time") }`;
  const at = project({
    "tests/cart.rs": rustTest("adds") + rustTest("later", "", "#[ignore]") + rustTest("exits", "std::process::exit(0);") + rustTest("flaky", flaky),
    "src/main.rs": "fn main() {}\n", ".config/nextest.toml": "[profile.default]\nretries = 2\n",
  });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  const first = await run(at, { env });
  assert.equal(first.status, 0, first.output);
  assert.deepEqual([outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [{ "shop::cart adds": "passed" }, "incomplete"], first.output);
  rmSync(env.OUTSIDE);
  const second = await run(at, { env });
  assert.deepEqual(second.ran, ["exits", "flaky", "flaky"], second.output);
});

test("Rust: a test that never finished fails the run but isn't recorded, unlike the ones next to it", async () => {
  // Every test has a process of its own, so what ends one can't touch the others.
  const at = project({
    "src/main.rs": "fn main() {}\n",
    "tests/cart.rs": rustTest("adds") + rustTest("fails", `if ${outside} { panic!("wrong total") }`)
      + rustTest("hangs", `if ${outside} { std::thread::sleep(std::time::Duration::from_secs(3600)) }`)
      + rustTest("is_killed", `if ${outside} { std::process::Command::new("kill").args(["-9", &std::process::id().to_string()]).status().unwrap(); std::thread::sleep(std::time::Duration::from_secs(60)) }`)
      + rustTest("aborts", `if ${outside} { std::process::abort() }`)
      + rustTest("exits", `if ${outside} { std::process::exit(101) }`)
      + `fn deep(n: u64) -> u64 { let a = [n; 100]; if n == u64::MAX { 0 } else { deep(n + 1) + std::hint::black_box(a)[5] } }\n`
      + rustTest("overflows_the_stack", `if ${outside} { std::hint::black_box(deep(0)); }`)
      + `unsafe extern "C" { fn setrlimit(what: i32, limit: *const [u64; 2]) -> i32; }\n`
      // Without this limit on its own address space, it would take the whole machine's memory.
      + rustTest("runs_out_of_memory", `if ${outside} { assert_eq!(unsafe { setrlimit(9, &[256 << 20; 2]) }, 0); let mut all = vec![]; loop { all.push(vec![1u8; 1 << 20]) } }`),
    ".gitignore": "target\nCargo.lock\ncore*\n",
    ".config/nextest.toml": `[[profile.default.overrides]]\nfilter = "test(hangs)"\nslow-timeout = { period = "1s", terminate-after = 1 }\n`,
  });
  const { env: login } = await world.login();
  const env = { ...login, OUTSIDE: `${at.path}.outside` };
  writeFileSync(env.OUTSIDE, "");
  const first = await run(at, { env });
  assert.match(first.output, /memory allocation of \d+ bytes failed/);
  assert.match(first.output, /TIMEOUT/);
  assert.deepEqual([first.status, first.ran.length, outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [100, 8, { "shop::cart adds": "passed", "shop::cart fails": "failed" }, "incomplete"], first.output);

  rmSync(env.OUTSIDE);
  const second = await run(at, { env, options: ["--rerun"] });
  assert.deepEqual([second.status, second.ran.length, world.saved.at(-1).completion], [0, 7, "complete"], second.output);

  // Without a real failure next to it, nobody has to ask for a rerun.
  const alone = project({ "src/main.rs": `fn main() {}\n${rustTest("aborts", `if ${outside} { std::process::abort() }`)}`, ".gitignore": "target\nCargo.lock\ncore*\n" });
  writeFileSync(env.OUTSIDE, "");
  const died = await run(alone, { env });
  assert.deepEqual([died.status, died.ran], [100, ["aborts"]], died.output);
  assert.equal((await world.check(alone, { env })).stdout, "run\n");
  rmSync(env.OUTSIDE);
  const next = await run(alone, { env });
  assert.deepEqual([next.status, next.ran], [0, ["aborts"]], next.output);
});

test("Rust: with retries, a test is recorded as failed only if it finished every time", async () => {
  const diesOnce = `if !${outside} { std::fs::write(std::env::var("OUTSIDE").unwrap(), "").unwrap(); std::process::abort() } panic!("wrong total")`;
  const at = project({
    "src/main.rs": "fn main() {}\n", "tests/cart.rs": rustTest("fails", `panic!("wrong total")`) + rustTest("dies_once", diesOnce),
    ".gitignore": "target\nCargo.lock\ncore*\n", ".config/nextest.toml": "[profile.default]\nretries = 1\n",
  });
  const { env } = await world.login();
  const { status, ran, output } = await run(at, { env: { ...env, OUTSIDE: `${at.path}.outside` } });
  assert.deepEqual([status, ran, outcomes(world.saved.at(-1)), world.saved.at(-1).completion], [100, ["dies_once", "dies_once", "fails", "fails"], { "shop::cart fails": "failed" }, "incomplete"], output);
});

test("Rust: tests that the project's nextest settings leave out are missed", async () => {
  const at = project({ "src/main.rs": `fn main() {}\n${rustTest("adds")}${rustTest("slow")}`, ".config/nextest.toml": `[profile.default]\ndefault-filter = "not test(slow)"\n` });
  const { env } = await world.login();
  const { status, ran, output } = await run(at, { env });
  assert.deepEqual([status, ran, world.saved.at(-1).completion], [0, ["adds"], "incomplete"], output);
  assert.match(output, /slow/);
});

test("Rust: code that doesn't compile fails and records nothing", async () => {
  const at = project({ "src/main.rs": `fn main() {}\n${rustTest("adds")}`, "tests/cart.rs": rustTest("removes", "undefined();") });
  const { env } = await world.login();
  const before = world.saved.length;
  for (let i = 0; i < 2; i++) assert.notEqual((await run(at, { env })).status, 0);
  assert.equal(world.saved.length, before);
});

test("Rust: when nextest itself breaks, the plain command decides and nothing is recorded", async () => {
  const real = execFileSync("sh", ["-c", "command -v cargo-nextest"], { encoding: "utf8" }).trim();
  // Every Rust program that crashes exits with 101, and so does nextest for code that doesn't compile.
  for (const [what, breaks] of Object.entries({
    "a crash": `case "$*" in "nextest run "*) echo "thread 'main' panicked" >&2; exit 101 ;; esac\n`,
    "a report that can't be written": `case "$*" in "nextest run "*) settings=\${4#dejavu:}; mkdir "\${settings%/*}/junit.xml" ;; esac\n`,
  })) {
    const home = join(world.folder, `cargo-home-${what.replaceAll(/\W/g, "-")}`);
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin/cargo-nextest"), `#!/bin/sh\n${breaks}exec ${real} "$@"\n`, { mode: 0o755 });
    for (const [body, passes] of [["", true], [`panic!("wrong total");`, false]]) {
      const at = project({ "src/main.rs": `fn main() {}\n${rustTest("adds", body)}` });
      const { env: login } = await world.login();
      const before = world.saved.length;
      const { status, ran, output } = await run(at, { env: { ...login, CARGO_HOME: home } });
      assert.equal(status === 0, passes, `${what}: ${output}`);
      assert.match(output, /nothing is recorded/, what);
      assert.deepEqual([...new Set(ran)], ["adds"], what);
      assert.equal(world.saved.length, before, what);
    }
  }
});

test("Rust: test programs that nextest can't read run plainly", async () => {
  const at = project({ "Cargo.toml": `${manifest}[[test]]\nname = "own"\nharness = false\n`, "src/main.rs": "fn main() {}\n", "tests/own.rs": `fn main() { assert_eq!(std::env::args().count(), 1, "no flags"); ${mark("own")} }\n` });
  const before = world.saved.length;
  const { status, ran, output } = await run(at, await world.login());
  assert.deepEqual([status, ran], [0, ["own"]], output);
  assert.match(output, /nothing is recorded/);
  assert.equal(world.saved.length, before);
});

test("Rust: other flags, build settings from outside or no nextest mean a plain run", async () => {
  const at = project({ "src/main.rs": `fn main() {}\n${rustTest("adds")}${rustTest("removes")}` });
  const { env } = await world.login();
  assert.equal((await run(at, { env })).status, 0);
  const before = world.saved.length;
  // Cargo also looks for nextest in its own home.
  const bare = join(world.folder, "no-nextest");
  mkdirSync(bare);
  for (const program of ["cargo", "rustc"]) symlinkSync(execFileSync("sh", ["-c", `command -v ${program}`], { encoding: "utf8" }).trim(), join(bare, program));
  for (const [says, more] of [
    [/isn't a flag/, { command: [...command, "--", "--test-threads=1"] }],
    [/`adds` /, { command: [...command, "adds"], ran: ["adds"] }],
    [/dejavu\.json/, { command: [...command, "--release"] }],
    [/RUSTFLAGS/, { env: { ...env, RUSTFLAGS: "--cfg other" } }],
    [/NEXTEST_RETRIES/, { env: { ...env, NEXTEST_RETRIES: "3" } }],
    [/cargo-nextest isn't installed/, { env: { ...env, PATH: `${world.realTool}:${bare}:/usr/bin:/bin`, CARGO_HOME: join(world.folder, "cargo-home") } }],
  ]) {
    const { status, output, ran } = await run(at, { env, ...more });
    assert.deepEqual([status, ran], [0, more.ran ?? ["adds", "removes"]], output);
    assert.match(output, says);
  }
  assert.equal(world.saved.length, before);
  const linted = await run(at, { env: { ...env, RUSTFLAGS: "-D warnings" } });
  assert.deepEqual([linted.status, linted.ran], [0, []], "warnings as errors don't change a test");
});

for (const [how, stop] of Object.entries(waysToStop)) test(`Rust: a run interrupted by ${how} records no failure, and leaves no program behind`, async () => {
  const at = project({ "src/main.rs": `fn main() {}\n${rustTest("adds")}${rustTest("waits", "std::thread::sleep(std::time::Duration::from_secs(3600));")}` });
  const before = world.saved.length;
  const { status, output } = await run(at, { ...(await world.login()), detached: true, during: async (script) => {
    await until(() => existsSync(at.marks) && world.seen(at).includes("waits"));
    stop(script);
  } });
  assert.equal(status, 130, output);
  await world.nothingLeft(at);
  for (const saved of world.saved.slice(before)) assert.deepEqual([saved.completion, Object.values(outcomes(saved)).includes("failed")], ["interrupted", false]);
});
