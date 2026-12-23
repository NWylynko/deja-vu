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

export async function startService() {
  const folder = mkdtempSync(join(tmpdir(), "dejavu-e2e-"));
  const bin = process.env.POSTGRES_BIN ?? execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
  const postgresPort = await freePort();
  const password = randomUUID();
  execFileSync("sh", ["-c", `echo "$1" > "$2/pw" && "$3/initdb" -D "$2/data" -U dejavu -A scram-sha-256 --pwfile="$2/pw"`, "sh", password, folder, bin]);
  const postgres = (...action) =>
    execFileSync(join(bin, "pg_ctl"), ["-D", join(folder, "data"), "-w", "-l", join(folder, "log"), ...action], { stdio: "ignore" });
  const startPostgres = () => postgres("-o", `-p ${postgresPort} -k ${folder} -c listen_addresses=127.0.0.1`, "start");
  const stopPostgres = () => postgres("-m", "immediate", "stop");
  startPostgres();
  const databaseUrl = `postgres://dejavu:${password}@127.0.0.1:${postgresPort}/postgres`;
  const database = new pg.Pool({ connectionString: databaseUrl });
  database.on("error", () => {}); // A test stops Postgres on purpose.
  await database.query(readFileSync(join(root, "service/schema.sql"), "utf8"));

  const issuer = await startIssuer();
  const port = await freePort();
  const log = [];
  const service = spawn(join(root, "build/dejavu-service"), {
    env: { PATH: process.env.PATH, DEJAVU_DATABASE_URL: `${databaseUrl}?sslmode=disable`, DEJAVU_PORT: String(port), DEJAVU_GITHUB_ISSUER: issuer.url },
    stdio: ["ignore", "inherit", "pipe"],
  });
  await new Promise((resolve, reject) => {
    service.stderr.on("data", (text) => {
      log.push(String(text));
      if (log.join("").includes("dejavu service on")) resolve();
    });
    service.once("exit", (code) => reject(new Error(`the service stopped with ${code}: ${log.join("")}`)));
  });

  return {
    url: `http://127.0.0.1:${port}`, service, issuer, database, log, startPostgres, stopPostgres,

    async addRepository(name = "example/shop") {
      const repository = { githubId: randomInt(1, 2 ** 47), name };
      const added = await database.query("insert into repositories (github_id, name) values ($1, $2) returning id", [repository.githubId, name]);
      return { ...repository, id: added.rows[0].id };
    },

    /** Saves a run like `POST /v1/runs` will. `run` is that call's body. */
    async saveRun(repository, run) {
      const client = await database.connect();
      try {
        await client.query("begin");
        const { os, arch, language } = run.environment;
        const saved = await client.query(
          `insert into runs (repository_id, run_id, tree, commit, branch, suite, os, arch, language, rerun, completion, recorded_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, date_trunc('milliseconds', clock_timestamp())) returning id, recorded_at`,
          [repository.id, run.id, run.tree, run.commit, run.branch, run.suite, os, arch, language, run.rerun, run.completion],
        );
        for (const { name, title, outcome, milliseconds } of run.results) {
          const known = await client.query(
            `insert into tests (repository_id, suite, name) values ($1, $2, $3)
             on conflict (repository_id, suite, name) do update set name = excluded.name returning id`,
            [repository.id, run.suite, name],
          );
          await client.query("insert into results values ($1, $2, $3, $4, $5)", [saved.rows[0].id, known.rows[0].id, outcome, title, milliseconds]);
        }
        await client.query("commit");
        return { id: run.id, recordedAt: saved.rows[0].recorded_at.toISOString() };
      } finally {
        client.release();
      }
    },

    async stop() {
      service.removeAllListeners("exit");
      service.kill();
      issuer.stop();
      await database.end();
      stopPostgres();
      rmSync(folder, { recursive: true });
    },
  };
}
