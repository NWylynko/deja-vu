# AGENTS.md

Keep this file up to date.

Déjà vu remembers which tests passed or failed on which code, so CI doesn't run them again. It is a small HTTP service on Postgres and a command, `dejavu`, both written in Blood, an early pre-alpha language. The service is complete, and the command knows `go test`, `node --test`, `vitest run` (Vitest 4 and 5), `playwright test` (1.65 and newer), Rust through cargo-nextest, and whole commands. When in doubt, a test runs: never count a doubtful result as a pass.

**Everything here is public:** files, commits, branches, pull requests, comments and CI logs. Never include secrets, private keys, addresses inside a private network, or anything about private projects. Use made-up names such as `example.com/shop` in examples.

## Where things are

- `docs/design.md`: what we are building and why.
- `contract/openapi.yaml`: the HTTP API and its rules. The service and the command must both follow it.
- `contract/cases/`: test cases for any service that claims to follow it. `contract/README.md` explains the format.
- `contract/check.js`: checks the contract and the cases. It is only a check, and says nothing about the language of the service or the command.

- `service/`: the service, its operator's commands and its image. `http_api.blood` holds the calls, and `migrations.blood` the tables: never change a released migration, add one.
- `command/`: the `dejavu` command. `framework.blood` says how a test framework plugs in: one file each, and never a claim that a run was complete, only reasons why it wasn't. `node_reporter.blood`, `vitest_reporter.blood` and `playwright_reporter.blood` hold the JavaScript that Node, Vitest and Playwright load, and `reporter_lines.blood` reads what they write.
- `curl_fetch/`: outgoing HTTPS for both, through the `curl` program.
- `scripts/dejavu`: the safety net each project commits. It doesn't trust the command.
- `action.yml` and `action/`: the GitHub action projects use. `deleted-branch/` is the small one that reports a deleted branch, and `examples/` has a workflow for each.
- `scripts/blood`: installs and runs the pinned Blood release. `scripts/build` builds both programs into `build/`.
- `dev-image/`: the image agents work in, ADM's coding image with every tool the checks need. `smoke-test` runs the checks in it.
- `e2e/`: tests of both programs from outside, in Node. `service.js` starts a real service and Postgres, and `project.js` makes the sample projects. `vitest-4/` and `playwright-1.65/` only install an older version next to the newest; `npm ci` in `e2e/` does them all. `playwright-cases.js` holds the tests that both Playwright versions run.
- `dejavu.json` and `e2e/sample-shop/`: a tiny Go suite, `sample`, that tries the action against the real service.

Change the contract and its cases together, and before the code that relies on them.

## Checks

The dev image has everything these need, Blood and its packages included. In a workspace on it, skip `scripts/blood pkg fetch` and the installing below.

With Node 24:

```sh
cd contract && npm ci && npm run check
```

The service and the command, on Linux x64:

```sh
scripts/blood pkg fetch      # once: Blood and its packages, as pinned
scripts/blood check          # types and ownership, in seconds
scripts/build                # both programs, about two minutes the first time
cd e2e && npm ci && npm test # about five minutes
```

- **They need** Clang 16 or newer, OpenSSL's headers (`libssl-dev`), curl, Go 1.27, Rust with cargo-nextest (CI pins both), Chromium at `/usr/bin/chromium`, and Postgres's own programs. The tests start their own Postgres and make their own keys.
- **On Debian 12:** `apt install chromium clang-16 libssl-dev postgresql`, then set `BLOOD_CC=clang-16`. Set `POSTGRES_BIN` if `pg_config --bindir` doesn't lead to `initdb`.
- **CI uses Postgres 18,** as production does. Outside the dev image, run `/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh`, install `postgresql-18`, and set `POSTGRES_BIN=/usr/lib/postgresql/18/bin`.
- **Playwright's tests use that Chromium,** and never download a browser. It is an older version than Playwright expects, so after an update of either, check that they still work together.
- The tests play all of the contract's cases. For quick tries, `scripts/blood build dejavu_service.main --dev -o build/dejavu-service` takes seconds. Test the normal build before you push.
- With `DEJAVU_SERVICE_IMAGE` set to an image, `node --test contract.test.js` plays them against that image. Docker has to run on the same machine. If the tests are in a container themselves, set `DEJAVU_SERVICE_NETWORK=container:ID` to theirs.

### The dev image

Agents and `service-and-command` use the same image, so a commit passes or fails the same way for both. To try a change to it, commit it, then:

```sh
docker build -f dev-image/Dockerfile -t dejavu-dev-image .
dev-image/smoke-test dejavu-dev-image # about seven minutes
```

`dev-image.yml` does the same on a pull request that changes what goes into the image, and publishes nothing. After the merge it publishes the image that passed as `ghcr.io/nwylynko/deja-vu-dev-image`, tagged `latest` and `sha-<commit>`. The image is public: never build it with a secret. Some of its tools are also named in the workflows, and a test in `e2e/` fails if the versions differ.

- **Rebuild the image on every `adm update`,** because workspaces on it otherwise get the old agent runtime and Claude Code. That is one line in `dev-image/Dockerfile`: the tag and digest of `adm-code` for the release the cluster now runs. The maintainer starts it when the cluster moves.
- **CI uses the published image, by digest,** also on a pull request that changes the image. So a check that needs a new tool takes two pull requests: first the image, then, once `main` has published it, the new digest together with the check. Don't install the tool in `service-and-command` instead.
- **Whoever changes the image updates the digest,** in a small pull request after `main` has published it. The `publish-dev-image` job prints the tag and digest for `contract.yml`.
- **Nothing rebuilds the image for security updates by itself.** They come in only when it is rebuilt for another reason, usually the next ADM release.

### Releases and pull requests

To release the command, change `VERSION` in `command/main.blood`, merge, and push the tag `v` plus that version on `main`. Only the maintainer does this. `release.yml` tests it, and publishes `dejavu-linux-x64` and `SHA256SUMS`. Projects get it once `action/start` names the new version and its checksum, in a pull request of its own. That pull request also changes the version that `.github/workflows/action.yml` expects, so it needs the `workflows-reviewed` label.

Six checks run on every pull request. Don't rename their jobs, because `main` can require them by name.

- **`contract`:** the command above.
- **`service-and-command`:** in the dev image, builds both programs, runs their tests, and tries the service's image.
- **`action`:** runs the action and the released command on GitHub, with its real login, against the published service image. Skipped for forks, which get no login.
- **`action-without-login`:** what a fork gets.
- **`gitleaks`:** looks for secrets in the full history. If it finds a real one, tell the maintainer, who replaces it; deleting it in a later commit doesn't help. Never repeat the value anywhere.
- **`workflows-reviewed`:** fails when a pull request changes `.github/workflows/` without the `workflows-reviewed` label. The maintainer reads the change and adds the label, which starts the check again. Agents never label their own pull request. The label stays after later pushes, so remove it if the workflows change again.

Two workflows use the real service, https://dejavu.wylynko.dev, through the action as another project would. **Never make them required,** and never let one of the six checks depend on that service.

- **`real-service.yml`** runs the suite `sample`: the job `sample` with the real service, and `sample-without-answer` with an address where nothing answers. It pins the action by commit, so a change to the action reaches it only when someone updates that commit.
- **`deleted-branches.yml`** reports deleted branches. GitHub runs it from `main` only.

## Writing Blood

Read the pinned release's guide first: `scripts/blood guide`, and `share/skill/` in the folder it is installed in (`/opt/deja-vu/blood-0.0.20` in the dev image, otherwise `~/.local/share/deja-vu/blood-0.0.20`).

- **Never use Blood's own cryptography or TLS** to decide whether something is genuine. Signatures go to OpenSSL and HTTPS to curl. The one exception is Postgres's password login, in Blood's `pg` package, so keep that connection on a private network.
- **Don't read a value in one argument and change it in another,** as in `f(p, g(mut p))`. Blood accepts it, and `f` can see the changed `p`. Use a `let` first.
- **Don't name a file `*_test.blood`.** `check` accepts it, but the build leaves it out.
- **"unsupported effects"** on an OpenSSL handle means its field isn't `priv`.
- **Refuse half a surrogate pair in JSON yourself,** such as `\ud83d` alone. `as_str` turns it into another character, and `as_str_raw` accepts it, whatever its documentation says.
- **Set time limits on Postgres yourself.** The `pg` package limits only connecting. `service/database.blood` does it.
- `std.url.push_query` doesn't write the `?` or `&`.
- Never build from a `.blood/` folder that came from elsewhere. Git ignores ours.
- To move to another Blood release, change its version and checksum in `scripts/blood`, run `scripts/blood pkg update`, and read its `UPGRADE.md`. Nothing upgrades by itself.

## CI rules

Anyone can open a pull request, so treat each one as untrusted.

- Pin every action to a full commit SHA, with its version in a comment.
- Give workflows `contents: read` and nothing more unless a job needs it. Only `action` has `id-token: write`. Check out with `persist-credentials: false`.
- `service-image` publishes the service's image, only from `main` and only after the tests. It puts the tested program in the image instead of building it again.
- Never use `pull_request_target`, and never give a pull request job a secret.

Work on a branch and open a pull request. `main` is protected.
