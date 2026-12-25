// Rules about time, each with its own service, side by side. Two of them only wait, for a minute. Node goes by the
// names of the files, and this one comes early, so that others run next to it instead of after it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { startService } from "./service.js";

const lookUp = "/v1/results?" + new URLSearchParams({ tree: "1".repeat(40), suite: "unit", os: "linux", arch: "x64", language: "go@1.27.5" });

suite("waiting", { concurrency: true }, () => {
  test("a blocked address is let in again after 60 seconds, however often it tries, and others never notice", async () => {
    const running = await startService();
    try {
      const token = running.createToken(running.addRepository());
      const address = randomUUID();
      const as = async (address, token) => (await running.call("GET", lookUp, { token, address })).status;
      const started = Date.now();
      for (let i = 0; i < 100; i++) assert.equal(await as(address, "dejavu_wrong"), 401);
      assert.equal(await as(address, token), 429);
      const oversized = await running.call("POST", "/v1/runs", { token, address, body: " ".repeat(5_300_000) });
      assert.equal(oversized.status, 429);
      let status;
      while ((status = await as(address, token)) === 429) {
        assert.equal(await as(randomUUID(), token), 200);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(status, 200);
      const waited = Date.now() - started;
      assert.ok(waited > 59_000 && waited < 66_000, `it took ${waited} ms`);
    } finally {
      await running.stop();
    }
  });

  test("while GitHub's keys are slow to come, everyone else is answered", async () => {
    const running = await startService({ issuer: { hangs: true } });
    try {
      const repository = running.addRepository();
      const token = running.createToken(repository);
      const started = Date.now();
      for (let i = 0; i < 20; i++) {
        assert.equal((await running.call("GET", lookUp, { token: running.issuer.token(repository) })).status, 503);
        assert.equal((await running.call("GET", lookUp, { token })).status, 200);
      }
      assert.ok(Date.now() - started < 3000, `it took ${Date.now() - started} ms`);
      running.issuer.answer();
      while (!running.log.join("").includes("GitHub's keys are read")) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal((await running.call("GET", lookUp, { token: running.issuer.token(repository) })).status, 200);
    } finally {
      await running.stop();
    }
  });

  test("a key that GitHub adds works within a minute of the last reading, and the withdrawn one stops then", async () => {
    const running = await startService();
    try {
      const repository = running.addRepository();
      const logIn = async (kid = "test-key-1") => (await running.call("GET", lookUp, { token: running.issuer.token(repository, { header: { kid } }) })).status;
      assert.equal(await logIn(), 200);
      const started = Date.now();
      running.issuer.publishes = "test-key-2";
      // The keys were read just now, so an unknown ID doesn't make the service ask GitHub again yet.
      assert.deepEqual([await logIn("test-key-2"), await logIn()], [401, 200]);
      while (await logIn("test-key-2") !== 200) await new Promise((resolve) => setTimeout(resolve, 1000));
      const waited = Date.now() - started;
      assert.ok(waited > 55_000 && waited < 66_000, `it took ${waited} ms`);
      assert.equal(await logIn(), 401);
    } finally {
      await running.stop();
    }
  });

  // The service normally reads the keys again after a day. Here it does after a second.
  const settings = { DEJAVU_GITHUB_KEYS_MAX_AGE_SECONDS: "1" };
  const pastMaxAge = () => new Promise((resolve) => setTimeout(resolve, 1100));

  test("a key that GitHub withdraws stops working", async () => {
    const running = await startService({ settings });
    try {
      const repository = running.addRepository();
      const logIn = async () => (await running.call("GET", lookUp, { token: running.issuer.token(repository) })).status;
      assert.equal(await logIn(), 200);
      running.issuer.publishes = "another-key";
      await pastMaxAge();
      assert.equal(await logIn(), 401);
    } finally {
      await running.stop();
    }
  });

  test("while GitHub's keys can't be read again, the old ones work and the log says so", async () => {
    const running = await startService({ settings });
    try {
      const repository = running.addRepository();
      const logIn = async () => (await running.call("GET", lookUp, { token: running.issuer.token(repository) })).status;
      running.issuer.publishes = undefined;
      await pastMaxAge();
      for (let i = 0; i < 10; i++) assert.equal(await logIn(), 200);
      assert.equal(running.log.join("").match(/GitHub's keys can't be read again/g)?.length, 1);
    } finally {
      await running.stop();
    }
  });
});
