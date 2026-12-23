// Runs `dejavu` the way a project will: through scripts/dejavu, in a Git repository with Go tests.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { root, startService } from "./service.js";

export const goVersion = execFileSync("go", ["env", "GOVERSION"], { encoding: "utf8" }).trim().replace("go", "");
export const goTestAll = ["go", "test", "-count=1", "./..."];
export const unit = { command: goTestAll, language: `go@${goVersion}` };
export const everything = ["cart.TestAdd", "cart.TestAddTwo", "cart.TestRemove", "till.TestAdd", "till.TestPay"];

// CI's own variables would change which branch and which attempt `dejavu` sees.
const surroundings = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GITHUB_|ACTIONS_|DEJAVU_|GOFLAGS$)/.test(name)));

/** Each test leaves a mark when it runs, so we see what ran without trusting any output. */
export const goTest = (name, body = "") => `func ${name}(t *testing.T) { mark("${name}"); ${body} }\n`;
export const goFile = (name, tests, imports = []) => `package ${name}
import (${["os", "testing", ...imports].map((path) => `"${path}"`).join("; ")})
func mark(name string) { f, _ := os.OpenFile(os.Getenv("MARKS"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); f.WriteString("${name}." + name + "\\n"); f.Close() }
${tests}`;

export async function startWorld() {
  const folder = mkdtempSync(join(tmpdir(), "dejavu-command-"));
  const realTool = join(folder, "bin");
  mkdirSync(realTool);
  symlinkSync(join(root, "build/dejavu"), join(realTool, "dejavu"));
  const service = await startService();
  const repositories = new Map();
  const saved = [];
  const answers = {}; // A test can put its own `save` here.

  // Until the service can save, this stands in for POST /v1/runs. Lookups go to the real service.
  const front = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    if (request.method === "GET") {
      const answer = await fetch(service.url + request.url, { headers: { Authorization: request.headers.authorization } });
      return response.writeHead(answer.status).end(await answer.text());
    }
    const run = JSON.parse(body);
    saved.push(run);
    if (answers.save) return answers.save(response);
    const repository = repositories.get(request.headers.authorization.replace("Bearer ", ""));
    if (!repository) return response.writeHead(401).end("{}");
    checkRun(run);
    assert.equal(request.headers["content-type"], "application/json");
    const answer = await service.saveRun(repository, run);
    response.writeHead(201).end(JSON.stringify(answer));
  }).listen(0, "127.0.0.1");
  await once(front, "listening");
  const url = `http://127.0.0.1:${front.address().port}`;

  return {
    folder, realTool, service, saved, answers, url,

    project(files, suites = { unit }) {
      const path = mkdtempSync(join(folder, "project-"));
      const config = typeof suites === "string" ? suites : JSON.stringify({ suites });
      const all = { "go.mod": "module example.com/shop\n\ngo 1.27\n", ...(suites && { "dejavu.json": config }), ...files };
      for (const [name, text] of Object.entries(all)) {
        mkdirSync(dirname(join(path, name)), { recursive: true });
        writeFileSync(join(path, name), text);
      }
      const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: path, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "agent/cart");
      git("add", ".");
      git("commit", "-qm", "test");
      return { path, git, tree: git("rev-parse", "HEAD^{tree}"), commit: git("rev-parse", "HEAD"), marks: `${path}.marks` };
    },
    shop(cartAdd = "", { suites, imports } = {}) {
      return this.project({
        "cart/cart_test.go": goFile("cart", goTest("TestAdd", cartAdd) + goTest("TestAddTwo") + goTest("TestRemove"), imports),
        "till/till_test.go": goFile("till", goTest("TestAdd") + goTest("TestPay")),
      }, suites);
    },

    /** Runs scripts/dejavu, or `program`. `tool` is the folder with `dejavu` in it, if any. */
    async run(at, { tool = realTool, env = {}, suite = "unit", options = [], command = goTestAll, detached = false, args = ["run", "--suite", suite, ...options, "--", ...command], program = join(root, "scripts/dejavu"), folder: inside = "", during } = {}) {
      rmSync(at.marks, { force: true });
      const path = [tool, ...process.env.PATH.split(":").filter((part) => !existsSync(join(part, "dejavu")))].filter(Boolean).join(":");
      const child = spawn(program, args, { cwd: join(at.path, inside), detached, env: { ...surroundings, PATH: path, MARKS: at.marks, ...env } });
      let output = "", stdout = "";
      child.stdout.on("data", (text) => { output += text; stdout += text; });
      child.stderr.on("data", (text) => (output += text));
      await during?.(child);
      const [status, signal] = child.exitCode === null ? await once(child, "close") : [child.exitCode];
      return { status, signal, output, stdout, ran: existsSync(at.marks) ? readFileSync(at.marks, "utf8").trim().split("\n").sort() : [] };
    },
    /** The marks so far, while a run goes on. */
    seen: (at) => readFileSync(at.marks, "utf8").trim().split("\n"),
    check(at, { suites = "unit", ...more }) {
      return this.run(at, { args: ["check", "--suites", suites], ...more });
    },

    /** A new repository on the service, and what `dejavu` needs to log in to it. */
    async login() {
      const repository = await service.addRepository();
      const token = service.issuer.token(repository);
      repositories.set(token, repository);
      return { repository, env: { DEJAVU_URL: url, DEJAVU_TOKEN: token } };
    },
    /** The same, with a run already saved. */
    async recorded(at, outcomes = {}, more = {}) {
      const { repository, env } = await this.login();
      const id = await this.record(at, repository, outcomes, more);
      return { id, repository, env };
    },
    async record(at, repository, outcomes, more = {}) {
      const id = randomUUID();
      await service.saveRun(repository, {
        id, tree: at.tree, commit: at.commit, branch: "agent/cart", suite: "unit", rerun: false, completion: outcomes === allPassed ? "complete" : "incomplete",
        environment: { os: "linux", arch: process.arch, language: `go@${goVersion}` },
        results: Object.entries(outcomes).map(([name, outcome]) => ({ name: name.startsWith("[") ? name : `example.com/shop/${name}`, outcome, milliseconds: 1 })), ...more,
      });
      return id;
    },

    async stop() {
      front.closeAllConnections();
      front.close();
      await service.stop();
      rmSync(folder, { recursive: true });
    },
  };
}

export const allPassed = Object.fromEntries(everything.map((name) => [name.replace(".", " "), "passed"]));
export const outcomes = (run) => Object.fromEntries(run.results.map(({ name, outcome }) => [name.replace("example.com/shop/", ""), outcome]));
export const until = async (condition) => { while (!condition()) await new Promise((resolve) => setTimeout(resolve, 50)); };

/** The rules for a run in contract/openapi.yaml that a mistake in the command could break. */
function checkRun(run) {
  assert.deepEqual(Object.keys(run).filter((key) => key !== "branch").sort(), ["commit", "completion", "environment", "id", "rerun", "results", "suite", "tree"]);
  assert.match(run.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(Object.keys(run.environment).sort(), ["arch", "language", "os"]);
  assert.equal(new Set(run.results.map(({ name }) => name)).size, run.results.length, "a name twice");
  for (const { name, outcome, milliseconds, ...more } of run.results) {
    assert.ok(name.length > 0 && name.length <= 1000 && Number.isInteger(milliseconds) && milliseconds >= 0);
    assert.ok(outcome === "passed" || (outcome === "failed" && run.completion !== "interrupted"), outcome);
    assert.deepEqual(more, {});
  }
}
