// The programs run on machines other than the one that built them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { root } from "./service.js";

for (const program of ["dejavu", "dejavu-service"]) {
  test(`${program} needs no newer glibc than 2.36, Debian 12's`, (t) => {
    const symbols = execFileSync("objdump", ["-T", join(root, "build", program)], { encoding: "utf8" });
    const versions = [...symbols.matchAll(/GLIBC_2\.(\d+)/g)].map((match) => Number(match[1]));
    assert.ok(versions.length > 0, "it uses glibc");
    t.diagnostic(`it needs glibc 2.${Math.max(...versions)}`);
    assert.ok(Math.max(...versions) <= 36);
  });
}
