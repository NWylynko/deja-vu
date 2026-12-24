// TRIAL, never to be merged: a failure that isn't the code's fault, on the first attempt only.
import { test } from "node:test";
test("trial: fails on the first attempt", () => {
  if (process.env.GITHUB_HEAD_REF === "agent/deja-12-trial" && process.env.GITHUB_RUN_ATTEMPT === "1") throw new Error("not the code's fault");
});
