// Starts a throwaway Postgres and the service.
import { execFileSync, spawn } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { startIssuer } from "./issuer.js";

export const root = new URL("..", import.meta.url).pathname;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

const CLIENT_ADDRESS_HEADER = "X-Test-Client-Address";

export async function startService({ issuer: issuerOptions, settings: moreSettings = {} } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "dejavu-e2e-"));
  const bin = process.env.POSTGRES_BIN ?? execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
  const postgresPort = await freePort();
  const password = randomUUID();
  // Nothing here has to survive a power cut, and waiting for the disk took seconds in every test file.
  execFileSync("sh", ["-c", `echo "$1" > "$2/pw" && "$3/initdb" --no-sync -D "$2/data" -U dejavu -A scram-sha-256 --pwfile="$2/pw"`, "sh", password, folder, bin]);
  const postgres = (...action) =>
    execFileSync(join(bin, "pg_ctl"), ["-D", join(folder, "data"), "-w", "-l", join(folder, "log"), ...action], { stdio: "ignore" });
  const startPostgres = () => postgres("-o", `-p ${postgresPort} -k ${folder} -c listen_addresses=127.0.0.1`, "start");
  const stopPostgres = () => postgres("-m", "immediate", "stop");
  startPostgres();
  const databaseUrl = `postgres://dejavu:${password}@127.0.0.1:${postgresPort}/postgres`;
  const database = new pg.Pool({ connectionString: databaseUrl });
  database.on("error", () => {}); // Some tests stop Postgres on purpose.

  const issuer = await startIssuer(issuerOptions);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const log = [];
  const program = join(root, "build/dejavu-service");
  const env = {
    PATH: process.env.PATH, DEJAVU_DATABASE_URL: `${databaseUrl}?sslmode=disable`, DEJAVU_PORT: String(port),
    DEJAVU_GITHUB_ISSUER: issuer.url, DEJAVU_CLIENT_ADDRESS_HEADER: CLIENT_ADDRESS_HEADER, ...moreSettings,
  };

  // With DEJAVU_SERVICE_IMAGE, that image runs the service instead. Everything else stays the same.
  // It has to share the tests' network: the machine's, unless the tests run in a container themselves.
  const image = process.env.DEJAVU_SERVICE_IMAGE;
  const settings = Object.keys(env).filter((name) => name.startsWith("DEJAVU_"));
  const [command, commandArguments] = image
    ? ["docker", ["run", "--rm", "--network", process.env.DEJAVU_SERVICE_NETWORK ?? "host", ...settings.flatMap((name) => ["--env", name]), image]]
    : [program, []];

  /** Starts the program, and waits until its log has every text in `until`. */
  async function startProgram(until) {
    const service = spawn(command, commandArguments, { env: image ? { ...process.env, ...env } : env, stdio: ["ignore", "inherit", "pipe"] });
    running.service = service;
    const from = log.length;
    await new Promise((resolve, reject) => {
      service.stderr.on("data", (text) => {
        log.push(String(text));
        if (until.every((line) => log.slice(from).join("").includes(line))) resolve();
      });
      service.once("exit", (code, signal) => reject(new Error(`the service stopped with ${code ?? signal}: ${log.join("")}`)));
    });
  }

  const running = {
    url, issuer, database, log, folder, bin, password, databaseUrl, startPostgres, stopPostgres, startProgram, program, env,

    /**
     * Freezes every Postgres process, and returns what wakes them again. The main one is frozen first and
     * woken last: only it starts others and clears away those that end, so none can be missing in between.
     */
    freezePostgres() {
      const main = Number(readFileSync(join(folder, "data/postmaster.pid"), "utf8").split("\n")[0]);
      process.kill(main, "SIGSTOP");
      while (!/\) T /.test(readFileSync(`/proc/${main}/stat`, "utf8"))); // The signal takes a moment to arrive.
      const others = readFileSync(`/proc/${main}/task/${main}/children`, "utf8").trim().split(" ").map(Number);
      for (const pid of others) process.kill(pid, "SIGSTOP");
      return () => { for (const pid of [...others, main]) process.kill(pid, "SIGCONT"); };
    },

    /** Runs one of the program's own commands, as its operator does. */
    operate: (...args) => execFileSync(program, args, { env, encoding: "utf8" }).trim(),

    addRepository(name = "example/shop") {
      const githubId = randomInt(1, 2 ** 47);
      running.operate("add-repository", String(githubId), name);
      return { githubId, name };
    },
    createToken: (repository) => running.operate("create-token", String(repository.githubId)).match(/dejavu_[0-9a-f]+/)[0],

    /** Each caller without an `address` gets a new one, so that failed logins don't add up between tests. */
    async call(method, path, { token, body, address = randomUUID(), headers = {} } = {}) {
      const response = await fetch(url + path, {
        method, body,
        headers: {
          [CLIENT_ADDRESS_HEADER]: address,
          ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers,
        },
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, body: text && JSON.parse(text) };
    },

    /** `run` is the body of `POST /v1/runs`. The login is that of a pull request from its branch. */
    async saveRun(repository, run) {
      const { status, body } = await running.call("POST", "/v1/runs", { token: issuer.token(repository, { claims: { head_ref: run.branch } }), body: JSON.stringify(run) });
      if (status !== 201) throw new Error(`saving a run got ${status}: ${JSON.stringify(body)}`);
      return body;
    },

    /** Waits until the log has this whole line. It can arrive just after the answer to its request. */
    async waitForLogLine(line) {
      const signal = AbortSignal.timeout(10_000);
      while (!log.join("").split("\n").slice(0, -1).includes(line)) {
        await once(running.service.stderr, "data", { signal }).catch(() => { throw new Error(`"${line}" isn't in the log: ${log.join("")}`); });
      }
    },

    async stop() {
      running.service.removeAllListeners("exit");
      running.service.kill();
      issuer.stop();
      await database.end();
      stopPostgres();
      rmSync(folder, { recursive: true });
    },
  };
  await startProgram(["dejavu service on", ...(issuerOptions?.hangs ? [] : ["GitHub's keys are read"])]);
  return running;
}
