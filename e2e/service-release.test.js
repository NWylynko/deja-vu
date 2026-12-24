// When the service may be released. .github/workflows/service-release.yml asks scripts/may-release twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

test("may-release: only a commit that is newer than the one in `latest`", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "dejavu-release-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: folder, encoding: "utf8" }).trim();
  const commit = (message) => { git("commit", "-q", "--allow-empty", "-m", message); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  const [first, second, third] = ["first", "second", "third"].map(commit);
  git("checkout", "-q", "-b", "other", first);
  const other = commit("other");

  writeFileSync(join(folder, "skopeo"), `#!/bin/sh\n[ -n "$RELEASED" ] || exit 1\necho "$RELEASED"\n`, { mode: 0o755 });
  const ask = (released, candidate) => {
    const { status, stdout } = spawnSync(join(root, "scripts/may-release"), [candidate], { cwd: folder, encoding: "utf8", env: { ...process.env, PATH: `${folder}:${process.env.PATH}`, RELEASED: released } });
    return [status, stdout];
  };
  assert.deepEqual(ask(second, third), [0, "yes\n"]);
  assert.deepEqual(ask(first, third), [0, "yes\n"], "several merges at once");
  assert.deepEqual(ask(second, second), [0, "no\n"], "nothing changed");
  assert.deepEqual(ask(third, second), [0, "no\n"], "`latest` never moves back");
  assert.deepEqual(ask(other, third), [0, "no\n"], "`latest` holds something that main doesn't");
  for (const unusable of ["", "<no value>", "0".repeat(40)]) {
    const [status, answer] = ask(unusable, third);
    assert.notEqual(status, 0, `\`latest\` says "${unusable}"`);
    assert.equal(answer, "");
  }
});

test("only a release, after its tests, publishes the service's image", () => {
  const folder = join(root, ".github/workflows");
  const publishing = readdirSync(folder).filter((name) => {
    const workflow = readFileSync(join(folder, name), "utf8");
    return workflow.includes("packages: write") && workflow.includes("deja-vu-service");
  });
  assert.deepEqual(publishing, ["service-release.yml"]);
  const workflow = readFileSync(join(folder, "service-release.yml"), "utf8");
  const jobs = Object.fromEntries(workflow.split(/^  (?=[\w-]+:$)/m).map((part) => [part.split(":")[0], part]));
  assert.match(jobs.publish, /^    needs: test\n    if: github\.ref == 'refs\/heads\/main'$/m);
  for (const [name, job] of Object.entries(jobs)) assert.equal(job.includes("packages: write"), name === "publish", name);
  const order = [/^ *- run: npm test$/m, /uses: actions\/upload-artifact@/, /npm run test-image$/m].map((step) => jobs.test.search(step));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], "the published program is the one `npm test` tested, not the next build");
  assert.doesNotMatch(workflow, /uses: NWylynko\/deja-vu@|id-token/, "every test runs");
});
