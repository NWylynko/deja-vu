import { test } from "node:test";
import { playwrightCases, tooOldPlaywrightCases } from "./playwright-cases.js";

const cases = [
  ...playwrightCases("Playwright 1.65", "playwright-1.65/node_modules"),
  // It loads our reporter, which has to see that it is too old.
  ...tooOldPlaywrightCases("Playwright 1.64", "playwright-1.64/node_modules", /doesn't know Playwright 1\.64\.1/),
  // It has no `--add-reporter`, so it stops before anything runs.
  ...tooOldPlaywrightCases("Playwright 1.62", "playwright-1.62/node_modules", /Playwright's report has no end/),
];
for (const [name, body] of cases) test(name, body);
