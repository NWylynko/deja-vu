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
- `scripts/dejavu`: the safety net each project commits. It doesn't trust the command. It gets the login from the project's own `scripts/dejavu-token`.
- `scripts/dejavu-token`: prints this repository's token, which it reads from Infisical. Never put the token or the ID of the Infisical project in a file here.
- `action.yml` and `action/`: the GitHub action projects use. `deleted-branch/` is the small one that reports a deleted branch, and `examples/` has a workflow for each.
- `scripts/blood`: installs and runs the pinned Blood release. `scripts/build` builds both programs into `build/`.
- `.dev-image`: one line, the published dev image that CI and agents' workspaces use, by digest.
- `dev-image/`: the image agents work in, ADM's coding image with every tool the checks need. `smoke-test` runs the checks in it.
- `e2e/`: tests of both programs from outside, in Node. `service.js` starts a real service and Postgres, and `project.js` makes the sample projects. `vitest-4/` and `playwright-1.65/` only install an older version next to the newest, and `playwright-1.64/` and `playwright-1.62/` one that is too old; `npm ci` in `e2e/` does them all. `vitest-cases.js` and `playwright-cases.js` hold the tests that both versions run. `run-tests` is `npm test`, `service-image.js` is `npm run test-image`, `prepare` makes what both need. `run-suite` runs a suite for them and for `contract/`, and `released-dejavu` is the safety net it uses.
- `dejavu.json`: the suites `contract`, `e2e` (all of our end-to-end tests) and `service-image`, and `sample`, a tiny Go suite in `e2e/sample-shop/` that tries the action against the real service.

Change the contract and its cases together, and before the code that relies on them.

## Checks

The dev image has everything these need, Blood and its packages included. In a workspace on it, skip `scripts/blood pkg fetch` and the installing below.

With Node 24:

```sh
cd contract && npm run check # installs its packages first
```

The service and the command, on Linux x64:

```sh
scripts/blood pkg fetch      # once: Blood and its packages, as pinned
scripts/blood check          # types and ownership, in seconds
scripts/build                # both programs, about two minutes the first time
cd e2e && npm test           # about nine minutes. Installs packages and builds first
```

- **They need** Clang 16 or newer, OpenSSL's headers (`libssl-dev`), curl, Go 1.27, Rust with cargo-nextest (CI pins both), Chromium at `/usr/bin/chromium`, and Postgres's own programs. The tests start their own Postgres and make their own keys.
- **On Debian 12:** `apt install chromium clang-16 libssl-dev postgresql`, then set `BLOOD_CC=clang-16`. Set `POSTGRES_BIN` if `pg_config --bindir` doesn't lead to `initdb`.
- **CI uses Postgres 18,** as production does. Outside the dev image, run `/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh`, install `postgresql-18`, and set `POSTGRES_BIN=/usr/lib/postgresql/18/bin`.
- **Playwright's tests use that Chromium,** and never download a browser. It is an older version than Playwright expects, so after an update of either, check that they still work together.
- The tests play all of the contract's cases. For quick tries, `scripts/blood build dejavu_service.main --dev -o build/dejavu-service` takes seconds. Test the normal build before you push.
- `npm run test-image` builds the service's image and plays them against it. Docker has to run on the same machine. If the tests are in a container themselves, set `SERVICE_IMAGE_NETWORK=container:ID` to theirs. For another image, use `DEJAVU_SERVICE_IMAGE=... DEJAVU_SERVICE_NETWORK=... node --test contract.test.js`; `npm test` refuses those two.

### Déjà vu on its own tests

**Commit, run `npm run check` in `contract/` and `npm test` in `e2e/`, wait until both have ended, then push that commit.** What passed is recorded without anything to set, and the pull request leaves it out. Open it only after the runs, because CI otherwise runs everything. If the last line says that nothing was recorded, it also says why.

| Tests in CI | Through `dejavu` |
| --- | --- |
| `contract`: the contract and its cases | Suite `contract`, as one result |
| `service-and-command`: the end-to-end tests | Suite `e2e`, per test |
| `service-and-command`: the service's image | Suite `service-image`, as one result. Only CI can pass it: a workspace's Docker is on another machine |
| `real-service.yml`: `sample` | Suite `sample`, per test |
| `real-service.yml`: `sample-without-answer` | Always runs: it shows that every test runs when nothing answers |
| `action` and `action-without-login` | Always run: they test the action's own steps, which `dejavu` can't start, with GitHub's login, a download and a published image. None of those is in the commit, so an old pass proves nothing |
| `dev-image.yml`: the smoke test | Always runs: it tests a new image, and `dejavu` doesn't compare images |
| `release.yml` and `service-release.yml` | Always run, like everything on main |

**What else always runs:** `scripts/blood check` and the build. They aren't tests.

- **In a workspace on the dev image,** `dejavu` is installed, and `scripts/dejavu-token` gives the login. With files that aren't committed, in an older image, or if a file is ignored only by a rule that isn't in `.gitignore`, every test runs and nothing is recorded. `npm test -- node.test.js` runs and records one file.
- **All of it takes about 9 minutes in a workspace with two processors,** because two files run at a time, also in CI. The number is in `dejavu.json` and `e2e/run-tests`. Node alone would take one there, and three made a test run out of time. The tests mostly compute, so what makes them faster is less work: each start of Playwright costs a second.
- **`.dev-image` names the image that results belong to,** and the safety net compares it with `DEV_IMAGE`, which a workspace sets by itself and `contract.yml` for its two jobs. If they differ, every test runs and nothing is recorded. `sample` never runs in that image, so always run it with `run --outside-dev-image`.
- **main, tags and releases run every test,** also with `dejavu` installed. On GitHub, `e2e/run-suite` uses it only for a pull request, and otherwise runs the plain command. So also run a new suite of our own through `run-suite`. A test runs each workflow's commands with every result already recorded.
- **Each command makes everything again that Git ignores and its tests use,** `node_modules/` and `build/`, because `dejavu` can't see that they are old. Add to `e2e/prepare` whatever else the tests start to use. Blood checks `.blood/` against `package.lock` itself.
- **`service-image` never counts without testing the image.** If it can't build the image, or the image can't reach the tests' network, it ends with 126, and `dejavu` records neither a pass nor a failure. Keep that for anything that can go wrong before the tests start.
- **Call `test()` in the test file itself.** A test that a shared file makes is never recorded, and then the suite never counts as passed. A skipped test does the same.
- **It uses a released `dejavu`,** never the one from the pull request, which could leave out its own tests. The action is pinned by commit in `contract.yml`, and `e2e/released-dejavu` is `scripts/dejavu` of that same commit. Change both together; a test compares the commits they name.
- **When the dev image brings another Node,** change each `language` in `dejavu.json`. Until then every test runs and the log says why.
- **A pull request's own commit is tested,** not its merge with main. If it is behind main, the two are first tested together on main, after the merge. We accept that.
- **What it can't prove:** if the released version wrongly leaves tests out, a pull request doesn't show it. main's full run does, and so does the one before each release.

**When Déjà vu itself is wrong,** a pull request can still merge:

1. If the service is down or its answer makes no sense, do nothing: every test runs.
2. If it remembers a failure that wasn't the code's fault, use "Re-run jobs". That runs the failed tests again, and the new result replaces the old one. In a workspace, in `e2e/`: `./prepare && ./run-suite e2e --rerun -- node --test --test-concurrency=2 --test-timeout=90000`.
3. If that isn't enough, for example because the action breaks or a recorded pass is wrong, take away the login: remove `id-token: write` from `contract.yml` in the same pull request, and the line in `e2e/own-tests.test.js` that expects it. Then nothing can be asked and every test runs. Removing the action's steps isn't enough, because the dev image has `dejavu` too. It needs the `workflows-reviewed` label. Put the login back once the repair is released.

### The dev image

Agents, `contract`, `service-and-command` and both releases use the same image, so a commit passes or fails the same way for all. To try a change to it, commit it, then:

```sh
docker build -f dev-image/Dockerfile -t dejavu-dev-image .
dev-image/smoke-test dejavu-dev-image # about seven minutes
```

`dev-image.yml` does the same on a pull request that changes what goes into the image, and publishes nothing. After the merge it publishes the image that passed as `ghcr.io/nwylynko/deja-vu-dev-image`, tagged `latest` and `sha-<commit>`. The image is public: never build it with a secret. Some of its tools are also named in the workflows, and a test in `e2e/` fails if the versions differ.

- **Rebuild the image on every `adm update`,** because workspaces on it otherwise get the old agent runtime and Claude Code. That is one line in `dev-image/Dockerfile`: the tag and digest of `adm-code` for the release the cluster now runs. The maintainer starts it when the cluster moves.
- **CI uses the published image, by digest,** also on a pull request that changes the image. So a check that needs a new tool takes two pull requests: first the image, then, once `main` has published it, the new digest together with the check. Don't install the tool in the job instead.
- **Whoever changes the image updates the digest,** in a small pull request after `main` has published it. The `publish-dev-image` job prints the tag and digest for `.dev-image`, `contract.yml` (there also in `DEV_IMAGE`), `release.yml` and `service-release.yml`; a test fails if they differ.
- **Nothing rebuilds the image for security updates by itself.** They come in only when it is rebuilt for another reason, usually the next ADM release.

### Releases

**A merge to main moves no release tag.** Only the dev image is published after a merge, because CI pins it by digest and production doesn't use it.

**The service** is released at most every six hours, at 05:15, 11:15, 17:15 and 23:15 UTC, by `service-release.yml`:

1. It takes the newest commit on main. If `latest` was made from that commit, it stops there. The image's `revision` label is the only record of the last release.
2. It runs every test on that commit, without `dejavu`. If one fails, nothing is released, and the next run tries the commit that is newest by then.
3. It puts the program it tested in the image, and publishes that as `<commit>`, `release-<date>-<time>` and `latest`. The digest is in the run's summary. The maintainer passes it on: production pins the digest, and nothing here deploys.

- **Something urgent:** merge it, then run the workflow by hand on `main` with a reason. It runs the same tests, and everything else on main goes along.
- **`latest` never moves back,** also when an old run is started again. To undo a release, revert on main and release that.
- **Delete no published image.** Production pins them by digest.
- **`latest` can be six hours behind main,** and longer after a failed run. Nothing here uses it: the `action` check pins its image by digest.
- **The `action` checks aren't part of a release.** They test the action and an image that is already published, and run on main after each merge.
- **GitHub can start a scheduled run late or drop it,** and turns the schedule off after 60 days without activity in the repository. Turn it on again on the workflow's page.

**The command** has its own releases, and the schedule never makes one. To release it, change `VERSION` in `command/main.blood`, merge, and push the tag `v` plus that version on `main`. Only the maintainer does this. `release.yml` tests it, and publishes `dejavu-linux-x64` and `SHA256SUMS`. Projects get it once `action/start` names the new version and its checksum, in a pull request of its own. That pull request also changes both in `dev-image/Dockerfile`, or a test fails, and the version that `.github/workflows/action.yml` expects, so it needs the `workflows-reviewed` label.

### Pull requests

Six checks run on every pull request. Don't rename their jobs, because `main` can require them by name.

- **`contract`:** in the dev image, the command above.
- **`service-and-command`:** in the dev image, builds both programs, runs their tests, and tries the service's image.
- **`action`:** runs the action and the released command on GitHub, with its real login, against the published service image. Skipped for forks, which get no login.
  It also shows, on the pull request and again on main after the merge, that the real login saves under its own branch only, and can't mark a branch as deleted: only the event `delete` can.
- **`action-without-login`:** what a fork gets.
- **`gitleaks`:** looks for secrets in the full history. If it finds a real one, tell the maintainer, who replaces it; deleting it in a later commit doesn't help. Never repeat the value anywhere.
- **`workflows-reviewed`:** fails when a pull request changes `.github/workflows/` without the `workflows-reviewed` label. The maintainer reads the change and adds the label, which starts the check again. Agents never label their own pull request. The label stays after later pushes, so remove it if the workflows change again.

Two workflows use the real service, https://dejavu.wylynko.dev, through the action as another project would. **Never make them required.** Of the six checks, only `contract` and `service-and-command` ask that service, and only on a pull request. They must never need it: without an answer, or with a wrong or an old one, every test runs, and a pull request can merge while the service is down.

- **`real-service.yml`** runs the suite `sample`: the job `sample` with the real service, and `sample-without-answer` with an address where nothing answers. It pins the action by commit, so a change to the action reaches it only when someone updates that commit.
- **`deleted-branches.yml`** reports deleted branches. GitHub runs it from `main` only.

## Comments

Comments are rare. Write one only for what the code can't show: a value or protocol repeated in another file, language or repository, a limit or quirk of something outside, or a trap that the next change would fall into. Don't say what the code does, and don't tell its history or name its ticket: that goes in the commit message or a doc.

Keep comments that a tool or test reads, such as the version behind a pinned action and the commit at the top of a copied `scripts/dejavu`.

In code you're already changing, delete comments that break this rule and correct those that are out of date. Don't clean up the rest of the repository.

## Writing Blood

Read the pinned release's guide first: `scripts/blood guide`, and `share/skill/` in the folder it is installed in (`/opt/deja-vu/blood-0.0.20` in the dev image, otherwise `~/.local/share/deja-vu/blood-0.0.20`).

- **Never use Blood's own cryptography or TLS** to decide whether something is genuine. Signatures go to OpenSSL and HTTPS to curl. The one exception is Postgres's password login, in Blood's `pg` package, so keep that connection on a private network.
- **Don't read a value in one argument and change it in another,** as in `f(p, g(mut p))`. Blood accepts it, and `f` can see the changed `p`. Use a `let` first.
- **Don't name a file `*_test.blood`.** `check` accepts it, but the build leaves it out.
- **"unsupported effects"** on an OpenSSL handle means its field isn't `priv`.
- **Refuse half a surrogate pair in JSON yourself,** such as `\ud83d` alone. `as_str` turns it into another character, and `as_str_raw` accepts it, whatever its documentation says.
- **Set time limits on Postgres yourself.** The `pg` package limits only connecting. `service/database.blood` does it.
- **Read the clock while holding the lock** if you subtract a time that the lock guards. Another thread can store a later one first, and an unsigned number below zero ends the whole program.
- **Check that a text is ASCII before you slice it by bytes.** A slice through the middle of a character ends the whole program too.
- **An answer from `check_head` closes the connection,** even a 401. Refuse a request without a body in the worker instead, or connections that stay open get cut off.
- **Blood's HTTP server reads each body into memory and has no limit across connections.** `service/body_budget.blood` adds one. It never learns when a body stops halfway, so that room comes back only once Blood has surely ended the request.
- `std.url.push_query` doesn't write the `?` or `&`.
- Never build from a `.blood/` folder that came from elsewhere. Git ignores ours.
- To move to another Blood release, change its version and checksum in `scripts/blood`, run `scripts/blood pkg update`, and read its `UPGRADE.md`. Nothing upgrades by itself.

## CI rules

Anyone can open a pull request, so treat each one as untrusted.

- Pin every action to a full commit SHA, with its version in a comment.
- Give workflows `contents: read` and nothing more unless a job needs it. Only `action`, `contract`, `service-and-command` and the two workflows with the real service have `id-token: write`. In `contract` and `service-and-command`, only the action and the commands that run a suite through `dejavu` get the login, and no install, build or test sees it. Check out with `persist-credentials: false`.
- Only the `publish` job of `service-release.yml` publishes the service's image, only from `main` and only after the tests. It puts the tested program in the image instead of building it again.
- Never use `pull_request_target`, and never give a pull request job a secret.

Work on a branch and open a pull request. `main` is protected.
