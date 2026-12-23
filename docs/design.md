# Déjà vu: design

Déjà vu remembers which tests passed on which code, so CI doesn't run them again. An agent commits, runs the tests through `dejavu run`, and pushes. On the pull request, CI checks out that same commit, runs known failures first, then whatever hasn't passed yet. When in doubt, a test runs.

It is a small HTTP service on Postgres and one command-line tool. Tests still run under their own framework. Measurements are from 2026-12-23, on Linux x64.

## 1. Reporting and skipping

**Recommendation: `dejavu run -- <test command>` adds each framework's own flags.** I tried each on a small sample. All can report every test and leave some out.

| Tried | Reports with | Leaves out with | Still runs when all are skipped |
| --- | --- | --- | --- |
| `go test` 1.27.5 | `-json` | `-skip`, one command per package | Compiling, vet, `TestMain` |
| `cargo test` 1.100.1 | Text only; stable Rust refuses JSON | `--exact --skip`, which hits that name in every test binary | Compiling |
| cargo-nextest 0.9.154 | JUnit file | Filter by binary and test | Compiling |
| `node --test` 24.18.0 | Custom reporter | `--test-rerun-failures`, a file of passed tests | Loading files, top-level hooks |
| Vitest 5.1.2 | Custom reporter | `--exclude` for whole files, `ctx.skip()` in a setup file for single tests | Loading files, `beforeAll` |
| Playwright 1.66.1 | JSON reporter | `--test-list-invert`, a file of names | `globalSetup`, `webServer` |

- **Rust needs cargo-nextest,** which runs each test in its own process. All 226 Rust tests in agentic-dev-machines (ADM) pass under it. It leaves out doc tests, so `cargo test --doc` always runs those.
- **Vitest needs one line in the repository's config,** because a setup file can't be given on the command line.
- **Playwright `serial` groups** are skipped whole or not at all: skipping the first test broke the second.

## 2. A test's identity

**Recommendation: repository, suite (a label such as `unit`), then the framework's own name for the test.**

- **Go:** package and top-level test. Subtests count as part of it.
- **Rust:** test binary and test path.
- **Node:** file, line, column and a counter for loops, which is Node's own key. The readable name is kept too.
- **Vitest and Playwright:** project, file and full title, which includes parameters.

Passes never carry over to different code, so a line number is safe. A test with no recorded pass runs, and so do two tests that share a name.

## 3. What "same code" means

**Recommendation: the same Git tree, operating system, processor type and language version.**

- Nothing is recorded if there are uncommitted or untracked files before or after the run. Files Git ignores go unnoticed.
- The image and other installed tools are not compared. A workspace never matches a GitHub runner exactly, so nothing would ever be skipped.

**When main has moved, recommendation: pull request CI tests the branch's own commit, and main is tested after each merge.**

- **Why:** by default GitHub checks out a trial merge with main. Once main moves, no agent has tested that code, so everything would run again. That applied to 29 of 81 recent pull request runs in clubhouse-cli and 13 of 106 in ADM. The workflow checks out `github.event.pull_request.head.sha` instead.
- **What it misses:** two changes that work alone but break together. GitHub blocks only text conflicts. Testing the trial merge has the same gap, because main can move again before the merge. The workflow file still comes from the trial merge, so after a workflow change on main, a branch may need to merge main.
- **What catches it:** CI on main after each merge. If the branch contained main, the code is the same and its passes count. If not, everything runs, without holding up a pull request.

## 4. Flaky, skipped and interrupted tests

**Recommendation: skip a test only if it has a pass and no failure on that code.**

- **Two reports disagree, or a pass needed a retry:** the test runs.
- **Skipped or to-do:** not a pass, since CI may have the tool that was missing. Go passes a test whose subtest was skipped, and Node's rerun file lists skipped tests as passed, so Déjà vu checks for both.
- **Interrupted:** tests reported by name count; the rest run.
- **Known failures** are tests whose latest result on the branch failed. If one fails again, CI stops there.

## 5. HTTP API and tables

**Recommendation: four calls and five tables.**

- `POST /v1/runs` saves a run and its results.
- `GET /v1/results` returns passes for a tree, suite and environment, and the branch's known failures.
- `DELETE /v1/branches/{name}` marks a branch as deleted.
- `GET /healthz` says whether the service is up.

| Table | Holds |
| --- | --- |
| `repositories` | GitHub ID, name |
| `tokens` | Repository, hash, last used, revoked |
| `runs` | Repository, tree, commit, branch, suite, environment, agent or CI, complete or not, time, branch deleted at |
| `tests` | Repository, suite, name |
| `results` | Run, test, outcome, milliseconds |

**Size:** one row per test: 543 for a full ADM run and 1,041 for clubhouse-cli. A full set for every workflow run last week in ADM, clubhouse-cli and task-tracker would be about 700,000 rows, or 65 MB. With a million rows, finding 1,500 results took 7 ms and saving them 83 ms.

**Cleanup:** a small GitHub workflow reports each deleted branch. Its rows go a day later, so main's run after the merge can still use them. Releases don't need them, because the full run proposed below skips nothing. Everything goes after 30 days, in case a deletion was missed.

## 6. Access

**Recommendation: `https://dejavu.wylynko.dev`, with no secret stored in GitHub.**

- **GitHub Actions** uses the short-lived signed token GitHub gives each job (OIDC). The service checks its signature, expiry and audience, and that the repository's ID is on our list. Any GitHub repository can get a token for our address, so that list is what keeps others out.
- **Agents' workspaces** use one token per repository, which can read and write only that repository. Nick uses the same kind from the command line. Tokens are created on the server, never over HTTP, and stored as hashes.
- **A stranger** can reach `/healthz`; everything else answers 401. Requests have a size limit and failed logins a rate limit. Flooding the service only makes CI run every test.
- **Pull requests from forks** normally can't get GitHub's token, so they run everything. Déjà vu must not be used in `pull_request_target` workflows.
- **A leaked agent token** shows one repository's test names, branches and commits, and could record false passes there until revoked. Test output is never stored.

## 7. When the service is down or slow

**Recommendation: one lookup, five seconds at most, no retry.** After any error, CI runs everything. Saving gets ten seconds, and failing to save is only a warning. The exit code always comes from the tests. If the tool can't be downloaded, the GitHub action runs the plain test command.

## 8. CLI or MCP first

**Recommendation: the CLI.** CI needs it anyway, and agents have a shell. An MCP server can use the same API later.

- `dejavu run --suite unit -- go test ./...` skips, runs and records. A command it doesn't know, such as a linter, is recorded as one result. Vulnerability audits stay outside it, because their answer changes without the code changing.
- `dejavu run --no-skip` runs everything and still records it, for releases.
- `dejavu check --suites unit,lint` says whether everything passed on this code, so a job can stop before installing anything.
- `dejavu status` lists what passed, failed or is missing.

The service and CLI are one Go program. The "SDKs" are the small reporter files Node and Vitest need.

## 9. The first slice

**Recommendation: `go test` in clubhouse-cli, not ADM.**

- **clubhouse-cli** needs one framework, and tests are most of the wait: 320 of 391 s in a recent pull request. Compiling still takes about a minute when every test is skipped, and `dejavu check` avoids that when everything passed.
- **ADM** would save about 10 minutes of runner time, but its pull requests take 46 to 48 minutes because of the 35-minute `cluster` job. The wait would drop by only 2 to 8 minutes.

The slice is saving and looking up results, both logins, `dejavu run` for Go, the GitHub action and the rollout steps below. It works if a pull request whose commit already passed finishes in under two and a half minutes, even when main has moved. ADM's Node tests come next, then Rust, Vitest and Playwright.

## 10. Existing work to reuse

**Recommendation: reuse the frameworks' own skipping, and build only the service and CLI.** I found nothing that shares exact per-test passes between machines for these frameworks. I tried Go's cache; for the other tools I only read the documentation.

- **Go's own test cache** can be shared between machines through `GOCACHEPROG`, and reuses passes even across commits. It works per package, and depends on environment variables and file paths the tests use. With two checkouts of one clubhouse-cli commit, it reused 45 of 47 packages in the same folder (54 s). In another folder with another `HOME`, `USER` and `PATH`, as on a GitHub runner, it reused 16, and the slowest all ran again (678 s). **So point 9 stays as it is.** An existing server, vearutop/gocacheprog, worked unchanged and could be added later to speed up main's runs, but it has one shared password and doesn't use Postgres.
- **already-tested, testedtree:** whole checks only.
- **teststamp:** per test, but only for pytest.
- **tiacore, trimtest:** predict which tests a change affects, so they skip tests that never ran on this code. Both are under three months old.
- **Rerun in cargo-nextest and Node:** per test, but neither checks that the code is the same. Déjà vu writes Node's file itself.

## Rolling out to a project

This is how we adopt Déjà vu in our own projects. The product doesn't enforce it.

1. Add the repository and a token for its agents, and wrap its test commands in `dejavu run`.
2. Make pull request CI check out the branch's own commit, and run the same tests on main after each merge. clubhouse-cli runs no Go tests on main today.
3. Stop requiring pull requests to be up to date with main.
4. Release in batches, at most every 6 hours, unless production is broken for users.
5. Turn on automatic branch deletion, and add the workflow that reports deleted branches.

## Question for Nick

**Should each release get one full test run, with nothing skipped, on the exact commit going live?** I recommend yes. Main can then trust agents' passes between releases, and merges never wait. It is also the only run certain to catch Déjà vu skipping a test by mistake, or a test that passes only in an agent's workspace.

- **Cost:** each batch goes live later by one full run: about 7 minutes for clubhouse-cli and 48 for ADM. If it fails, the batch waits for a fix.
- **Urgent fixes:** when users are affected, I'd release at once and do the full run alongside.
- **If you say no:** code can go live having been tested only in agents' workspaces.

## Not checked

- GitHub's login, the action, and whether the deleted-branch workflow also runs for automatic deletions: I only read GitHub's documentation.
- Go's shared cache on a real GitHub runner, or with `-race`.
- macOS, Windows, ARM, Playwright with a real browser, and the real Postgres cluster.
- Whether agents run clubhouse-cli's full tests in their workspaces today.
