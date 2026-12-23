// Runs `dejavu` the way a project will: through scripts/dejavu, in a Git repository with Go tests.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { root, startService } from "./service.js";

let running, folder, realTool, goVersion;
before(async () => {
  folder = mkdtempSync(join(tmpdir(), "dejavu-command-"));
  realTool = join(folder, "bin");
  mkdirSync(realTool);
  symlinkSync(join(root, "build/dejavu"), join(realTool, "dejavu"));
  goVersion = execFileSync("go", ["env", "GOVERSION"], { encoding: "utf8" }).trim().replace("go", "");
  running = await startService();
});
after(async () => {
  await running.stop();
  rmSync(folder, { recursive: true });
});

/** Each test leaves a mark when it runs, so we see what ran without trusting any output. */
const goTest = (name, body = "") => `func ${name}(t *testing.T) { mark("${name}"); ${body} }\n`;
const goFile = (name, tests) => `package ${name}
import ("os"; "testing")
func mark(name string) { f, _ := os.OpenFile(os.Getenv("MARKS"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); f.WriteString("${name}." + name + "\\n"); f.Close() }
${tests}`;

function project(files) {
  const path = mkdtempSync(join(folder, "project-"));
  const all = { "go.mod": "module example.com/shop\n\ngo 1.27\n", ...files };
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(path, name)), { recursive: true });
    writeFileSync(join(path, name), text);
  }
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: path, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "test");
  return { path, tree: git("rev-parse", "HEAD^{tree}"), commit: git("rev-parse", "HEAD"), marks: `${path}.marks` };
}
const shop = (cartAdd = "") => project({
  "cart/cart_test.go": goFile("cart", goTest("TestAdd", cartAdd) + goTest("TestAddTwo") + goTest("TestRemove")),
  "till/till_test.go": goFile("till", goTest("TestAdd") + goTest("TestPay")),
});

/** Runs scripts/dejavu, or `program`. `tool` is the folder with `dejavu` in it, if any. */
async function run(at, { tool = realTool, env = {}, args = ["run", "--suite", "unit", "--", "go", "test", "-count=1", "./..."], program = join(root, "scripts/dejavu"), during } = {}) {
  rmSync(at.marks, { force: true });
  const path = [tool, ...process.env.PATH.split(":").filter((part) => !existsSync(join(part, "dejavu")))].filter(Boolean).join(":");
  const child = spawn(program, args, { cwd: at.path, env: { ...process.env, PATH: path, MARKS: at.marks, ...env } });
  let output = "";
  child.stdout.on("data", (text) => (output += text));
  child.stderr.on("data", (text) => (output += text));
  await during?.(child, () => output);
  const [status, signal] = child.exitCode === null ? await once(child, "close") : [child.exitCode];
  return { status, signal, output, ran: existsSync(at.marks) ? readFileSync(at.marks, "utf8").trim().split("\n").sort() : [] };
}
const everything = ["cart.TestAdd", "cart.TestAddTwo", "cart.TestRemove", "till.TestAdd", "till.TestPay"];

async function login(at, outcomes = {}, more = {}) {
  const repository = await running.addRepository();
  const id = randomUUID();
  await running.saveRun(repository, {
    id, tree: at.tree, commit: at.commit, branch: "agent/cart", suite: "unit", rerun: false, completion: "complete",
    environment: { os: "linux", arch: process.arch, language: `go@${goVersion}` },
    results: Object.entries(outcomes).map(([name, outcome]) => ({ name: `example.com/shop/${name}`, outcome, milliseconds: 1 })), ...more,
  });
  return { id, env: { DEJAVU_URL: running.url, DEJAVU_TOKEN: running.issuer.token(repository) } };
}

test("with nothing recorded, every test runs", async () => {
  const at = shop();
  const { status, ran, output } = await run(at, await login(at));
  assert.deepEqual([status, ran], [0, everything], output);
  assert.match(output, /ok\s+example.com\/shop\/cart/);
  assert.doesNotMatch(output, /no answer|plain command/);
});

test("recorded passes are left out, only in their own package, and the rest run", async () => {
  const at = shop();
  const { status, ran, output } = await run(at, await login(at, { "cart TestAdd": "passed", "till TestPay": "passed" }));
  assert.deepEqual([status, ran], [0, ["cart.TestAddTwo", "cart.TestRemove", "till.TestAdd"]], output);
});

test("a recorded pass whose name could mean more in Go's -skip pattern runs, and isn't counted as left out", async () => {
  const at = project({ "cart/cart_test.go": goFile("cart", goTest("TestAdd") + goTest("TestÉté")) });
  const { status, ran, output } = await run(at, await login(at, { "cart TestAdd": "passed", "cart TestÉté": "passed" }));
  assert.deepEqual([status, ran], [0, ["cart.TestÉté"]], output);
  assert.match(output, /leaving out 1 tests/);
});

test("when everything has passed, no test runs", async () => {
  const at = shop();
  const all = Object.fromEntries(everything.map((name) => [name.replace(".", " "), "passed"]));
  const { status, ran, output } = await run(at, await login(at, all));
  assert.deepEqual([status, ran], [0, []], output);
  assert.doesNotMatch(output, /plain command/);
});

test("a recorded failure stops the run at once and names the test and its run", async () => {
  const at = shop();
  const { id, env } = await login(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
  const { status, ran, output } = await run(at, { env });
  assert.deepEqual([status, ran], [1, []], output);
  assert.ok(output.includes("example.com/shop/till TestPay") && output.includes(id), output);
});

test("a failing test fails the run and shows its output", async () => {
  const at = shop(`t.Fatal("wrong total")`);
  const { status, ran, output } = await run(at, await login(at, { "till TestPay": "passed" }));
  assert.deepEqual([status, ran], [1, everything.slice(0, 4)], output);
  assert.match(output, /wrong total/);
  assert.doesNotMatch(output, /plain command/);
});

test("code that doesn't compile, a panic and an early exit all fail", async () => {
  for (const body of ["undefined()", `panic("boom")`, "os.Exit(3)"]) {
    const at = shop(body);
    const { status, output } = await run(at, await login(at));
    assert.notEqual(status, 0, output);
    assert.doesNotMatch(output, /plain command/);
  }
});

test("results for other code, another suite or another Go version don't count", async () => {
  const at = shop();
  const passes = { "cart TestAdd": "passed" };
  for (const more of [{ tree: "2".repeat(40) }, { suite: "other" }, { environment: { os: "linux", arch: process.arch, language: "go@1.0.0" } }]) {
    const { status, ran, output } = await run(at, await login(at, passes, more));
    assert.deepEqual([status, ran], [0, everything], output);
    assert.doesNotMatch(output, /no answer|plain command/);
  }
  const { env } = await login(at, passes);
  writeFileSync(join(at.path, "new-file"), "");
  assert.deepEqual((await run(at, { env })).ran, everything, "an untracked file changes the code");
});

test("without a usable answer from the service, every test runs", async (t) => {
  const at = shop();
  const { env } = await login(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
  let reply;
  const odd = createServer((_, response) => reply(response)).listen(0, "127.0.0.1");
  await once(odd, "listening");
  t.after(() => { odd.closeAllConnections(); odd.close(); });
  const DEJAVU_URL = `http://127.0.0.1:${odd.address().port}`;
  const replies = {
    "500": (response) => response.writeHead(500).end("{}"),
    "not JSON": (response) => response.end("<html>"),
    "other JSON": (response) => response.end(`{"results":[{"name":1}]}`),
    "cut off": (response) => { response.writeHead(200, { "Content-Length": 500 }); response.write(`{"results":[`); setImmediate(() => response.destroy()); },
    "silence": () => {},
  };
  for (const [what, answer] of Object.entries(replies)) {
    reply = answer;
    const started = Date.now();
    const { status, ran, output } = await run(at, { env: { ...env, DEJAVU_URL } });
    assert.deepEqual([status, ran], [0, everything], `${what}: ${output}`);
    assert.ok(Date.now() - started < 20_000, what);
  }
  const wrongLogin = await run(at, { env: { ...env, DEJAVU_TOKEN: "wrong" } });
  assert.deepEqual([wrongLogin.status, wrongLogin.ran], [0, everything]);
  const noToken = await run(at, { env: { DEJAVU_URL: env.DEJAVU_URL } });
  assert.deepEqual([noToken.status, noToken.ran], [0, everything]);
});

test("HTTPS works with a certificate curl trusts, and only then; the token stays out of sight", async (t) => {
  const at = shop();
  const { env } = await login(at, { "cart TestAdd": "passed" });
  const [key, cert] = [join(folder, "key.pem"), join(folder, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  let inArguments;
  const front = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (request, response) => {
    // While curl waits for this answer, look for the token in every process's arguments.
    inArguments = execFileSync("ps", ["-eww", "-o", "args"], { encoding: "utf8" }).includes(env.DEJAVU_TOKEN);
    const answer = await fetch(running.url + request.url, { headers: { Authorization: request.headers.authorization } });
    response.end(await answer.text());
  }).listen(0, "127.0.0.1");
  await once(front, "listening");
  t.after(() => front.close());
  const DEJAVU_URL = `https://127.0.0.1:${front.address().port}`;
  const trusted = await run(at, { env: { ...env, DEJAVU_URL, CURL_CA_BUNDLE: cert } });
  assert.deepEqual([trusted.status, trusted.ran], [0, everything.slice(1)], trusted.output);
  assert.equal(inArguments, false);
  const untrusted = await run(at, { env: { ...env, DEJAVU_URL } });
  assert.deepEqual([untrusted.status, untrusted.ran], [0, everything], untrusted.output);
  for (const { output } of [trusted, untrusted]) assert.ok(!output.includes(env.DEJAVU_TOKEN));
  const plainHttp = await run(at, { env: { ...env, DEJAVU_URL: "http://example.com" } });
  assert.match(plainHttp.output, /must start with https/);
});

test("tests can't see the token or the report folder", async () => {
  const at = shop(`for _, v := range os.Environ() { if len(v) > 7 && v[:7] == "DEJAVU_" { t.Error("leaked " + v[:12]) } }`);
  const { status, output } = await run(at, await login(at));
  assert.equal(status, 0, output);
});

// The safety net. Each fake `dejavu` below is wrong in its own way.

const fakeTool = (script) => {
  const path = mkdtempSync(join(folder, "fake-"));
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
};

for (const [what, script] of Object.entries(broken)) {
  test(`safety net: if dejavu ${what}, the plain command decides`, { concurrency: true }, async () => {
    const tool = script === null ? null : fakeTool(script);
    const env = { DEJAVU_HANG_LIMIT: "2", DEJAVU_TOKEN: "x" };
    const failing = shop(`t.Fatal("wrong total")`);
    const passing = shop();
    const [bad, good] = await Promise.all([run(failing, { tool, env }), run(passing, { tool, env })]);
    assert.deepEqual([bad.status, bad.ran], [1, everything], bad.output);
    assert.deepEqual([good.status, good.ran], [0, everything], good.output);
  });
}

test("safety net: if dejavu is killed halfway, the plain command decides", async () => {
  const at = shop(`time.Sleep(3 * time.Second); t.Fatal("wrong total")`);
  // This project needs one more import.
  const file = join(at.path, "cart/cart_test.go");
  writeFileSync(file, readFileSync(file, "utf8").replace(`"os";`, `"os"; "time";`));
  const { status, ran, output } = await run(at, {
    ...(await login(at)),
    during: async () => {
      while (!existsSync(at.marks)) await new Promise((resolve) => setTimeout(resolve, 50));
      const [pid] = execFileSync("pgrep", ["-f", "^dejavu run --suite unit"], { encoding: "utf8" }).split("\n");
      process.kill(Number(pid), "SIGKILL");
    },
  });
  assert.equal(status, 1, output);
  assert.match(output, /no usable verdict/);
  assert.ok(ran.includes("till.TestPay"), output);
});

test("safety net: stopping the script stops the tests and never passes", async () => {
  const at = shop("select {}");
  const { status, output } = await run(at, {
    ...(await login(at)),
    during: async (child) => {
      while (!existsSync(at.marks)) await new Promise((resolve) => setTimeout(resolve, 50));
      child.kill("SIGTERM");
    },
  });
  assert.equal(status, 130, output);
});

test("a command the trial can't read runs plainly", async () => {
  const at = shop();
  const { status, ran, output } = await run(at, { ...(await login(at, { "cart TestAdd": "passed" })), args: ["run", "--suite", "unit", "--", "go", "test", "-v", "-run", "TestAdd", "./..."] });
  assert.deepEqual([status, ran], [0, ["cart.TestAdd", "cart.TestAddTwo", "till.TestAdd"]], output);
});
