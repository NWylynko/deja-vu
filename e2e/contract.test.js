// Plays every case in contract/cases against the running service, as contract/README.md says.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { root, startService } from "./service.js";

const read = (path) => JSON.parse(readFileSync(`${root}contract/${path}`, "utf8"));
const logins = read("logins.json");
const cases = readdirSync(`${root}contract/cases`).flatMap((file) => read(`cases/${file}`));

let running;
const overviewToken = randomBytes(32).toString("hex");
before(async () => { running = await startService({ settings: { DEJAVU_OVERVIEW_TOKEN: overviewToken } }); });
after(() => running.stop());

/** Compares an answer with a case. `seen` holds the placeholders met so far. */
function matches(actual, expected, seen, partial) {
  const placeholder = typeof expected === "string" && expected.match(/^\{\{(\*|\w+)\}\}$/)?.[1];
  if (placeholder) {
    if (typeof actual !== "string" || actual === "") return false;
    if (placeholder === "*") return true;
    seen[placeholder] ??= actual;
    return seen[placeholder] === actual;
  }
  if (Array.isArray(expected)) {
    const left = [...actual];
    return (partial || left.length === expected.length) && expected.every((item) => {
      const at = left.findIndex((candidate) => {
        const trial = { ...seen };
        return matches(candidate, item, trial, partial) && Object.assign(seen, trial);
      });
      return at >= 0 && left.splice(at, 1);
    });
  }
  if (expected && typeof expected === "object") return Object.keys(expected).every((key) => matches(actual?.[key], expected[key], seen, partial));
  return actual === expected;
}

for (const one of cases) {
  test(`contract: ${one.name}`, async () => {
    const repositories = { A: running.addRepository(), B: running.addRepository("example/other") };
    const tokens = { A: running.createToken(repositories.A), B: running.createToken(repositories.B) };
    const revoked = running.createToken(repositories.A);
    running.operate("revoke-token", running.operate("list-tokens").split("\n").at(-1).split(/\s+/)[0]);
    const tokenOf = (name) => {
      if (name === undefined) return undefined;
      const login = logins[name];
      if (login.github) return running.issuer.token(repositories.A, login.github);
      if (login.overviewToken !== undefined) return login.overviewToken ? overviewToken : randomBytes(32).toString("hex");
      if (login.repositoryToken === null) return `dejavu_${randomBytes(32).toString("hex")}`;
      return login.revoked ? revoked : tokens[login.repositoryToken];
    };
    const address = randomUUID();
    const seen = {};
    const send = (step) => {
      const body = step.rawBody ?? (step.body && JSON.stringify(step.body).padEnd(step.padBodyTo ?? 0));
      const query = step.query ? `?${new URLSearchParams(step.query)}` : "";
      return running.call(step.method, step.path + query, { token: tokenOf(step.login), body, address });
    };
    const compare = (answer, { status, headers = {}, body, partial }) => {
      const got = `${answer.status} ${JSON.stringify(answer.body)}`;
      assert.ok([status].flat().includes(answer.status), `${got} is not ${status}`);
      for (const [name, value] of Object.entries(headers)) assert.equal(answer.headers.get(name), value);
      if (body) assert.ok(matches(answer.body, body, seen, partial), `${got} is not ${JSON.stringify(body)}`);
    };
    for (const step of one.steps) {
      if (step.atOnce) {
        const answers = await Promise.all(step.atOnce.map(send));
        answers.forEach((answer, i) => compare(answer, step.atOnce[i].expect));
      } else {
        for (let i = 0; i < (step.repeat ?? 1); i++) compare(await send(step), step.expect);
      }
    }
  });
}
