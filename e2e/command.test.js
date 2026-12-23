// How `dejavu run` uses what is recorded, for `go test`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { allPassed, everything, goFile, goTest, goVersion, startWorld } from "./project.js";

let world;
before(async () => { world = await startWorld(); });
after(() => world.stop());

test("with nothing recorded, every test runs", async () => {
  const at = world.shop();
  const { status, ran, output } = await world.run(at, await world.recorded(at));
  assert.deepEqual([status, ran], [0, everything], output);
  assert.match(output, /ok\s+example.com\/shop\/cart/);
  assert.doesNotMatch(output, /no answer|plain command/);
});

test("recorded passes are left out, only in their own package, and the rest run", async () => {
  const at = world.shop();
  const { status, ran, output } = await world.run(at, await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "passed" }));
  assert.deepEqual([status, ran], [0, ["cart.TestAddTwo", "cart.TestRemove", "till.TestAdd"]], output);
});

test("a recorded pass whose name could mean more in Go's -skip pattern runs, and isn't counted as left out", async () => {
  const at = world.project({ "cart/cart_test.go": goFile("cart", goTest("TestAdd") + goTest("TestÉté")) });
  const { status, ran, output } = await world.run(at, await world.recorded(at, { "cart TestAdd": "passed", "cart TestÉté": "passed" }));
  assert.deepEqual([status, ran], [0, ["cart.TestÉté"]], output);
  assert.match(output, /leaving out 1 tests/);
});

test("when everything has passed, no test runs", async () => {
  const at = world.shop();
  const { status, ran, output } = await world.run(at, await world.recorded(at, allPassed));
  assert.deepEqual([status, ran], [0, []], output);
  assert.doesNotMatch(output, /plain command/);
});

test("a recorded failure stops the run at once and names the test and its run", async () => {
  const at = world.shop();
  const { id, env } = await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
  const { status, ran, output } = await world.run(at, { env });
  assert.deepEqual([status, ran], [1, []], output);
  assert.ok(output.includes("example.com/shop/till TestPay") && output.includes(id), output);
});

test("a failing test fails the run and shows its output", async () => {
  const at = world.shop(`t.Fatal("wrong total")`);
  const { status, ran, output } = await world.run(at, await world.recorded(at, { "till TestPay": "passed" }));
  assert.deepEqual([status, ran], [1, everything.slice(0, 4)], output);
  assert.match(output, /wrong total/);
  assert.doesNotMatch(output, /plain command/);
});

test("code that doesn't compile, a panic and an early exit all fail", async () => {
  for (const body of ["undefined()", `panic("boom")`, "os.Exit(3)"]) {
    const at = world.shop(body);
    const { status, output } = await world.run(at, await world.recorded(at));
    assert.notEqual(status, 0, output);
    assert.doesNotMatch(output, /plain command/);
  }
});

test("results for other code, another suite or another Go version don't count", async () => {
  const at = world.shop();
  const passes = { "cart TestAdd": "passed" };
  for (const more of [{ tree: "2".repeat(40) }, { suite: "other" }, { environment: { os: "linux", arch: process.arch, language: "go@1.0.0" } }, { environment: { os: "macos", arch: process.arch, language: `go@${goVersion}` } }]) {
    const { status, ran, output } = await world.run(at, await world.recorded(at, passes, more));
    assert.deepEqual([status, ran], [0, everything], output);
    assert.doesNotMatch(output, /no answer|plain command/);
  }
  const { env } = await world.recorded(at, passes);
  writeFileSync(join(at.path, "new-file"), "");
  assert.deepEqual((await world.run(at, { env })).ran, everything, "an untracked file changes the code");
});

test("without a usable answer from the service, every test runs", async (t) => {
  const at = world.shop();
  const { env } = await world.recorded(at, { "cart TestAdd": "passed", "till TestPay": "failed" });
  const odd = createServer((request, response) => replies[decodeURIComponent(request.url.split("/")[1])](response)).listen(0, "127.0.0.1");
  await once(odd, "listening");
  t.after(() => { odd.closeAllConnections(); odd.close(); });
  const replies = {
    "500": (response) => response.writeHead(500).end("{}"),
    "not JSON": (response) => response.end("<html>"),
    "other JSON": (response) => response.end(`{"results":[{"name":1}]}`),
    "cut off": (response) => { response.writeHead(200, { "Content-Length": 500 }); response.write(`{"results":[`); setImmediate(() => response.destroy()); },
    "silence": () => {},
  };
  await Promise.all(Object.keys(replies).map(async (what) => {
    // Each its own marks, because they run at the same time.
    const own = { ...at, marks: `${at.marks}.${what}` };
    const DEJAVU_URL = `http://127.0.0.1:${odd.address().port}/${encodeURIComponent(what)}`;
    const started = Date.now();
    const { status, ran, output } = await world.run(own, { env: { ...env, DEJAVU_URL } });
    assert.deepEqual([status, ran], [0, everything], `${what}: ${output}`);
    assert.ok(Date.now() - started < 30_000, what);
  }));
  const wrongLogin = await world.run(at, { env: { ...env, DEJAVU_TOKEN: "wrong" } });
  assert.deepEqual([wrongLogin.status, wrongLogin.ran], [0, everything]);
  const noToken = await world.run(at, { env: { DEJAVU_URL: env.DEJAVU_URL } });
  assert.deepEqual([noToken.status, noToken.ran], [0, everything]);
});

test("HTTPS works with a certificate curl trusts, and only then; the token stays out of sight", async (t) => {
  const at = world.shop();
  const { env } = await world.recorded(at, { "cart TestAdd": "passed" });
  const [key, cert] = [join(world.folder, "key.pem"), join(world.folder, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  let inArguments;
  const front = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (request, response) => {
    // While curl waits for this answer, look for the token in every process's arguments.
    inArguments = execFileSync("ps", ["-eww", "-o", "args"], { encoding: "utf8" }).includes(env.DEJAVU_TOKEN);
    const answer = await fetch(world.service.url + request.url, { headers: { Authorization: request.headers.authorization } });
    response.end(await answer.text());
  }).listen(0, "127.0.0.1");
  await once(front, "listening");
  t.after(() => front.close());
  const DEJAVU_URL = `https://127.0.0.1:${front.address().port}`;
  const trusted = await world.run(at, { env: { ...env, DEJAVU_URL, CURL_CA_BUNDLE: cert } });
  assert.deepEqual([trusted.status, trusted.ran], [0, everything.slice(1)], trusted.output);
  assert.equal(inArguments, false);
  const untrusted = await world.run(at, { env: { ...env, DEJAVU_URL } });
  assert.deepEqual([untrusted.status, untrusted.ran], [0, everything], untrusted.output);
  for (const { output } of [trusted, untrusted]) assert.ok(!output.includes(env.DEJAVU_TOKEN));
  const plainHttp = await world.run(at, { env: { ...env, DEJAVU_URL: "http://example.com" } });
  assert.match(plainHttp.output, /must start with https/);
});

test("tests can't see the token or the report folder", async () => {
  const at = world.shop(`for _, v := range os.Environ() { if len(v) > 7 && (v[:7] == "DEJAVU_" || strings.HasPrefix(v, "ACTIONS_ID_TOKEN_")) { t.Error("leaked " + v[:12]) } }`, { imports: ["strings"] });
  const { env } = await world.recorded(at);
  const secrets = { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.com", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" };
  const recorded = await world.run(at, { env: secrets });
  assert.deepEqual([recorded.status, world.saved.length > 0], [0, true], recorded.output);
  const plain = await world.run(at, { env: secrets, command: ["go", "test", "-v", "./..."] });
  assert.equal(plain.status, 0, plain.output);
  const withoutTool = await world.run(at, { env: secrets, tool: null });
  assert.equal(withoutTool.status, 0, withoutTool.output);
});
