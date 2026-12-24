// The suite `service-image`: builds the service's image from this commit and plays the contract's cases
// against it. `npm run test-image` runs it through the released `dejavu`.
//
// `dejavu` records its exit status as one result, unless that is 126 or more. So whatever goes wrong before
// the tests start says nothing about the code, and ends with 126. A workspace's Docker is on another
// machine, for example, and can't reach the tests' Postgres.
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

process.chdir(import.meta.dirname);

// Not called DEJAVU_*, because `dejavu` keeps those from the tests.
const network = process.env.SERVICE_IMAGE_NETWORK || "host";

function cannotTest(why) {
  console.error(`service-image: ${why}. The image wasn't tested, and nothing is recorded.`);
  process.exit(126);
}

function make(what, program, ...args) {
  const { status } = spawnSync(program, args, { stdio: "inherit" });
  if (status !== 0) cannotTest(`${what} failed`);
}

make("making the packages and the build", "./prepare");

const folder = mkdtempSync(join(tmpdir(), "dejavu-image-"));
process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
make("building the image", "docker", "build", "--file", "../service/Dockerfile", "--iidfile", join(folder, "id"), "../build");
const image = readFileSync(join(folder, "id"), "utf8").trim();
if (!/^sha256:[0-9a-f]{64}$/.test(image)) cannotTest("Docker didn't say which image it built");

const word = randomUUID();
const server = createServer((_, response) => response.end(word)).listen(0, "127.0.0.1");
await once(server, "listening");
const address = `http://127.0.0.1:${server.address().port}`;
const heard = await promisify(execFile)(
  "docker", ["run", "--rm", "--network", network, "--entrypoint", "curl", image, "--silent", "--max-time", "10", address],
  { timeout: 60_000 },
).then(({ stdout }) => stdout, (error) => String(error.stderr ?? error));
server.close();
if (heard !== word) cannotTest(`the image can't reach this machine through the network \`${network}\` (${heard.trim() || "no answer"})`);

const { status } = spawnSync("node", ["--test", "--test-timeout=90000", "contract.test.js"], {
  stdio: "inherit",
  env: { ...process.env, DEJAVU_SERVICE_IMAGE: image, DEJAVU_SERVICE_NETWORK: network },
});
console.error("A trial: this failure is on purpose, to show that a red run publishes nothing.");
process.exit(status || 1);
