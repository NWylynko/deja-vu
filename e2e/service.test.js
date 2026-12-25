// What the contract's cases can't show: odd requests, load, crashes, cleanup and a stuck Postgres.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { after, before, test } from "node:test";
import { startService } from "./service.js";

let running;
before(async () => { running = await startService(); });
after(() => running.stop());

const code = { tree: "1".repeat(40), suite: "unit", os: "linux", arch: "x64", language: "go@1.27.5" };
const lookUp = (token, parameters = code) => running.call("GET", `/v1/results?${new URLSearchParams(parameters)}`, { token });
const run = (results, more = {}) => ({
  id: randomUUID(), tree: code.tree, commit: "a".repeat(40), branch: "agent/cart", suite: "unit",
  environment: { os: "linux", arch: "x64", language: "go@1.27.5" }, rerun: false, completion: "complete", results, ...more,
});
const result = (name, outcome = "passed") => ({ name, outcome, milliseconds: 1 });
const many = (count) => Array.from({ length: count }, (_, n) => result(`example.com/shop/cart Test${n}`));
const outcomes = async (repository, tree = code.tree, login = {}) => {
  const { status, body } = await lookUp(running.issuer.token(repository, login), { ...code, tree });
  assert.equal(status, 200);
  return Object.fromEntries(body.results.map(({ name, outcome }) => [name, outcome]));
};

test("a token that was altered, malformed or extended is refused", async () => {
  const repository = running.addRepository();
  const good = running.issuer.token(repository);
  assert.equal((await lookUp(good)).status, 200);
  const [header, payload, signature] = good.split(".");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = JSON.parse(Buffer.from(payload, "base64url"));
  const bad = {
    "other claims under the old signature": [header, encode({ ...claims, exp: claims.exp + 1 }), signature].join("."),
    "a signature cut short": good.slice(0, -4),
    "no signature": `${header}.${payload}.`,
    "two parts": `${header}.${payload}`,
    "four parts": `${good}.${signature}`,
    "padding": `${good}=`,
    "not base64": "a.b!.c",
    "nothing": "",
    "an unknown critical extension": running.issuer.token(repository, { header: { crit: ["b64"], b64: false } }),
    "an unknown key": running.issuer.token(repository, { header: { kid: "another" } }),
    "a list of audiences": running.issuer.token(repository, { claims: { aud: ["https://dejavu.wylynko.dev"] } }),
    "no expiry": running.issuer.token(repository, { claims: { exp: undefined } }),
    "a huge expiry": running.issuer.token(repository, { claims: { exp: 1e300 } }),
    "SQL for an ID": running.issuer.token(repository, { claims: { repository_id: "1 or true" } }),
  };
  for (const [what, token] of Object.entries(bad)) {
    const answer = await lookUp(token);
    assert.equal(answer.status, 401, what);
    assert.equal(answer.body.code, "unauthorized", what);
  }
});

test("GitHub's times count with 60 seconds to spare and no more, and only the ID says which repository it is", async () => {
  const repository = running.addRepository("example/renamed");
  const other = running.addRepository("example/other");
  await running.saveRun(repository, run([result("mine")]));
  await running.saveRun(other, run([result("theirs")]));
  const status = async (options) => (await lookUp(running.issuer.token(repository, options))).status;
  assert.deepEqual(
    [await status({ expiresIn: -50 }), await status({ expiresIn: -70 }), await status({ validIn: 50 }), await status({ validIn: 70, expiresIn: 600 })],
    [200, 401, 200, 401]);
  // A repository renamed on GitHub, or a token that names another listed one: the ID decides.
  for (const name of ["example/new-name", "example/other"]) {
    assert.deepEqual(await outcomes(repository, code.tree, { claims: { repository: name } }), { mine: "passed" }, name);
  }
});

test("requests that bend the contract are refused, and nothing is saved", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const good = run([result("a b")]);
  const text = JSON.stringify(good);
  const bad = {
    "a field twice": text.replace('"rerun"', '"suite":"unit","rerun"'),
    "a second document": `${text}{}`,
    "a list": `[${text}]`,
    "nothing": "",
    "null for a branch": JSON.stringify({ ...good, branch: null }),
    "an empty branch": JSON.stringify({ ...good, branch: "" }),
    "a space in the branch": JSON.stringify({ ...good, branch: "a b" }),
    "a long branch": JSON.stringify({ ...good, branch: "é".repeat(256) }),
    "NUL in a name": JSON.stringify(run([result("a\0b")])),
    "half a character in a name": text.replace("a b", "\\ud83d"),
    "the other half": text.replace("a b", "a\\ude00"),
    "an empty title": JSON.stringify(run([{ ...result("a"), title: "" }])),
    "a fraction of a millisecond": JSON.stringify(run([{ ...result("a"), milliseconds: 1.5 }])),
    "too many milliseconds": JSON.stringify(run([{ ...result("a"), milliseconds: 2 ** 31 }])),
    "text for a boolean": JSON.stringify({ ...good, rerun: "false" }),
    "an ID in capitals": JSON.stringify({ ...good, id: good.id.toUpperCase().replace(/^./, "A") }),
    "deep nesting": "[".repeat(1_000_000),
    "not UTF-8": Buffer.concat([Buffer.from(text.slice(0, -1)), Buffer.from([0xff]), Buffer.from("}")]),
  };
  for (const [what, body] of Object.entries(bad)) {
    const answer = await running.call("POST", "/v1/runs", { token, body });
    assert.deepEqual([answer.status, answer.body.code], [400, "invalid_request"], what);
  }
  const { tree, ...rest } = code;
  for (const query of [`${new URLSearchParams(code)}&suite=unit`, `${new URLSearchParams(rest)}`, ""]) {
    assert.equal((await running.call("GET", `/v1/results?${query}`, { token })).status, 400, query);
  }
  for (const [method, path, status] of [["GET", "/v1/nothing", 404], ["PUT", "/v1/runs", 405]]) {
    const answer = await running.call(method, path, { token });
    assert.deepEqual([answer.status, answer.headers.get("Cache-Control")], [status, "no-store"]);
  }
  assert.deepEqual(await outcomes(repository), {});
});

test("a language with letters other than ASCII is refused, for saving and for looking up", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  for (const language of ["é@1", "日本@1", "gö@1", "go@é", "go@日", "go@1é", "é"]) {
    const save = await running.call("POST", "/v1/runs", { token, body: JSON.stringify(run([result("a b")], { environment: { os: "linux", arch: "x64", language } })) });
    const found = await lookUp(token, { ...code, language });
    assert.deepEqual([save.status, save.body.code, found.status, found.body.code], [400, "invalid_request", 400, "invalid_request"], language);
  }
  assert.deepEqual(await outcomes(repository), {});
});

test("the longest names, titles and branches the contract allows are kept", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  // Random, so that Postgres can't squeeze it under its limit for indexed text.
  const long = (n) => Array.from({ length: n }, () => String.fromCodePoint(0x20000 + Math.floor(Math.random() * 40000))).join("");
  const branch = long(255);
  const longest = { ...result(long(1000)), title: long(1000) };
  await running.saveRun(repository, run([longest], { branch }));
  const { body } = await lookUp(token);
  assert.deepEqual([body.results[0].name, body.results[0].title], [longest.name, longest.title]);
  const escaped = JSON.stringify(run([result("a 😀\t\\u")], { tree: "2".repeat(40), branch })).replace("😀", "\\uD83D\\ude00");
  assert.equal((await running.call("POST", "/v1/runs", { token, body: escaped })).status, 201);
  assert.deepEqual(await outcomes(repository, "2".repeat(40)), { "a 😀\t\\u": "passed" });
  assert.equal((await running.call("DELETE", `/v1/branches/${encodeURIComponent(branch)}`, { token })).status, 204);
  for (const name of ["a/b", "fix#1%2F", "feature/ünï", "it's\"quoted\""]) {
    await running.saveRun(repository, run([], { branch: name }));
    assert.equal((await running.call("DELETE", `/v1/branches/${encodeURIComponent(name)}`, { token })).status, 204, name);
  }
  const { rows } = await running.database.query("select count(*) from runs join repositories on repositories.id = repository_id where github_id = $1 and branch_deleted_at is null", [repository.githubId]);
  assert.equal(rows[0].count, "0");
});

test("a body over the limit is refused without being read, also in chunks", async () => {
  const token = running.createToken(running.addRepository());
  const huge = await running.call("POST", "/v1/runs", { token, body: " ".repeat(20 * 1024 * 1024) }).catch((error) => error);
  assert.ok(huge.status === 413 || huge.cause, "a huge body was accepted");
  const socket = connect(Number(new URL(running.url).port), "127.0.0.1");
  socket.on("error", () => {});
  let answer = "";
  socket.on("data", (data) => (answer += data));
  socket.write(`POST /v1/runs HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nTransfer-Encoding: chunked\r\n\r\n`);
  const chunk = `10000\r\n${" ".repeat(0x10000)}\r\n`;
  for (let i = 0; i < 320 && !socket.destroyed; i++) socket.write(chunk);
  if (!socket.destroyed) await Promise.race([once(socket, "data"), once(socket, "close")]);
  socket.destroy();
  assert.match(answer, /^HTTP\/1.1 413 /);
  assert.equal((await running.call("GET", "/healthz")).status, 200);
});

test("many runs saved at once give the same result as one after the other", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const names = Array.from({ length: 30 }, (_, n) => `example.com/shop Test${n}`);
  const saveAll = (runs) => Promise.all(runs.map((body) => running.call("POST", "/v1/runs", { token, body: JSON.stringify(body) })));
  for (let round = 0; round < 5; round++) {
    const tree = String(round).repeat(40);
    // Every run passes everything, except that each test fails in one of them.
    const runs = names.map((_, failing) => run(names.map((name, n) => result(name, n === failing ? "failed" : "passed")), { tree }));
    for (const { status } of await saveAll(runs)) assert.equal(status, 201);
    assert.deepEqual(await outcomes(repository, tree), Object.fromEntries(names.map((name) => [name, "failed"])));
    // Two deliberate runs at once: whichever is saved last counts, for every test.
    const again = ["passed", "failed"].map((outcome) => run(names.map((name) => result(name, outcome)), { tree, rerun: true }));
    await saveAll(again);
    const { body } = await lookUp(token, { ...code, tree });
    assert.equal(new Set(body.results.map(({ runId }) => runId)).size, 1);
    const { rows } = await running.database.query("select run_id from runs where tree = $1 order by id desc limit 1", [tree]);
    assert.equal(body.results[0].runId, rows[0].run_id);
    await running.saveRun(repository, run(names.map((name) => result(name)), { tree, rerun: true }));
    assert.deepEqual(await outcomes(repository, tree), Object.fromEntries(names.map((name) => [name, "passed"])));
  }
});

test("a lookup while a large run is being saved sees all of it or none of it", async () => {
  const token = running.createToken(running.addRepository());
  const size = 20_000;
  let saved = false;
  const saving = running.call("POST", "/v1/runs", { token, body: JSON.stringify(run(many(size))) }).finally(() => { saved = true; });
  const seen = new Set();
  while (!saved) {
    const { status, body } = await lookUp(token);
    assert.equal(status, 200);
    seen.add(`${body.results.length} ${body.complete}`);
  }
  assert.equal((await saving).status, 201);
  const after = (await lookUp(token)).body;
  seen.add(`${after.results.length} ${after.complete}`);
  assert.ok(seen.has("0 false"), "no lookup came before the save ended");
  assert.deepEqual([...seen].filter((answer) => answer !== "0 false"), [`${size} true`]);
});

test("a run is removed a day after its branch, or after 30 days, with every run for the same code", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const quiet = running.addRepository("example/quiet");
  const save = (number, branch, outcome = "passed", of = repository) =>
    running.saveRun(of, run([result(`Test${number}`, outcome)], { tree: String(number).repeat(40), branch }));
  const age = (column, number, interval) =>
    running.database.query(`update runs set ${column} = ${column} - $1::interval where tree = $2`, [interval, String(number).repeat(40)]);
  await save(1, "gone", "failed");
  await save(1, "main");
  await save(2, "gone");
  await save(3, "main");
  await save(4, "main");
  await save(5, "main", "passed", quiet);
  await running.call("DELETE", "/v1/branches/gone", { token });
  await save(6, "gone");
  await age("branch_deleted_at", 1, "24 hours");
  await age("branch_deleted_at", 2, "23 hours 59 minutes");
  await running.call("DELETE", "/v1/branches/gone", { token }); // Marking it again doesn't restart the day.
  await age("recorded_at", 3, "30 days");
  await age("recorded_at", 4, "29 days 23 hours");
  await age("recorded_at", 5, "31 days");

  await save(7, "main");

  const left = async (of) => (await running.database.query(
    "select left(tree, 1) as tree from runs join repositories on repositories.id = repository_id where github_id = $1 order by tree", [of.githubId])).rows.map(({ tree }) => tree).join("");
  assert.equal(await left(repository), "2467");
  assert.equal(await left(quiet), "", "a repository nobody uses is cleaned up too");
  assert.deepEqual(await outcomes(repository, "1".repeat(40)), {});
  const { rows } = await running.database.query(
    "select tests.name from tests join repositories on repositories.id = repository_id where github_id = any($1) order by name", [[repository.githubId, quiet.githubId]]);
  assert.deepEqual(rows.map(({ name }) => name), ["Test2", "Test4", "Test6", "Test7"]);
});

test("the log says how many runs a deleted branch marked, and how many cleaning up removed", async () => {
  const [shop, busy] = [running.addRepository(), running.addRepository("example/busy")];
  const token = running.createToken(shop);
  const report = async (branch) => {
    const { status, body } = await running.call("DELETE", `/v1/branches/${encodeURIComponent(branch)}`, { token });
    assert.deepEqual([status, body], [204, ""]);
  };
  const from = running.log.join("").length;
  for (const tree of ["1", "2", "3"]) await running.saveRun(shop, run([result("TestSecret")], { tree: tree.repeat(40), branch: "agent/secret" }));
  await running.saveRun(shop, run([result("TestSecret")], { branch: "main" }));
  await running.saveRun(busy, run([result("TestSecret")], { branch: "agent/secret" }));
  const marked = (count) => `branch deleted: marked ${count} runs of repository ${shop.githubId}`;
  const removed = (count, { githubId }) => `cleanup: removed ${count} runs of repository ${githubId}`;
  await report("agent/secret");
  await running.waitForLogLine(marked(3));
  await report("agent/secret-nobody-knows");
  await running.waitForLogLine(marked(0));

  await running.database.query(
    "update runs set recorded_at = recorded_at - interval '31 days' from repositories where repositories.id = repository_id and github_id = any($1)", [[shop.githubId, busy.githubId]]);
  // While another save holds the repository, nothing of it can be removed, so nothing is logged.
  const holder = await running.database.connect();
  await holder.query("begin");
  await holder.query("select id from repositories where github_id = $1 for update", [busy.githubId]);
  await running.saveRun(shop, run([], { tree: "9".repeat(40) }));
  await running.waitForLogLine(removed(4, shop));
  await holder.query("rollback");
  holder.release();
  await running.saveRun(shop, run([], { tree: "9".repeat(40) }));
  await running.waitForLogLine(removed(1, busy));

  assert.deepEqual(running.log.join("").slice(from).trim().split("\n"), [marked(3), marked(0), removed(4, shop), removed(1, busy)]);
});

test("the operator manages repositories and tokens, and only hashes are stored", async () => {
  const shop = running.addRepository("example/managed");
  const [first, second] = [running.createToken(shop), running.createToken(shop)];
  assert.match(first, /^dejavu_[0-9a-f]{64}$/);
  assert.match(running.operate("list-repositories"), new RegExp(`^${shop.githubId}\\s+example/managed$`, "m"));
  assert.equal((await lookUp(first)).status, 200);
  const mine = running.operate("list-tokens").split("\n").filter((line) => line.includes("example/managed"));
  assert.equal(mine.length, 2);
  assert.match(mine[0], /last used 20/);
  assert.match(mine[1], /never used/);
  running.operate("revoke-token", mine[0].split(/\s+/)[0]);
  assert.equal((await lookUp(first)).status, 401);
  assert.equal((await lookUp(second)).status, 200);
  assert.match(running.operate("list-tokens"), /example\/managed.*revoked 20/);

  running.operate("add-repository", String(shop.githubId), "example/renamed");
  assert.match(running.operate("list-repositories"), /example\/renamed/);
  await running.saveRun(shop, run([result("a")]));
  running.operate("remove-repository", String(shop.githubId));
  assert.equal((await lookUp(second)).status, 401);
  assert.equal((await lookUp(running.issuer.token(shop))).status, 401);

  for (const wrong of [["nonsense"], ["add-repository"], ["add-repository", "x", "example/shop"], ["create-token", "1"], ["revoke-token", "999999"], ["remove-repository", "1"]]) {
    assert.throws(() => running.operate(...wrong), ({ status }) => status === 1, wrong.join(" "));
  }
  const dump = await running.database.query("select tokens::text from tokens");
  for (const token of [first, second]) assert.ok(!JSON.stringify(dump.rows).includes(token.slice(7)));
});

test("without a needed setting it refuses to start, and says which", () => {
  const start = (changes) => {
    try {
      execFileSync(running.program, { env: { ...running.env, ...changes }, encoding: "utf8", stdio: "pipe", timeout: 10_000 });
    } catch (error) {
      return error;
    }
  };
  for (const name of ["DEJAVU_DATABASE_URL", "DEJAVU_PORT", "DEJAVU_CLIENT_ADDRESS_HEADER"]) {
    const { status, stderr } = start({ [name]: undefined });
    assert.equal(status, 1);
    assert.match(stderr, new RegExp(name));
  }
  const { status, stderr } = start({ DEJAVU_DATABASE_URL: running.env.DEJAVU_DATABASE_URL.replace("disable", "prefer") });
  assert.equal(status, 1);
  assert.match(stderr, /sslmode=disable/);
  assert.ok(!stderr.includes(running.env.DEJAVU_DATABASE_URL.split(":")[2].split("@")[0]), "the password reached the log");
});

test("many lookups, in a row and at once, all get their own answer", async (t) => {
  const repositories = [];
  for (let i = 0; i < 8; i++) {
    const repository = running.addRepository(`example/load-${i}`);
    const results = Array.from({ length: 200 }, (_, n) => ({ name: `example.com/shop/r${i} Test${n}é`, outcome: n % 7 ? "passed" : "failed", milliseconds: n }));
    await running.saveRun(repository, run(results));
    repositories.push({ expected: results.map(({ name, outcome }) => `${name} ${outcome}`).sort().join(), token: running.issuer.token(repository) });
  }
  const memory = () => Number(readFileSync(`/proc/${running.service.pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)[1]);
  const ask = async (i) => {
    if (i % 10 === 9) return assert.equal((await lookUp(running.issuer.token(repositories[0], { signature: "unpublished-key" }))).status, 401);
    const { expected, token } = repositories[i % repositories.length];
    const { status, body } = await lookUp(token);
    assert.equal(status, 200);
    assert.equal(body.results.map(({ name, outcome }) => `${name} ${outcome}`).sort().join(), expected);
  };
  const round = async (count, atOnce) => {
    let next = 0;
    await Promise.all(Array.from({ length: atOnce }, async () => { while (next < count) await ask(next++); }));
  };
  await round(500, 1);
  await round(1500, 50);
  const settled = memory();
  const started = Date.now();
  await round(500, 1);
  await round(4000, 50);
  const grown = memory() - settled;
  t.diagnostic(`4500 lookups of 200 results in ${Date.now() - started} ms; memory ${settled} kB, then ${grown} kB more`);
  assert.equal(running.service.exitCode, null);
  assert.ok(grown < 20_000, `memory grew by ${grown} kB`);
});

test("many wrong logins at once, over connections that stay open, are all refused, and right ones are answered", async () => {
  const token = running.createToken(running.addRepository());
  const path = `/v1/results?${new URLSearchParams(code)}`;
  const requests = 10_000;
  let sent = 0, address;
  const refused = [];
  const caller = async () => {
    const socket = connect(Number(new URL(running.url).port), "127.0.0.1");
    await once(socket, "connect");
    while (sent < requests) {
      // An address is blocked after 100 failed logins, and nothing is counted for it then.
      if (sent++ % 90 === 0) address = randomUUID();
      socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nX-Test-Client-Address: ${address}\r\nAuthorization: Bearer dejavu_wrong\r\n\r\n`);
      let answer = "";
      while (!answer.endsWith("}")) {
        const [part] = await Promise.race([once(socket, "data"), once(socket, "close").then(() => { throw new Error("the service closed the connection"); })]);
        answer += part;
      }
      refused.push(Number(answer.split(" ")[1]));
    }
    socket.destroy();
  };
  const right = async () => { while (sent < requests) assert.equal((await lookUp(token)).status, 200); };
  await Promise.all([right(), ...Array.from({ length: 32 }, caller)]);
  assert.equal(refused.length, requests);
  assert.deepEqual([...new Set(refused)].filter((status) => status !== 401 && status !== 429), []);
  assert.equal(running.service.exitCode, null);
});

test("without Postgres it answers 503, and it recovers as soon as Postgres is back", async () => {
  const token = running.issuer.token(running.addRepository());
  assert.equal((await lookUp(token)).status, 200);
  running.stopPostgres();
  assert.equal((await lookUp(token)).status, 503);
  const down = await lookUp(token);
  assert.equal(down.status, 503);
  assert.equal(down.body.code, "unavailable");
  const unhealthy = await running.call("GET", "/healthz");
  assert.equal(unhealthy.status, 503);
  for (const { headers } of [down, unhealthy]) assert.equal(headers.get("Cache-Control"), "no-store");
  running.startPostgres();
  for (let i = 0; i < 8; i++) assert.equal((await lookUp(token)).status, 200);
  // Restarted between two requests: every connection is broken, and no caller notices.
  running.stopPostgres();
  running.startPostgres();
  for (const { status } of await Promise.all(Array.from({ length: 8 }, () => lookUp(token)))) assert.equal(status, 200);
});

test("when Postgres stops answering, callers get 503 in time, and it recovers", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  assert.equal((await lookUp(token)).status, 200);
  const wakePostgres = running.freezePostgres();
  try {
    const started = Date.now();
    const answers = await Promise.all([
      ...Array.from({ length: 4 }, () => lookUp(token)),
      running.call("POST", "/v1/runs", { token, body: JSON.stringify(run(many(20_000))) }),
    ]);
    for (const { status } of answers) assert.equal(status, 503);
    assert.ok(Date.now() - started < 40_000, `it took ${Date.now() - started} ms`);
  } finally {
    wakePostgres();
  }
  assert.equal((await lookUp(token)).status, 200);
});

test("after a crash of the service or of Postgres, no run is half saved", async () => {
  const repository = running.addRepository();
  const token = running.createToken(repository);
  const size = 3000;
  const saveMany = () => Array.from({ length: 8 }, () =>
    running.call("POST", "/v1/runs", { token, body: JSON.stringify(run(many(size))) }).catch(() => ({ status: "cut off" })));
  let confirmed = 0;
  for (let round = 0; round < 6; round++) {
    const saves = saveMany();
    await Promise.race(saves); // So that others are halfway.
    if (round % 2) {
      running.stopPostgres();
      running.startPostgres();
    } else {
      running.service.removeAllListeners("exit");
      running.service.kill("SIGKILL");
      await once(running.service, "exit");
      await running.startProgram(["dejavu service on"]);
    }
    confirmed += (await Promise.all(saves)).filter(({ status }) => status === 201).length;
  }
  const { rows } = await running.database.query(
    "select count(results) as results from runs join repositories on repositories.id = repository_id left join results on results.run_id = runs.id where github_id = $1 group by runs.id", [repository.githubId]);
  assert.ok(rows.length >= confirmed && confirmed > 0, `${confirmed} saves were confirmed, and ${rows.length} are there`);
  assert.deepEqual([...new Set(rows.map(({ results }) => results))], [String(size)]);
  assert.equal((await lookUp(token)).body.results.length, size);
});

test("on SIGTERM it finishes the request it is answering, then stops", async () => {
  const token = running.createToken(running.addRepository());
  const saving = running.call("POST", "/v1/runs", { token, body: JSON.stringify(run(many(20_000))) });
  const lines = running.log.length;
  running.service.removeAllListeners("exit");
  await new Promise((resolve) => setTimeout(resolve, 100)); // The request has to arrive first.
  running.service.kill("SIGTERM");
  const [status] = await once(running.service, "exit");
  assert.equal((await saving).status, 201, running.log.slice(lines).join(""));
  assert.equal(status, 0);
  await running.startProgram(["dejavu service on"]);
});

test("no token ever reached the log", () => {
  const log = running.log.join("");
  assert.match(log, /login refused/);
  assert.doesNotMatch(log, /dejavu_[0-9a-f]|eyJ/);
});
