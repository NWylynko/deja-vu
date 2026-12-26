# The API contract

- `openapi.yaml` defines the HTTP API. Its rules are at the top, each with an ID.
- `cases/*.json` are the test cases. Each names the rules it covers.
- `logins.json` defines the logins the cases use.
- `check.js` checks that the files above are valid and agree. It never contacts a service.

```sh
cd contract
npm run check   # installs its packages first
```

To add a rule, add it to `x-service-rules` with at least one case. If no request can show it, add it to `x-other-rules` and say why.

## Playing the cases against a service

A runner plays each case's steps in order and compares every answer. It can be written in any language.

### Before a case

Give the service two repositories it hasn't seen, A and B. Each needs a new random GitHub ID on the service's list, and a repository token. Make one more token for A and revoke it. None of this goes over HTTP, so each service offers its own way. New repositories keep cases apart, so the database needn't be emptied.

Play `login-limit.json` last. It uses up the failed logins allowed for the runner's address, so wait 60 seconds or restart the service before playing anything again.

### Logins

A step's `login` is a name in `logins.json`, sent as `Authorization: Bearer <token>`. Without `login`, send no such header.

- **`repositoryToken`:** the token of repository `A` or `B`, or the revoked one if `revoked` is true. For `null`, make up a random one in the right format.
- **`overviewToken`:** the token of the service's overview, for `true`. Start the service with a random one in its settings. For `null`, make up another.
- **`github`:** a token the runner signs itself, as described next.

GitHub's private keys aren't ours, and no key may be committed, so **the runner is its own issuer:**

1. Make two RSA keys when the run starts, and keep them in memory.
2. Serve two JSON documents over HTTP on a local port. `/.well-known/openid-configuration` holds `issuer` and `jwks_uri`, and `jwks_uri` leads to the first public key as a JWKS, with a `kid`.
3. Start the service with that address as its OIDC issuer, instead of GitHub's. A service must allow this as a start-up setting. The audience stays `https://dejavu.wylynko.dev`.

Sign with RS256 and the first key, and put its `kid` in the header. The claims are:

| Claim | Value |
| --- | --- |
| `iss` | The runner's issuer address |
| `aud` | `https://dejavu.wylynko.dev` |
| `iat`, `nbf` | Now, or `validIn` seconds from now |
| `exp` | 300 seconds from now, or `expiresIn` seconds (negative means in the past) |
| `repository_id` | Repository A's GitHub ID, as a string |
| `repository` | Repository A's name |
| `event_name` | `pull_request` |
| `ref` | `refs/pull/1/merge` |
| `head_ref` | `agent/cart` |

`claims` replaces any of these, and `null` leaves one out. `signature: unpublished-key` signs with the second key under the first one's `kid`. `signature: none` sets `alg` to `none` and leaves the signature empty. `signature: public-key-as-secret` sets `alg` to `HS256` and keeps the first key's `kid`; the secret is the first public key as PEM text (SPKI), with its final newline.

### Requests

- **`path`** is already percent-encoded. Send it as it is.
- **`query`** still needs percent-encoding.
- **`body`** is sent as JSON, with `Content-Type: application/json`. `rawBody` is sent exactly as written, with the same type.
- **`padBodyTo`:** add spaces after the JSON until the body has this many bytes.
- **`repeat`:** send the request this many times, and compare every answer.
- **`atOnce`:** send all these requests without waiting for an answer, then compare each one.
- **`schemaAllows`** is only for `check.js`: the request breaks a rule that OpenAPI can't express.

### Answers

- **`status`** must match. If it is a list, any of them will do.
- **`headers`** must match. Header names ignore case. Every answer has `Cache-Control: no-store`, but only the cases for `never-cached` list it.
- **`body`:** every field in the case must match. Ignore fields the case doesn't have, because the service may add some.
- **Lists** must have the same length and the same items, in any order.
- **`partial`:** the answer covers all repositories, also those of other cases, so its lists may have more items than the case.
- **`"{{*}}"`** matches any string that isn't empty.
- **`"{{name}}"`** also matches any such string the first time in a case. After that, it must be the same string.
