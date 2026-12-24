import { test } from "node:test";
import { vitestCases } from "./vitest-cases.js";

for (const [name, body] of vitestCases("Vitest 5", "node_modules")) test(name, body);
