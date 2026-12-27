# deja-vu
Remembers which tests already passed on a commit, so CI doesn't run them twice

## Before you use it: make your environments match

Déjà vu works well only when tests run in the same environment everywhere: the one you develop in and the one CI tests in should match one to one. The best way is to set both up by the same means, for example with one Docker image, pinned by digest, that developers, coding agents and CI all use.

Déjà vu compares the code, the operating system (Linux, macOS or Windows), the processor type and the language version. It doesn't compare the image, the distribution or other installed tools. If those differ, a test that passed in one place is skipped in the other, although it might have failed there. And a test that fails in only one place stops the other too.

## Before a push

**Commit, run your usual test command, wait until it has ended, then push that commit.** What passed is recorded, and CI leaves it out. For that, three things have to be in place:

- **`dejavu` 0.5.0 or newer.** Older versions can still record some wrong passes, so don't let every run record with them.
- **A login.** `scripts/dejavu` uses `DEJAVU_TOKEN` if it is set. Otherwise it runs your project's own `scripts/dejavu-token`, an executable that prints the repository's token and nothing else:

  ```sh
  #!/bin/sh
  exec my-secret-store read example-shop/dejavu-token
  ```

  It gets no input and 30 seconds. Whatever it prints is never shown, and only `dejavu` gets the token, not your tests. On GitHub it never runs. Commit how to get the token, never the token itself.
- **A test command that first makes again what Git ignores:** installed packages, builds, generated code. Déjà vu compares only what is committed, so a pass with old packages would count for the new code. Delete them and install from the lockfile (`rm -rf node_modules && npm ci`), and build again, in the same command and before `scripts/dejavu run`. `go test` and `cargo nextest run` need nothing for their own code: `dejavu` makes sure that no old result or program is used.

**If nothing can be recorded, every test still runs,** the exit status is that of your tests, and the last line says why:

```
scripts/dejavu: Nothing was recorded for suite `unit`: there is no DEJAVU_TOKEN, and the project has no scripts/dejavu-token.
```

**A run that must leave nothing out, such as for a release, uses `--no-skip`:** `scripts/dejavu run --suite unit --no-skip -- go test ./...`. Or it starts your test command without `scripts/dejavu`. Never count on a missing token: the token comes by itself, also if `DEJAVU_TOKEN` is empty.

**A recorded failure stops every later run on that code, also in CI.** The log names the test. If the code is to blame, fix it: the new commit runs everything that hasn't passed on it. If it isn't, run the same commit again on purpose, and the new result replaces the old one:

- **In a workspace:** `scripts/dejavu run --suite unit --rerun -- go test ./...`, with your suite and its command, in the suite's folder. Make again what Git ignores first.
- **In CI:** "Re-run jobs".

## In GitHub Actions

You need `dejavu.json` and a copy of `scripts/dejavu` in your repository, and your repository on the service's list. Then copy two workflows from `examples/`, and replace `FULL_COMMIT_SHA` with a full commit of this repository:

- **`tests.yml`** asks Déjà vu before it installs anything. If a test already failed on this code, the job fails at once. If everything has passed, it skips the rest. Otherwise it runs your test command, which leaves out what has passed.
- **`deleted-branches.yml`** reports deleted branches, also those GitHub deletes after a merge, so that their results are removed a day later. The service accepts that only from a workflow that runs on `delete`.

**A notice on each job** says how many tests were left out and how many ran, or why nothing was recorded. It never fails the job.

**The action** installs the `dejavu` release it pins by version and checksum, for the steps after it. `suites` says which suites to ask about. Its output `answer` is `passed`, `run` or `failed`. **Skip a step only with `if: steps.dejavu.outputs.answer != 'passed'`**, so that anything unexpected runs the tests.

- **It never holds up a pull request by itself.** If the download, the checksum, the login or the service fails, it says so and every test runs. It fails only for a recorded failure, and "Re-run jobs" runs that test again.
- **A test that never finished isn't recorded:** it was killed, crashed, ran out of memory or reached its own time limit. The job fails, but the test runs again next time.
- **The login** is GitHub's own, for one job, so there is no secret to store. The job needs `id-token: write`, and `contents: read` to check out.
- **A job with that login runs the pull request's own code,** so anyone who can push a branch to your repository can record results for it, also false ones. It saves them only under its own branch, but they count for the same code on any branch. So main must run every test: the example asks Déjà vu only on pull requests.
- **Pull requests from forks** get no login, so all their tests run.
- **Never use it in a `pull_request_target` workflow.** That runs with your repository's login, also for a stranger's code. The action warns and does nothing there, and the service refuses the login.
- It needs a Linux x64 runner with glibc 2.36 or newer, such as `ubuntu-24.04`. Elsewhere, every test runs.

## Vitest

Vitest 4 and 5 need no change to your config. In `dejavu.json`, the suite's command is `["vitest", "run"]`, and the package script calls the safety net:

```json
{ "scripts": { "test": "scripts/dejavu run --suite unit -- vitest run" } }
```

- A file whose tests have all passed isn't loaded. In other files, only the tests that passed are skipped.
- Vitest's default reporter is used, not the ones in your config.
- If tests in a file need the ones before them, set `"one_result": true` for the suite.

## Playwright

Playwright 1.65 and newer 1.x need no change to your config. In `dejavu.json`, the suite's command is `["playwright", "test"]`, and the package script calls the safety net:

```json
{ "scripts": { "e2e": "scripts/dejavu run --suite e2e -- playwright test" } }
```

- Only the tests that passed are left out. Your own reporters still run, but show only the tests that ran.
- **A `serial` group** is left out only when all its tests have passed.
- **Setup projects, `globalSetup` and `webServer`** run again whenever a test needs them. When the whole suite has passed, nothing starts.
- **Git has to ignore what a run writes,** such as `test-results/` and `playwright-report/`. Otherwise the code counts as changed, and nothing is recorded.

**Every test runs and nothing is recorded** when a pass could mean less than it seems:

- A server from your config was already running, and `reuseExistingServer` would use it. It can run other code, so stop it first.
- `baseURL` is on another machine, such as a staging site, even in only one of the projects.
- `baseURL` is set, but the config has no `webServer` and no `globalSetup`. Then nobody knows which code the server runs.
- `ignoreSnapshots` is on, or `updateSnapshots` is anything but `none` or `default`.
- A `test.only` was left behind.
- With shards. To split the tests over several jobs, give each job a suite of its own, with a project or files instead of a shard.

**What it can't see:** the browser's version, unless Playwright's own is used, and environment variables that your config or tests read. A `baseURL` that a test file sets with `test.use` goes unnoticed too. So does a build made before the tests, so let `webServer` make it: `npm run build && npm start`.

## Running the service

The image is `ghcr.io/nwylynko/deja-vu-service`. It serves plain HTTP on port 8080, so put a proxy with HTTPS in front of it. It makes its own tables in an empty Postgres database.

| Setting | |
| --- | --- |
| `DEJAVU_DATABASE_URL` | Secret. `postgres://USER:PASSWORD@HOST:5432/DATABASE?sslmode=disable`. Keep this connection on a private network. |
| `DEJAVU_CLIENT_ADDRESS_HEADER` | The header in which the proxy puts the caller's address. The proxy must replace whatever the caller sent. |
| `DEJAVU_PORT` | 8080 in the image. |
| `DEJAVU_LISTEN_ADDRESS` | `0.0.0.0` in the image, otherwise `127.0.0.1`. |
| `DEJAVU_OVERVIEW_TOKEN` | Secret and optional. Opens `GET /v1/overview`, a read-only overview of all repositories for a dashboard, and nothing else. At least 32 characters without spaces: `openssl rand -hex 32`. |

Restart it whenever it stops. Run only one copy.

Its own program also manages the repositories and their tokens, in the same container:

```sh
dejavu-service add-repository 123456 example/shop   # the repository's ID on GitHub, and its name
dejavu-service create-token 123456                  # prints the token, once
dejavu-service list-tokens
dejavu-service revoke-token 1                       # the first column of list-tokens
```

`dejavu-service help` lists the rest.
