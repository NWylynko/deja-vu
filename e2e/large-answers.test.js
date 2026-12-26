// Large answers to lookups: whole and right, within the container's memory, and never in the way of other lookups.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { allPassed, everything, startWorld } from "./project.js";

const MIB = 1024 * 1024;
const environment = { os: "linux", arch: "x64", language: "go@1.27.5" };
/** 58,500 results, 61 MiB; 3,500 results, nearly 4 MiB; and 160 results. Long names keep the saves few. */
const long = "x".repeat(920);
const [large, medium, small] = ["1", "2", "3"].map((digit) => digit.repeat(40));

let world, running, repository, token;
before(async () => {
  world = await startWorld();
  running = world.service;
  repository = running.addRepository();
  token = running.createToken(repository);
  for (let i = 0; i < 13; i++) await save(large, `r${i}`, 4500);
  await save(medium, "m", 3500);
  await save(small, "s", 160);
  await running.database.query("vacuum analyze");
});
after(() => world.stop());

const save = (tree, prefix, count, more = {}) => running.saveRun(repository, {
  id: randomUUID(), tree, suite: "unit", commit: "a".repeat(40), branch: "agent/cart", environment, rerun: false, completion: "complete",
  results: Array.from({ length: count }, (_, n) => ({ name: `${prefix} Test${n} ${long}`, outcome: "passed", milliseconds: n })), ...more,
});

/** A lookup over its own connection. `ended` gives the body without its chunks' lengths, and whether it was whole. */
function lookUp(tree, body = Buffer.alloc(0)) {
  const socket = connect(Number(new URL(running.url).port), "127.0.0.1");
  const parts = [], started = Date.now();
  socket.on("error", () => {});
  socket.on("data", (data) => parts.push(data));
  socket.write(`GET /v1/results?${new URLSearchParams({ tree, suite: "unit", ...environment })} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Test-Client-Address: ${randomUUID()}\r\nAuthorization: Bearer ${token}\r\n${body.length > 0 ? `Content-Length: ${body.length}\r\n` : ""}\r\n`);
  if (body.length > 0) socket.write(body);
  socket.answered = () => parts.length > 0;
  socket.ended = once(socket, "close").then(() => {
    const all = Buffer.concat(parts), end = all.indexOf("\r\n\r\n");
    if (end < 0) return { status: "none", whole: false, ms: Date.now() - started };
    const head = all.toString("latin1", 0, end), status = Number(head.split(" ")[1]);
    let body = all.subarray(end + 4), whole = body.length === Number(head.match(/content-length: (\d+)/i)?.[1]);
    if (/transfer-encoding: chunked/i.test(head)) {
      const chunks = [];
      for (let at = end + 4; ;) {
        const line = all.indexOf("\r\n", at);
        const length = line < 0 ? NaN : parseInt(all.toString("latin1", at, line), 16);
        if (length === 0) whole = true;
        if (!(length > 0)) break;
        chunks.push(all.subarray(line + 2, line + 2 + length));
        at = line + 2 + length + 2;
      }
      body = Buffer.concat(chunks);
    }
    return { status, whole, body, ms: Date.now() - started };
  });
  return socket;
}
const answerOf = async (tree) => {
  const { status, whole, body, ms } = await lookUp(tree).ended;
  return { status, whole, ms, body: whole ? JSON.parse(body) : undefined };
};
/** A caller that reads nothing. */
const stuck = (tree) => {
  const socket = lookUp(tree);
  socket.pause();
  return socket;
};
const until = async (what, condition, ms = 10_000) => {
  const started = Date.now();
  while (!(await condition())) {
    assert.ok(Date.now() - started < ms, `${what}: not within ${ms} ms`);
    await sleep(20);
  }
};
const memory = (which) => Number(readFileSync(`/proc/${running.service.pid}/status`, "utf8").match(new RegExp(`${which}:\\s+(\\d+)`))[1]) * 1024;
const statements = async () => (await running.database.query("select state from pg_stat_activity where query like '%counted_results%' and pid <> pg_backend_pid()")).rows.map(({ state }) => state);
const noneAtWork = async () => (await statements()).every((state) => state === "idle");
/** Waits until the caller with the turn has its answer, as far as the service can send it. */
const settled = async () => {
  await sleep(300);
  await until("Postgres is done", noneAtWork);
  await sleep(300);
};

// One more than there are workers.
test("five of the largest answers at once are all whole and right, within the memory, and small ones don't wait", async (t) => {
  const answers = Array.from({ length: 5 }, () => answerOf(large));
  await sleep(50);
  const waits = [];
  let busy = true;
  const all = Promise.all(answers).finally(() => (busy = false));
  while (busy) {
    const { status, body, ms } = await answerOf(small);
    assert.equal(status, 200);
    assert.equal(body.results.length, 160);
    waits.push(ms);
    await sleep(20);
  }
  const largest = await all;
  t.diagnostic(`most memory ${(memory("VmHWM") / MIB).toFixed()} MiB; small ones took ${Math.max(...waits)} ms at most`);
  assert.ok(memory("VmHWM") < 300 * MIB);
  assert.deepEqual(largest.map(({ status, whole }) => [status, whole]), Array(5).fill([200, true]));
  for (const { status, whole, body } of largest) {
    assert.deepEqual([status, whole, body.complete, new Set(body.results.map(({ name }) => name)).size], [200, true, true, 58_500]);
  }
  assert.ok(Math.max(...waits) < 3000);
});

test("an answer is from one moment, also with a save halfway", async () => {
  // The first and the last of what is looked up. A rerun replaces what was recorded, so the answer shows whether it was seen.
  const names = [`r0 Test0 ${long}`, `r4 Test0 ${long}`, `r12 Test4499 ${long}`];
  const seen = (body) => names.map((name) => body.results.find((result) => result.name === name).outcome);
  const lookup = lookUp(large);
  // Its first rows are read once the service asks for more: then it waits between two statements now and then.
  await until("rows are read", async () => (await statements()).includes("idle in transaction"));
  await save(large, "", 0, { rerun: true, completion: "incomplete", results: names.map((name) => ({ name, outcome: "failed", milliseconds: 1 })) });
  assert.equal(await noneAtWork(), false, "the save came after the lookup");
  const { status, whole, body } = await lookup.ended;
  assert.deepEqual([status, whole], [200, true]);
  assert.deepEqual(seen(JSON.parse(body)), ["passed", "passed", "passed"]);
  assert.deepEqual(seen((await answerOf(large)).body), ["failed", "failed", "failed"]);
  await save(large, "", 0, { rerun: true, results: names.map((name) => ({ name, outcome: "passed", milliseconds: 1 })) });
});

// Everything that needs a taken turn is in this one test, because it takes 30 seconds.
test("a caller that reads nothing is cut off after 30 seconds; until then those that wait hold nothing, and others are answered", async (t) => {
  const started = Date.now();
  const slow = stuck(large);
  await settled();
  const waiting = [lookUp(large), lookUp(large)];
  await settled();
  // None waits with a statement, a transaction or a worker.
  assert.equal(await noneAtWork(), true);
  assert.ok((await answerOf(small)).ms < 1000);

  // Nor with a body. The room for bodies takes five of these at once, so each arrives and starts to wait before the next.
  const before = memory("VmRSS");
  const gone = [];
  for (let i = 0; i < 30; i++) {
    gone.push(lookUp(large, Buffer.alloc(5_900_000, 32)));
    await sleep(150);
  }
  await settled();
  const grown = (memory("VmRSS") - before) / MIB;
  t.diagnostic(`30 waiting lookups with a body each: ${grown.toFixed()} MiB more`);
  assert.ok(grown < 60);

  // Answers under 4 MiB that aren't read share a fixed room. It comes back when the callers go.
  const callers = Array.from({ length: 40 }, () => stuck(medium));
  await settled();
  assert.ok((await answerOf(small)).ms < 1000);
  for (const caller of callers) caller.destroy();
  await sleep(300);
  for (const { status, whole, body } of await Promise.all(Array.from({ length: 6 }, () => answerOf(medium)))) {
    assert.deepEqual([status, whole, body.results.length], [200, true, 3500]);
  }
  assert.ok(Date.now() - started < 25_000, "all of that was while the turn was taken");
  assert.ok([...waiting, ...gone].every((socket) => !socket.answered()), "all of them still wait");

  for (const socket of gone) socket.destroy();
  const answers = await Promise.all(waiting.map(({ ended }) => ended));
  for (const { status, whole } of answers) assert.deepEqual([status, whole], [200, true]);
  t.diagnostic(`the last one was answered ${Date.now() - started} ms after the slow one asked`);
  assert.ok(Date.now() - started > 25_000);
  slow.resume();
  const cut = await slow.ended;
  assert.deepEqual([cut.status, cut.whole], [200, false]);
  assert.throws(() => JSON.parse(cut.body));
  assert.ok(memory("VmHWM") < 300 * MIB);
}, { timeout: 80_000 });

test("the turn is given back when its caller goes, and after an error", async () => {
  for (const isReady of [false, true]) {
    const caller = stuck(large);
    if (isReady) await settled();
    const next = answerOf(large);
    await sleep(300);
    caller.destroy();
    const { status, whole, ms } = await next;
    assert.deepEqual([status, whole], [200, true]);
    assert.ok(ms < 10_000, `${ms} ms`);
  }
  const failing = lookUp(large);
  await until("rows are read", async () => (await statements()).includes("idle in transaction"));
  const wake = running.freezePostgres();
  try {
    assert.equal((await failing.ended).status, 503);
  } finally {
    wake();
  }
  const { status, whole, ms } = await answerOf(large);
  assert.deepEqual([status, whole], [200, true]);
  assert.ok(ms < 10_000, `${ms} ms`);
}, { timeout: 60_000 });

test("`dejavu` runs every test when an answer breaks off, wherever it does", async (t) => {
  const at = world.shop();
  const { env, repository: own } = await world.recorded(at, allPassed);
  // Enough other results for an answer of several pieces.
  const more = Array.from({ length: 3000 }, (_, n) => ({ name: `example.com/shop/other Test${n} ${"x".repeat(200)}`, outcome: "passed", milliseconds: 1 }));
  await world.record(at, own, {}, { results: more, completion: "complete" });
  // Passes on what the service answers to a lookup, up to `limit` bytes. Then it closes the connection, as the service does.
  let limit = Infinity, length;
  const front = createServer((caller) => {
    const service = connect(Number(new URL(running.url).port), "127.0.0.1");
    let sent = 0, isLookup;
    for (const socket of [caller, service]) socket.on("error", () => {});
    caller.on("data", (data) => { isLookup ??= data.toString("latin1").startsWith("GET /v1/results"); service.write(data); });
    caller.on("end", () => service.end());
    service.on("data", (data) => {
      const part = isLookup ? data.subarray(0, Math.max(0, limit - sent)) : data;
      caller.write(part);
      sent += part.length;
      if (isLookup) length = Math.max(length ?? 0, sent);
      if (isLookup && sent >= limit) { caller.end(); service.destroy(); }
    });
    service.on("end", () => caller.end());
  }).listen(0, "127.0.0.1");
  await once(front, "listening");
  t.after(() => front.close());
  const run = () => world.run(at, { env: { ...env, DEJAVU_URL: `http://127.0.0.1:${front.address().port}` } });
  const complete = await run();
  assert.deepEqual([complete.status, complete.ran], [0, []], complete.output);
  const whole = length;
  assert.ok(whole > 600_000, `${whole} bytes`);
  // In the first piece, halfway, and with the whole JSON but not the last chunk, which is "0" and two ends of lines.
  for (limit of [1000, Math.floor(whole / 2), whole - 5]) {
    const { status, ran, output } = await run();
    assert.deepEqual([status, ran], [0, everything], `after ${limit} of ${whole} bytes: ${output}`);
    assert.match(output, /no answer/);
  }
}, { timeout: 80_000 });
