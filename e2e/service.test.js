import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { root, startService } from "./service.js";

const read = (path) => JSON.parse(readFileSync(`${root}contract/${path}`, "utf8"));
const logins = read("logins.json");
const cases = readdirSync(`${root}contract/cases`).flatMap((file) => read(`cases/${file}`));

let running;
before(async () => { running = await startService(); });
after(() => running.stop());

const query = { tree: "1".repeat(40), suite: "unit", os: "linux", arch: "x64", language: "go@1.27.5" };
async function lookUp(token, parameters = query) {
  const headers = token === undefined ? {} : { Authorization: `Bearer ${token}` };
  const response = await fetch(`${running.url}/v1/results?${new URLSearchParams(parameters)}`, { headers });
  return { status: response.status, headers: response.headers, body: await response.json() };
}
const run = (results, more = {}) => ({
  id: randomUUID(), tree: query.tree, commit: "a".repeat(40), branch: "agent/cart", suite: "unit",
  environment: { os: "linux", arch: "x64", language: "go@1.27.5" }, rerun: false, completion: "complete", results, ...more,
});

/** Compares an answer with a case, as contract/README.md says. */
function matches(actual, expected, seen) {
  const placeholder = typeof expected === "string" && expected.match(/^\{\{(\*|\w+)\}\}$/)?.[1];
  if (placeholder) {
    if (typeof actual !== "string" || actual === "") return false;
    if (placeholder === "*") return true;
    seen[placeholder] ??= actual;
    return seen[placeholder] === actual;
  }
  if (Array.isArray(expected)) {
    const left = [...actual];
    return left.length === expected.length && expected.every((item) => {
      const at = left.findIndex((candidate) => {
        const trial = { ...seen };
        return matches(candidate, item, trial) && Object.assign(seen, trial);
      });
      return at >= 0 && left.splice(at, 1);
    });
  }
  if (expected && typeof expected === "object") return Object.keys(expected).every((key) => matches(actual?.[key], expected[key], seen));
  return actual === expected;
}

// The trial only looks results up. So a saved run goes straight into Postgres, repository tokens
// become GitHub tokens for the same repository, and refused writes, which change nothing, are left out.
const isLookUp = (step) => step.method === "GET" && step.path === "/v1/results";
const notBuilt = (one) =>
  one.steps.some((step) => step.atOnce || step.repeat) ? "it saves at once or counts failed logins"
  : one.rules.includes("same-run-twice") ? "it is about saving"
  : one.steps.some((step) => step.method === "GET" && !isLookUp(step)) ? "it is about /healthz"
  : one.steps.some((step) => logins[step.login]?.revoked) ? "there are no repository tokens"
  : one.steps.some(isLookUp) ? false : "it never looks results up";

for (const one of cases) {
  test(`contract: ${one.name}`, { skip: notBuilt(one) }, async () => {
    const repositories = { A: await running.addRepository(), B: await running.addRepository("example/other") };
    const seen = {};
    for (const step of one.steps) {
      const login = logins[step.login];
      const repository = repositories[login?.repositoryToken ?? "A"];
      if (isLookUp(step)) {
        const token = login && (login.repositoryToken === null ? `dejavu_${"0".repeat(64)}` : running.issuer.token(repository, login.github));
        const answer = await lookUp(token, step.query);
        assert.equal(answer.status, step.expect.status, JSON.stringify(answer.body));
        for (const [name, value] of Object.entries(step.expect.headers ?? {})) assert.equal(answer.headers.get(name), value);
        assert.ok(matches(answer.body, step.expect.body, seen), `${JSON.stringify(answer.body)} is not ${JSON.stringify(step.expect.body)}`);
      } else if (step.expect.status === 201) {
        assert.ok(matches(await running.saveRun(repository, step.body), step.expect.body, seen));
      } else if (step.expect.status === 204) {
        const branch = decodeURIComponent(step.path.split("/").pop());
        await running.database.query("update runs set branch_deleted_at = now() where repository_id = $1 and branch = $2", [repository.id, branch]);
      }
    }
  });
}

test("a token that was altered, malformed or extended is refused", async () => {
  const repository = await running.addRepository();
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
  assert.ok(!running.log.join("").includes(signature), "a token reached the log");
});

test("many lookups, in a row and at once, all get their own answer", async (t) => {
  const repositories = [];
  for (let i = 0; i < 8; i++) {
    const repository = await running.addRepository(`example/load-${i}`);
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
  assert.ok(grown < 8000, `memory grew by ${grown} kB`);
});

test("without Postgres it answers 503, and it recovers when Postgres is back", async () => {
  const token = running.issuer.token(await running.addRepository());
  assert.equal((await lookUp(token)).status, 200);
  running.stopPostgres();
  assert.equal((await lookUp(token)).status, 503);
  const down = await lookUp(token);
  assert.equal(down.status, 503);
  assert.equal(down.body.code, "unavailable");
  running.startPostgres();
  assert.equal((await lookUp(token)).status, 200);
});
