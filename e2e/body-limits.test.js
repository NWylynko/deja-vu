// The memory for request bodies, connections and slow callers: the service keeps answering, within 512 MiB.
// Some of these wait a minute. Node goes by the names of the files, and this one comes early, so that others run
// next to it instead of after it.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { startService } from "./service.js";

let running, port;
before(async () => {
  running = await startService();
  port = Number(new URL(running.url).port);
});
after(() => running.stop());

/** Each of the two budgets in service/body_budget.blood. */
const BUDGET = 32 * 1024 * 1024;
const code = { tree: "1".repeat(40), suite: "unit", os: "linux", arch: "x64", language: "go@1.27.5" };
const lookUp = (token) => running.call("GET", `/v1/results?${new URLSearchParams(code)}`, { token });
const memory = () => Number(readFileSync(`/proc/${running.service.pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)[1]) * 1024;
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

/** A run of just under 5 MiB, the largest save the contract allows. */
function largeRun(branch = "agent/cart") {
  const results = Array.from({ length: 18_000 }, (_, n) => ({ name: `example.com/shop/cart Test${n} ${"x".repeat(200)}`, outcome: "passed", milliseconds: n }));
  const body = JSON.stringify({
    id: randomUUID(), tree: randomBytes(20).toString("hex"), commit: "a".repeat(40), branch, suite: "unit",
    environment: { os: "linux", arch: "x64", language: "go@1.27.5" }, rerun: false, completion: "complete", results,
  });
  assert.ok(body.length > 5_000_000 && body.length <= 5 * 1024 * 1024, `the run has ${body.length} bytes`);
  return body;
}

/** A connection that keeps every byte it gets, and can wait for one whole answer. */
function open() {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  socket.received = "";
  socket.on("data", (data) => (socket.received += data));
  socket.ended = once(socket, "close");
  return socket;
}

/** The next whole answer on `socket` after `from` bytes, or "closed". Only for answers with a JSON body or none. */
async function answer(socket, from = 0) {
  for (;;) {
    const text = socket.received.slice(from);
    const end = text.indexOf("\r\n\r\n");
    if (end >= 0) {
      const head = text.slice(0, end);
      const length = Number(head.match(/content-length: (\d+)/i)?.[1] ?? 0);
      if (/^HTTP\/1.1 1\d\d /.test(head)) return { status: Number(head.split(" ")[1]), length: end + 4, interim: true };
      if (text.length >= end + 4 + length) {
        const body = text.slice(end + 4, end + 4 + length);
        return { status: Number(head.split(" ")[1]), length: end + 4 + length, body: body && JSON.parse(body) };
      }
    }
    if (socket.destroyed) return { status: "closed" };
    await Promise.race([once(socket, "data"), socket.ended]);
  }
}

const head = (method, path, token, length, more = "") =>
  `${method} ${path} HTTP/1.1\r\nHost: x\r\nX-Test-Client-Address: ${randomUUID()}\r\n` +
  `${token === undefined ? "" : `Authorization: Bearer ${token}\r\n`}Content-Type: application/json\r\nContent-Length: ${length}\r\n${more}\r\n`;

/**
 * Sends a save with `Expect: 100-continue`, so that the body goes only once the service has room for it.
 * Gives the final answer, or "closed".
 */
async function save(token, body) {
  const socket = open();
  try {
    socket.write(head("POST", "/v1/runs", token, Buffer.byteLength(body), "Expect: 100-continue\r\n"));
    const first = await answer(socket);
    if (!first.interim) return first;
    socket.write(body);
    return await answer(socket, first.length);
  } finally {
    socket.destroy();
  }
}

/** Starts a save of `length` bytes and sends only `sent` of them. Resolves once the service has them or answered. */
async function hold(token, length, sent) {
  const socket = open();
  socket.write(head("POST", "/v1/runs", token, length, "Expect: 100-continue\r\n"));
  const first = await answer(socket);
  socket.first = first;
  if (first.interim) {
    if (!socket.write(Buffer.alloc(sent, 0x20))) await Promise.race([once(socket, "drain"), socket.ended]);
  }
  return socket;
}

const fakeRepositoryToken = () => `dejavu_${randomBytes(32).toString("hex")}`;

test("bodies being read at once stay within a fixed budget, and lookups and GitHub's saves go on", async (t) => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const unknownKey = () => running.issuer.token(repository, { header: { kid: "another" } });
  const wrongSignature = () => running.issuer.token(repository, { signature: "unpublished-key" });
  const before = memory();
  // Logins that anyone can make up. Each sends all but the last byte of the largest body the service reads.
  const size = 6_000_000;
  const made = [() => "nope", fakeRepositoryToken, unknownKey, wrongSignature].flatMap((login) => Array.from({ length: 15 }, login));
  const held = await Promise.all(made.map((login) => hold(login, size, size - 1)));
  let peak = 0;
  for (let i = 0; i < 20; i++) {
    peak = Math.max(peak, memory());
    await sleep(100);
  }
  const statuses = {};
  for (const { first } of held) statuses[first.status] = (statuses[first.status] ?? 0) + 1;
  t.diagnostic(`first answers ${JSON.stringify(statuses)}; memory ${megabytes(before)}, then ${megabytes(peak)} with 60 bodies held`);
  try {
    assert.ok(peak - before < 2 * BUDGET + 20e6, `memory grew by ${megabytes(peak - before)}`);
    // Only made-up logins that can't be checked before the body get room, and only in their own budget.
    assert.equal(statuses[100], Math.floor(BUDGET / size));
    const lookup = await Promise.race([lookUp(token), sleep(3000).then(() => ({ status: "no answer within 3 seconds" }))]);
    assert.equal(lookup.status, 200);
    const github = await save(running.issuer.token(repository), largeRun());
    assert.equal(github.status, 201);
    const repositoryToken = await save(token, largeRun());
    assert.equal(repositoryToken.status, 503);
    assert.equal(repositoryToken.body.code, "unavailable");
    t.diagnostic(`memory ${megabytes(memory())} after GitHub's save`);
    // The last byte: then each is refused, and its room comes back at once.
    const reading = held.filter(({ first }) => first.status === 100);
    for (const socket of reading) socket.write(" ");
    for (const socket of reading) assert.equal((await answer(socket, socket.first.length)).status, 401);
    assert.equal((await save(token, largeRun())).status, 201);
  } finally {
    for (const socket of held) socket.destroy();
  }
});

test("each budget is given back after a save, a refused login, an aborted body and one that stopped arriving", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const github = () => running.issuer.token(repository);
  // Six bodies of 6 MB don't fit in one budget, so each is given back before the next.
  for (let i = 0; i < 7; i++) {
    assert.equal((await save(token, largeRun())).status, 201);
    assert.equal((await save(github(), largeRun())).status, 201);
    assert.equal((await save(fakeRepositoryToken(), largeRun())).status, 401);
    assert.equal((await save(running.issuer.token(repository, { header: { kid: "another" } }), largeRun())).status, 401);
    assert.equal((await save(github(), largeRun("agent/other"))).status, 403);
  }
  // Fill both budgets with bodies that are aborted, or stop arriving.
  const size = 6_000_000;
  const fill = (login) => Array.from({ length: Math.floor(BUDGET / size) }, (_, n) => hold(login(), size, 1_000_000).then((socket) => {
    assert.equal(socket.first.status, 100);
    if (n % 2 === 0) socket.destroy();
    return socket;
  }));
  const started = Date.now();
  const held = await Promise.all([...fill(fakeRepositoryToken), ...fill(github)]);
  assert.equal((await save(token, largeRun())).status, 503);
  assert.equal((await save(github(), largeRun())).status, 503);
  assert.equal((await lookUp(token)).status, 200);
  // Those that stop arriving are closed after 10 seconds without a byte.
  await Promise.all(held.map((socket) => socket.ended));
  assert.ok(Date.now() - started < 15_000, `they were closed after ${Date.now() - started} ms`);
  // Their room comes back once Blood would have ended them anyway: 60 seconds after their headers, and a little more.
  for (const login of [token, github()]) {
    let status;
    while ((status = (await save(login, largeRun())).status) === 503) {
      assert.ok(Date.now() - started < 75_000, "the budget never came back");
      await sleep(1000);
    }
    assert.equal(status, 201);
  }
  assert.ok(Date.now() - started > 55_000, `the budget came back after ${Date.now() - started} ms`);
}, { timeout: 150_000 });

test("a lookup on a new connection is answered at once with 300 connections waiting for their next request", async () => {
  const token = running.createToken(running.addRepository());
  const path = `/v1/results?${new URLSearchParams(code)}`;
  const waiting = Array.from({ length: 300 }, (_, n) => {
    const socket = open();
    socket.write(head("GET", n % 2 ? path : "/healthz", n % 2 ? token : undefined, 0));
    return socket;
  });
  try {
    const answered = await Promise.race([Promise.all(waiting.map((socket) => answer(socket))), sleep(5000).then(() => [])]);
    assert.equal(answered.filter(({ status }) => status === 200).length, 300);
    const lookup = await Promise.race([lookUp(token), sleep(3000).then(() => ({ status: "no answer within 3 seconds" }))]);
    assert.equal(lookup.status, 200);
  } finally {
    for (const socket of waiting) socket.destroy();
  }
});

test("a lookup is answered at once with 300 connections whose headers stop, and those are closed within seconds", async () => {
  const token = running.createToken(running.addRepository());
  const started = Date.now();
  const stopped = Array.from({ length: 300 }, () => {
    const socket = open();
    socket.write("GET /v1/results HTTP/1.1\r\nHost: x\r\n");
    return socket;
  });
  // And a body that stops arriving.
  stopped.push(await hold(token, 1_000_000, 1000));
  try {
    await sleep(500);
    const lookup = await Promise.race([lookUp(token), sleep(3000).then(() => ({ status: "no answer within 3 seconds" }))]);
    assert.equal(lookup.status, 200);
    await Promise.all(stopped.map((socket) => Promise.race([socket.ended, sleep(20_000)])));
    assert.ok(stopped.every((socket) => socket.destroyed), "some are still open");
    assert.ok(Date.now() - started < 15_000, `they were closed after ${Date.now() - started} ms`);
  } finally {
    for (const socket of stopped) socket.destroy();
  }
});

test("a save of 5 MiB that arrives slowly, with pauses of up to 8 seconds, is saved", async (t) => {
  const repository = running.addRepository();
  const body = Buffer.from(largeRun());
  const socket = open();
  try {
    const started = Date.now();
    socket.write(head("POST", "/v1/runs", running.issuer.token(repository), body.length));
    // 128 KiB a second, so about 41 seconds, and one pause of 8 seconds: 5 MiB in 60 seconds needs 90 KB a second.
    const step = 128 * 1024;
    for (let at = 0; at < body.length; at += step) {
      socket.write(body.subarray(at, at + step));
      await sleep(at === step * 10 ? 8000 : 1000);
    }
    const { status } = await answer(socket);
    t.diagnostic(`saved in ${Date.now() - started} ms`);
    assert.equal(status, 201);
  } finally {
    socket.destroy();
  }
}, { timeout: 120_000 });

test("complete requests that wait over a minute for a worker are still answered", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const path = `/v1/results?${new URLSearchParams(code)}`;
  const wakePostgres = running.freezePostgres();
  let waiting;
  const started = Date.now();
  try {
    // Four workers, each about 7 seconds on a request while Postgres doesn't answer: the last wait over a minute.
    waiting = Array.from({ length: 44 }, (_, n) => {
      const socket = open();
      if (n === 43) {
        const body = JSON.stringify({ id: randomUUID(), tree: code.tree, suite: code.suite, commit: "a".repeat(40), branch: "agent/cart", environment: { os: "linux", arch: "x64", language: "go@1.27.5" }, rerun: false, completion: "complete", results: [] });
        socket.write(head("POST", "/v1/runs", token, Buffer.byteLength(body)) + body);
      } else {
        socket.write(head("GET", path, token, 0));
      }
      return socket;
    });
    const answers = await Promise.all(waiting.map((socket) => answer(socket)));
    assert.ok(Date.now() - started > 65_000, `all were answered after ${Date.now() - started} ms`);
    assert.deepEqual([...new Set(answers.map(({ status }) => status))], [503]);
  } finally {
    wakePostgres();
    for (const socket of waiting ?? []) socket.destroy();
  }
  assert.equal((await lookUp(token)).status, 200);
}, { timeout: 180_000 });

test("many tiny bodies that stop halfway take at most 512 places in each budget, and lookups and GitHub's saves go on", async (t) => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const github = () => running.issuer.token(repository);
  // Each is charged 64 KiB, however small: 32 MiB hold 512 of them. Their room comes back only after 65 seconds.
  const tiny = async (logins) => {
    const held = await Promise.all(logins.map((login) => hold(login, 2, 1)));
    const statuses = {};
    for (const { first } of held) statuses[first.status] = (statuses[first.status] ?? 0) + 1;
    return { held, statuses };
  };
  const unchecked = await tiny(Array.from({ length: 520 }, fakeRepositoryToken));
  t.diagnostic(`made-up logins: ${JSON.stringify(unchecked.statuses)}`);
  try {
    assert.deepEqual(unchecked.statuses, { 100: 512, 503: 8 });
    assert.equal((await lookUp(token)).status, 200);
    assert.equal((await save(github(), largeRun())).status, 201);
    assert.equal((await save(token, largeRun())).status, 503);
  } finally {
    for (const socket of unchecked.held) socket.destroy();
  }
  const checked = await tiny(Array.from({ length: 520 }, github));
  t.diagnostic(`GitHub's logins: ${JSON.stringify(checked.statuses)}`);
  try {
    assert.deepEqual(checked.statuses, { 100: 512, 503: 8 });
    assert.equal((await lookUp(token)).status, 200);
    assert.equal((await save(github(), largeRun())).status, 503);
  } finally {
    for (const socket of checked.held) socket.destroy();
  }
});
