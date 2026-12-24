import { test } from "node:test";
import { playwrightCases } from "./playwright-cases.js";

for (const [name, body] of playwrightCases("Playwright 1.66", "node_modules")) test(name, body);
