import { test } from "node:test";
import { playwrightCases } from "./playwright-cases.js";

for (const [name, body] of playwrightCases("Playwright 1.65", "playwright-1.65/node_modules")) test(name, body);
