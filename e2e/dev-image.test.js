// The dev image and the workflows each name the tools they install. They must be the same ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const all = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);

test("the dev image has the Go, gitleaks and Postgres releases that the workflows use", () => {
  const image = read("dev-image/Dockerfile");
  const workflows = readdirSync(join(root, ".github/workflows")).map((name) => read(`.github/workflows/${name}`)).join("\n");
  for (const [tool, inImage, inWorkflows] of [
    ["Go", /^FROM golang:([\d.]+)-/gm, /^ *go-version: *(\S+)/gm],
    ["Postgres", /install .*\bpostgresql-(\d+)/gm, /install .*\bpostgresql-(\d+)/gm],
    ["Postgres's programs", /POSTGRES_BIN=\/usr\/lib\/postgresql\/(\d+)/gm, /POSTGRES_BIN=\/usr\/lib\/postgresql\/(\d+)/gm],
    ["gitleaks", /^ARG GITLEAKS_VERSION=(\S+)/gm, /^ *GITLEAKS_VERSION: *"(.+)"/gm],
    ["gitleaks's checksum", /^ARG GITLEAKS_SHA256=(\S+)/gm, /^ *GITLEAKS_SHA256: *"(.+)"/gm],
  ]) {
    const [version, ...more] = all(image, inImage);
    assert.ok(version && more.length === 0, `dev-image/Dockerfile names ${tool} once`);
    const used = all(workflows, inWorkflows);
    assert.ok(used.length > 0, `a workflow names ${tool}`);
    assert.deepEqual([...new Set(used)], [version], tool);
  }
});
