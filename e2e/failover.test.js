// Another Postgres takes over while the service runs, and for a moment it refuses to write.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { startService } from "./service.js";

const tree = "1".repeat(40);
const lookUp = "/v1/results?" + new URLSearchParams({ tree, suite: "unit", os: "linux", arch: "x64", language: "go@1.27.5" });
const run = (outcome) => JSON.stringify({
  id: randomUUID(), tree, commit: "a".repeat(40), suite: "unit", environment: { os: "linux", arch: "x64", language: "go@1.27.5" },
  rerun: false, completion: "complete", results: [{ name: "TestA", outcome, milliseconds: 1 }],
});

/** Enough calls at once to reach every worker. Returns each different status. */
async function everyWorker(running, repository, token) {
  const calls = Array.from({ length: 10 }, () => [
    running.call("POST", "/v1/runs", { token, body: run("passed") }),
    running.call("GET", lookUp, { token }),
    // This login writes nothing, but a Postgres that can't write may also be behind.
    running.call("GET", lookUp, { token: running.issuer.token(repository) }),
    running.call("GET", "/healthz"),
  ]).flat();
  return [...new Set((await Promise.all(calls)).map(({ status }) => status))].sort();
}

test("connections that stay read-only are given up, and every worker recovers", async () => {
  const running = await startService();
  try {
    const repository = running.addRepository();
    const token = running.createToken(repository);
    assert.deepEqual(await everyWorker(running, repository, token), [200, 201]);
    // Only new sessions are read-only, and they stay so when the setting is gone.
    await running.database.query("alter database postgres set default_transaction_read_only = on");
    await running.database.query("select pg_terminate_backend(pid) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()");
    assert.deepEqual(await everyWorker(running, repository, token), [503]);
    await running.database.query("begin read write; alter database postgres reset default_transaction_read_only; commit");
    assert.deepEqual(await everyWorker(running, repository, token), [200, 201]);
    assert.equal(running.service.exitCode, null);
  } finally {
    await running.stop();
  }
});

test("when a standby takes over, callers get 503 until it can write, and nothing saved is lost", async () => {
  const running = await startService();
  const primary = new URL(running.databaseUrl);
  const folder = join(running.folder, "standby");
  const standby = (...action) => execFileSync(join(running.bin, "pg_ctl"), ["-D", folder, "-w", "-l", `${folder}.log`, ...action], { stdio: "ignore" });
  // The one address the service knows, wherever it leads.
  let port = Number(primary.port);
  const open = new Set();
  const address = createServer((socket) => {
    const postgres = connect(port, "127.0.0.1");
    for (const [from, to] of [[socket, postgres], [postgres, socket]]) {
      open.add(from);
      from.on("error", () => {}).on("close", () => { open.delete(from); to.destroy(); }).pipe(to);
    }
  }).listen(0, "127.0.0.1");
  await once(address, "listening");
  const standbyPort = createServer().listen(0, "127.0.0.1");
  await once(standbyPort, "listening");
  const takeOverPort = standbyPort.address().port;
  standbyPort.close();
  let standbyRuns = false, primaryRuns = true;
  try {
    running.service.removeAllListeners("exit");
    running.service.kill();
    await once(running.service, "exit");
    // Only for the service: this process waits for the operator's commands, so it can't pass their data on.
    const direct = running.env.DEJAVU_DATABASE_URL;
    running.env.DEJAVU_DATABASE_URL = direct.replace(`:${port}/`, `:${address.address().port}/`);
    const started = running.startProgram(["dejavu service on", "GitHub's keys are read"]);
    running.env.DEJAVU_DATABASE_URL = direct;
    await started;

    const repository = running.addRepository();
    const token = running.createToken(repository);
    execFileSync(join(running.bin, "pg_basebackup"), ["-R", "-c", "fast", "-D", folder, "-d", running.databaseUrl]);
    standby("-o", `-p ${takeOverPort} -k ${running.folder} -c listen_addresses=127.0.0.1`, "start");
    standbyRuns = true;
    assert.deepEqual(await everyWorker(running, repository, token), [200, 201]);
    assert.equal((await running.call("POST", "/v1/runs", { token, body: run("failed") })).status, 201);
    const caughtUp = async () => (await running.database.query("select replay_lsn >= pg_current_wal_lsn() as yes from pg_stat_replication")).rows[0]?.yes;
    while (!(await caughtUp())) await new Promise((resolve) => setTimeout(resolve, 20));

    port = takeOverPort;
    running.stopPostgres();
    primaryRuns = false;
    for (let i = 0; i < 2; i++) assert.deepEqual(await everyWorker(running, repository, token), [503]);
    standby("promote");
    assert.deepEqual(await everyWorker(running, repository, token), [200, 201]);
    const { body } = await running.call("GET", lookUp, { token });
    assert.equal(body.results[0].outcome, "failed", "the failure saved before still stands");
  } finally {
    for (const socket of open) socket.destroy();
    address.close();
    if (standbyRuns) standby("-m", "immediate", "stop");
    if (!primaryRuns) running.startPostgres();
    await running.stop();
  }
});
