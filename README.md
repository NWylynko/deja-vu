# deja-vu
Remembers which tests already passed on a commit, so CI doesn't run them twice

## Before you use it: make your environments match

Déjà vu works well only when tests run in the same environment everywhere: the one you develop in and the one CI tests in should match one to one. The best way is to set both up by the same means, for example with one Docker image, pinned by digest, that developers, coding agents and CI all use.

Déjà vu compares the code, the operating system (Linux, macOS or Windows), the processor type and the language version. It doesn't compare the image, the distribution or other installed tools. If those differ, a test that passed in one place is skipped in the other, although it might have failed there. And a test that fails in only one place stops the other too.

## Running the service

The image is `ghcr.io/nwylynko/deja-vu-service`. It serves plain HTTP on port 8080, so put a proxy with HTTPS in front of it. It makes its own tables in an empty Postgres database.

| Setting | |
| --- | --- |
| `DEJAVU_DATABASE_URL` | Secret. `postgres://USER:PASSWORD@HOST:5432/DATABASE?sslmode=disable`. Keep this connection on a private network. |
| `DEJAVU_CLIENT_ADDRESS_HEADER` | The header in which the proxy puts the caller's address. The proxy must replace whatever the caller sent. |
| `DEJAVU_PORT` | 8080 in the image. |
| `DEJAVU_LISTEN_ADDRESS` | `0.0.0.0` in the image, otherwise `127.0.0.1`. |

Restart it whenever it stops. Run only one copy.

Its own program also manages the repositories and their tokens, in the same container:

```sh
dejavu-service add-repository 123456 example/shop   # the repository's ID on GitHub, and its name
dejavu-service create-token 123456                  # prints the token, once
dejavu-service list-tokens
dejavu-service revoke-token 1                       # the first column of list-tokens
```

`dejavu-service help` lists the rest.
