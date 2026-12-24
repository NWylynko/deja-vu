// Stands in for GitHub: it makes its own keys, publishes them and signs tokens. See contract/README.md.
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

const AUDIENCE = "https://dejavu.wylynko.dev";
const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

/** `publishes` can be changed while it runs: the ID of the key it publishes, or none, which makes it fail.
 * With `hangs`, it accepts requests but answers none until `answer()` is called. */
export async function startIssuer({ hangs = false } = {}) {
  const published = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const unpublished = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "test-key-1";
  const issuer = { publishes: kid };
  let answer;
  const mayAnswer = hangs ? new Promise((resolve) => { answer = resolve; }) : undefined;
  const server = createServer(async (request, response) => {
    await mayAnswer;
    if (!issuer.publishes) return response.writeHead(500).end();
    const documents = {
      "/.well-known/openid-configuration": { issuer: url, jwks_uri: `${url}/jwks` },
      "/jwks": { keys: [{ ...published.publicKey.export({ format: "jwk" }), kid: issuer.publishes, use: "sig", alg: "RS256" }] },
    };
    response.end(JSON.stringify(documents[request.url]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;

  /** `login` is the `github` part of a login in contract/logins.json. */
  function token(repository, { validIn = 0, expiresIn = 300, claims = {}, signature = "published-key", header = {} } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const alg = { none: "none", "public-key-as-secret": "HS256" }[signature] ?? "RS256";
    const payload = {
      iss: url, aud: AUDIENCE, iat: now + validIn, nbf: now + validIn, exp: now + expiresIn,
      repository_id: String(repository.githubId), repository: repository.name, event_name: "pull_request",
      ref: "refs/pull/1/merge", head_ref: "agent/cart", ...claims,
    };
    // In logins.json, `null` leaves a claim out.
    for (const [name, value] of Object.entries(payload)) if (value === null) delete payload[name];
    const signed = `${encode({ alg, kid, typ: "JWT", ...header })}.${encode(payload)}`;
    const signatures = {
      none: () => Buffer.alloc(0),
      "public-key-as-secret": () =>
        createHmac("sha256", published.publicKey.export({ format: "pem", type: "spki" })).update(signed).digest(),
      "published-key": () => sign("sha256", Buffer.from(signed), published.privateKey),
      "unpublished-key": () => sign("sha256", Buffer.from(signed), unpublished.privateKey),
    };
    return `${signed}.${signatures[signature]().toString("base64url")}`;
  }
  return Object.assign(issuer, { url, token, answer, stop: () => { server.close(); server.closeAllConnections(); } });
}
