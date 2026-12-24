import { test } from "node:test";
import { vitestCases } from "./vitest-cases.js";

for (const [name, body] of vitestCases("Vitest 4", "vitest-4/node_modules")) test(name, body);
