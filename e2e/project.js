// Runs `dejavu` the way a project will: through scripts/dejavu, in a Git repository with Go tests.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { root, startService } from "./service.js";

export const goVersion = execFileSync("go", ["env", "GOVERSION"], { encoding: "utf8" }).trim().replace("go", "");
export const goTestAll = ["go", "test", "-count=1", "./..."];
export const unit = { command: goTestAll, language: `go@${goVersion}` };
export const everything = ["cart.TestAdd", "cart.TestAddTwo", "cart.TestRemove", "till.TestAdd", "till.TestPay"];

// CI's own variables would change which branch and which attempt `dejavu` sees, and Node's own say that we are a test.
const surroundings = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GITHUB_|ACTIONS_|DEJAVU_|NODE_|NEXTEST|GOFLAGS$|RUSTFLAGS$|DEV_IMAGE$)/.test(name)));

/** Each test leaves a mark when it runs, so we see what ran without trusting any output. */
export const goTest = (name, body = "") => `func ${name}(t *testing.T) { mark("${name}"); ${body} }\n`;
export const goFile = (name, tests, imports = []) => `package ${name}
import (${["os", "testing", ...imports].map((path) => `"${path}"`).join("; ")})
func mark(name string) { f, _ := os.OpenFile(os.Getenv("MARKS"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); f.WriteString("${name}." + name + "\\n"); f.Close() }
${tests}`;

/** How a run is stopped. Ctrl-C reaches every program in the script's group, so it needs `detached`, which gives it one. */
export const waysToStop = {
  "a signal to the script": (script) => script.kill("SIGTERM"),
  "Ctrl-C": (script) => process.kill(-script.pid, "SIGINT"),
};

/** The folders that `mktemp` made here and nobody removed, with what is in them, so that a failure shows whose they are. */
export const leftFolders = (folder) => Object.fromEntries(readdirSync(folder).filter((name) => name.startsWith("tmp.")).map((name) => [name, readdirSync(join(folder, name)).sort()]));

export async function startWorld() {
  const folder = mkdtempSync(join(tmpdir(), "dejavu-command-"));
  const realTool = join(folder, "bin");
  mkdirSync(realTool);
  symlinkSync(join(root, "build/dejavu"), join(realTool, "dejavu"));
  // Node keeps what it compiled here, so that Playwright and Vitest don't start from nothing in every run.
  const compiled = { NODE_COMPILE_CACHE: join(folder, "compiled") };
  const service = await startService();
  const saved = [];
  const answers = {}; // A test can put its own `save` here.

  // Passes everything on to the service, and keeps what `dejavu` saved for the tests to look at.
  const front = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    if (request.method === "POST") {
      saved.push(JSON.parse(body));
      if (answers.save) return answers.save(response);
    }
    const { authorization, "content-type": type } = request.headers;
    const headers = { ...(authorization && { authorization }), ...(type && { "content-type": type }) };
    const answer = await fetch(service.url + request.url, { method: request.method, headers, body: body || undefined });
    response.writeHead(answer.status).end(await answer.text());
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
        writeFileSync(join(path, name), text, { mode: String(text).startsWith("#!") ? 0o755 : 0o644 });
      }
      const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: path, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "agent/cart");
      git("add", ".");
      git("commit", "-qm", "test");
      return { path, git, tree: git("rev-parse", "HEAD^{tree}"), commit: git("rev-parse", "HEAD"), marks: `${path}.marks` };
    },
    shop(cartAdd = "", { suites, imports, files } = {}) {
      return this.project({
        "cart/cart_test.go": goFile("cart", goTest("TestAdd", cartAdd) + goTest("TestAddTwo") + goTest("TestRemove"), imports),
        "till/till_test.go": goFile("till", goTest("TestAdd") + goTest("TestPay")),
        ...files,
      }, suites);
    },

    /** The folder of a `dejavu` that does something else. */
    fakeTool(script) {
      const path = mkdtempSync(join(folder, "fake-"));
      writeFileSync(join(path, "dejavu"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return path;
    },
    /** Runs scripts/dejavu, or `program`. `tool` is the folder with `dejavu` in it, if any. */
    async run(at, { tool = realTool, env = {}, suite = "unit", options = [], command = goTestAll, detached = false, args = ["run", "--suite", suite, ...options, "--", ...command], program = join(root, "scripts/dejavu"), folder: inside = "", during } = {}) {
      rmSync(at.marks, { force: true });
      const path = [tool, ...process.env.PATH.split(":").filter((part) => !existsSync(join(part, "dejavu")))].filter(Boolean).join(":");
      const child = spawn(program, args, { cwd: join(at.path, inside), detached, env: { ...surroundings, ...compiled, PATH: path, MARKS: at.marks, ...env } });
      let output = "", stdout = "";
      child.stdout.on("data", (text) => { output += text; stdout += text; });
      child.stderr.on("data", (text) => (output += text));
      await during?.(child);
      const [status, signal] = child.exitCode === null ? await once(child, "close") : [child.exitCode];
      return { status, signal, output, stdout, ran: existsSync(at.marks) ? readFileSync(at.marks, "utf8").trim().split("\n").sort() : [] };
    },
    /** Waits until no program of the last run is left. Each of them has inherited MARKS. */
    async nothingLeft(at) {
      const left = () => readdirSync("/proc").filter((name) => /^\d+$/.test(name)).filter((pid) => {
        try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`MARKS=${at.marks}`); } catch { return false; }
      });
      await until(() => left().length === 0);
    },
    /** The marks so far, while a run goes on. */
    seen: (at) => readFileSync(at.marks, "utf8").trim().split("\n"),
    check(at, { suites = "unit", ...more }) {
      return this.run(at, { args: ["check", "--suites", suites], ...more });
    },

    /** A new repository on the service, and what `dejavu` needs to log in to it: GitHub's token, or the repository's own. */
    async login({ own = false, claims } = {}) {
      const repository = service.addRepository();
      return { repository, env: { DEJAVU_URL: url, DEJAVU_TOKEN: own ? service.createToken(repository) : service.issuer.token(repository, { claims }) } };
    },
    /** The same, with a run already saved. */
    async recorded(at, outcomes = {}, more = {}) {
      const { repository, env } = await this.login();
      const id = await this.record(at, repository, outcomes, more);
      return { id, repository, env };
    },
    /** A new repository that knows only the passes of a saved run. */
    async passesOf(run) {
      const { repository, env } = await this.login();
      await service.saveRun(repository, { ...run, id: randomUUID(), completion: "incomplete", results: run.results.filter(({ outcome }) => outcome === "passed") });
      return env;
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
