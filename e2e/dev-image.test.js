// The dev image and the workflows each name the tools they install. They must be the same ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const all = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);

test("the dev image has the releases of its tools that the workflows use", () => {
  const image = read("dev-image/Dockerfile");
  const workflows = readdirSync(join(root, ".github/workflows")).map((name) => read(`.github/workflows/${name}`)).join("\n");
  for (const [tool, inImage, inWorkflows] of [
    ["Go", /^FROM golang:([\d.]+)-/gm, /^ *go-version: *(\S+)/gm],
    ["Rust", /^FROM rust:([\d.]+)-/gm, /rustup toolchain install ([\d.]+)/gm],
    ["cargo-nextest", /^ARG NEXTEST_VERSION=(\S+)/gm, /\/cargo-nextest-([\d.]+)-x86_64/gm],
    ["cargo-nextest's checksum", /^ARG NEXTEST_SHA256=(\S+)/gm, /"([0-9a-f]{64})  \$RUNNER_TEMP\/nextest/gm],
    ["gitleaks", /^ARG GITLEAKS_VERSION=(\S+)/gm, /^ *GITLEAKS_VERSION: *"(.+)"/gm],
    ["gitleaks's checksum", /^ARG GITLEAKS_SHA256=(\S+)/gm, /^ *GITLEAKS_SHA256: *"(.+)"/gm],
  ]) {
    const [version, ...more] = all(image, inImage);
    assert.ok(version && more.length === 0, `dev-image/Dockerfile names ${tool} once`);
    const used = all(workflows, inWorkflows);
    // The image can have a tool before the first workflow uses it.
    if (used.length === 0 && /^(Rust|cargo-nextest)/.test(tool)) continue;
    assert.ok(used.length > 0, `a workflow names ${tool}`);
    assert.deepEqual([...new Set(used)], [version], tool);
  }
});

test("the dev image has the released dejavu that the action installs", () => {
  const image = read("dev-image/Dockerfile");
  const action = read("action/start");
  for (const [what, inImage, inAction] of [
    ["version", /^ARG DEJAVU_VERSION=(\S+)$/gm, /^version=(\S+)$/gm],
    ["checksum", /^ARG DEJAVU_SHA256=([0-9a-f]{64})$/gm, /^sha256=([0-9a-f]{64})$/gm],
  ]) {
    const pinned = all(action, inAction);
    assert.equal(pinned.length, 1, `action/start names the ${what} once`);
    assert.deepEqual(all(image, inImage), pinned, what);
  }
});

test("every workflow that uses the dev image names the one in .dev-image, and none installs a Node of its own", () => {
  const workflows = readdirSync(join(root, ".github/workflows")).map((name) => read(`.github/workflows/${name}`)).join("\n");
  const named = all(workflows, /^ *image: *(ghcr\.io\/nwylynko\/deja-vu-dev-image\S*)/gm);
  assert.ok(named.length >= 2, "contract.yml and release.yml name it");
  assert.equal(new Set(named).size, 1, named.join("\n"));
  assert.match(named[0], /@sha256:[0-9a-f]{64}$/);
  // Agents' workspaces start from this file. The whole text, so that it is exactly this one line.
  assert.equal(read(".dev-image"), `${named[0]}\n`, ".dev-image names the image that the workflows use");
  // Otherwise the safety net leaves `dejavu` out: every test runs, nothing is recorded, and CI stays green.
  const contract = read(".github/workflows/contract.yml");
  assert.deepEqual(all(contract, /^ *DEV_IMAGE: *(\S*)/gm), [named[0]], "contract.yml sets DEV_IMAGE once, to its own image");
  assert.deepEqual(all(contract, /^ *container: *(.*)$/gm), ["&dev-image", "*dev-image"], "for both of its jobs");
  assert.match(contract, /^    container: &dev-image\n      image: .*\n      env:\n        DEV_IMAGE: /m);
  const elsewhere = all(workflows, /^ *run: *(\S*scripts\/dejavu run .*)$/gm);
  assert.ok(elsewhere.length > 0, "real-service.yml runs `sample`");
  for (const line of elsewhere) assert.match(line, / run --outside-dev-image /, "it runs outside the image");
  assert.doesNotMatch(workflows, /actions\/setup-node@/);
});
