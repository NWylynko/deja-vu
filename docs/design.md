# Déjà vu: design

Déjà vu remembers which tests passed or failed on which code, so CI doesn't run them again. An agent commits, runs the project's usual test command, and pushes. On the pull request, CI checks out that same commit. If a test already failed on it, CI fails at once. Otherwise CI skips what passed and runs the rest. When in doubt, a test runs.

It is a small HTTP service on Postgres and one command-line tool, both written in Blood (point 11). Tests still run under their own framework. Measurements are from 2026-12-23, on Linux x64.

## 1. Reporting and skipping

**Recommendation: `dejavu run -- <test command>` adds each framework's own flags.** I tried each on a small sample. All can report every test and leave some out.

| Tried | Reports with | Leaves out with | Still runs when all are skipped |
| --- | --- | --- | --- |
| `go test` 1.27.5 | `-json` | `-skip`, one command per package | Compiling, vet, `TestMain` |
| `cargo test` 1.100.1 | Text only; stable Rust refuses JSON | `--exact --skip`, which hits that name in every test binary | Compiling |
| cargo-nextest 0.9.154 | JUnit file | Filter by binary and test | Compiling |
| `node --test` 24.18.0 | Custom reporter | `--test-rerun-failures`, a file of passed tests | Loading files, top-level hooks |
| Vitest 5.1.2 and 4.1.12 | Custom reporter | The same reporter: whole files aren't loaded, and a setup file it adds skips single tests with `ctx.skip()` | `beforeAll`, `afterEach` and loading, in files with a test left to run |
| Playwright 1.66.1 and 1.65.0 | Custom reporter, next to the project's own | The same reporter, through `preprocess` | Loading files; `globalSetup` and `webServer`; setup projects that a test left to run needs |

- **Rust needs cargo-nextest,** which runs each test in its own process. All 226 Rust tests in agentic-dev-machines (ADM) pass under it. It leaves out doc tests, so `cargo test --doc` always runs those. For a suite `cargo test`, `dejavu` runs both.
- **Vitest needs nothing in the repository's config.** It has no flag for a setup file, but a reporter can add one before Vitest reads any test. We don't use `--exclude`: it takes patterns, so a file called `[id].test.ts` could leave out another one.
- **The suite's command must start with `vitest run`,** as in a package script. Behind `npx` or `pnpm exec` it counts as one result.
- **With `dejavu`, Vitest uses its default reporter,** and the one for GitHub there. The reporters in the project's config don't run.
- **Playwright needs nothing in the config either.** `--add-reporter` keeps the project's own reporters. We don't use `--test-list-invert`: it splits a title at `>`, and the name of a group there means everything in it. `preprocess` leaves out exact tests.
- **Playwright `serial` groups** are skipped whole or not at all: skipping the first test broke the second. One skipped or flaky test in a group makes the whole group run again.
- **Playwright's setup and teardown projects** run in full whenever a test needs them. If one of their tests has no pass, the tests that need them run too.
- **The suite's command must start with `playwright test`.** Behind `npx` or `pnpm exec` it counts as one result.

## 2. A test's identity

**Recommendation: repository, suite (a label such as `unit`), then the framework's own name for the test.**

- **Go:** package and top-level test. Subtests count as part of it.
- **Rust:** test binary and test path.
- **Node:** file, line, column and a counter for loops, which is Node's own key, then the readable name. As in Go, a test at the top of a file or a `describe` there counts with everything inside it. Tests that come from another file, such as a shared helper, can't be told apart safely, so they always run.
- **Vitest and Playwright:** project, file and full title, which includes parameters.
- **A whole Vitest file** also gets a pass, such as `cart.test.ts (3 tests)`, once all its tests have passed. A skipped test has no result, so the names of the others can't say that the file needn't load. This pass counts only while that many of its tests have passed.

Passes never carry over to different code, so a line number is safe. A test with no recorded pass runs, and so do two tests that share a name.

## 3. What "same code" means

**Recommendation: the same Git tree, operating system, processor type and language version.**

- "Operating system" means Linux, macOS or Windows, not the distribution or its version.
- With uncommitted or untracked files, every test runs and nothing is recorded. The same goes for files that change while the tests run, and for another commit that is checked out meanwhile, also if the first one is back at the end. A file that someone edits and puts back by hand during the run goes unnoticed. Files that a `.gitignore` of the project names go unnoticed.
  - **Git's settings on one machine can't hide a change:** files it was told not to look at, anywhere in the repository or a submodule, file modes and times it was told to ignore, and a file monitor that is wrong. Nor can a rule that only this machine has, in `.git/info/exclude` or someone's own settings: a file ignored that way counts as not committed.
  - **Nothing is recorded if a committed link points outside the repository, or a submodule isn't checked out.** Git keeps only the link's text and the submodule's commit, so another checkout can have something else there. A link's own text counts, not where a chain of links ends.
  - **Not compared:** line endings that Git changes on checkout (`core.autocrlf`), and whether Git LFS fetched a file or left its pointer. No project of ours uses either.
- **A suite is what `dejavu.json` says.** Each project commits this file at the top of its repository. It is part of the Git tree, so for the same code a suite is always the same command:

  ```json
  {
    "suites": {
      "unit": { "command": ["go", "test", "./..."], "language": "go@1.27.5" },
      "lint": { "command": ["npm", "run", "lint"], "language": "node@24.18.0" }
    }
  }
  ```

  - **Only that exact command can make a suite complete.** The same flags on fewer packages share its results, but the suite stays incomplete.
  - **With other flags,** such as `-short` or `-race`, the tests run plainly and nothing is looked up or recorded. The same goes for flags in `GOFLAGS` that could change a test. Give such a command a suite of its own.
  - **The language version is a claim.** `dejavu run` compares it with what the installed tool reports. If they differ, the tests run plainly and nothing is recorded.
  - **`folder`** is optional, for a suite that doesn't run at the top of the repository.
  - **`"one_result": true`** records the command as one result, although `dejavu` could tell its tests apart. It is for tests that need the ones before them. Only the command's exit status counts then, so a skipped test inside it goes unnoticed.
  - **`"max_age_hours": 24`** is for tests that depend on more than the code. An older pass doesn't count, for `run` or `check`. An older failure still does.
  - **Settings from outside,** such as `NODE_OPTIONS`, `RUSTFLAGS` or `NEXTEST_*`, are treated like `GOFLAGS`. For Go, that includes `GODEBUG`, `GOEXPERIMENT`, and a `go.work` outside the repository.
  - **`CGO_ENABLED` isn't compared.** It decides which Go files are built, so each project keeps it the same everywhere.
  - **The version of cargo-nextest** isn't compared. It only starts the tests; the code and Rust's version decide what they are.
  - **Without a usable file,** or for a suite it doesn't have, `run` runs the tests plainly and `check` never says that everything passed. That includes a file with a field this version doesn't know.
- **A recorded pass has run: Go's own cached passes don't count.** Go replays a package's old result, marked `(cached)`, if its inputs look the same. It doesn't notice everything, such as another version of a program that a test starts. So when `dejavu run` is going to record, it adds `-count=1` to `go test`, also for a suite with `one_result`.
  - **When nothing can be recorded,** such as without a login or with files that aren't committed, the command runs as typed and Go's cache stays in use.
  - **A `-count` of the project's own stays,** and the suite keeps its name and its results.
  - **The cost:** a second full run in the same workspace takes the full time again.
  - **Not covered:** a suite that starts `go test` through something else, such as `make test`. `dejavu` can't see that, so such a command needs its own `-count=1`.
- **Nor does an older program of Cargo's count.** Cargo compares the times of files, not what is in them. It takes the old program for the new code if a file with an older time was moved into place (`mv new.rs src/lib.rs`), or if another checkout built last in the same target folder. So right before a run that is going to be recorded, `dejavu run` starts `cargo clean --workspace`, also for a `cargo` command with `one_result`.
  - **When nothing can be recorded, or nothing has to run,** nothing is deleted. If the clean fails, or a flag such as `--target-dir`, `--manifest-path` or `--config` could make it look elsewhere, the plain command runs and nothing is recorded.
  - **The cost:** Cargo builds the project's own packages again. The ones they depend on stay. Measured on ADM, one large package: after a change to the code, building the tests took 57 seconds instead of 6, for a suite that runs for about nine minutes.
  - **The project's own programs are gone until Cargo has built them again.** Something else that uses the same target folder at that moment, such as other tests in a second terminal, can find its program missing.
  - **Not covered:** path dependencies outside the workspace, which aren't built again, and a suite that starts Cargo through something else, such as `make test`.
- **What Git ignores isn't compared either:** installed packages and builds can belong to older code. A test command should make them again from the commit first, as `e2e/prepare` does here.
- **The image and other installed tools are not compared,** so each project has to keep development and CI the same. The best way is one image, pinned by digest, for both. If they differ, a test that passed in one place is skipped in the other, although it might have failed there. And a test that fails in only one place stops the other too.
- **`.dev-image` holds a project to that.** This optional file at the top of the repository has one line, the image with its digest, such as `example.com/shop-dev:1@sha256:...`. CI runs in the image it names, and whatever starts a development machine or a CI job sets the variable `DEV_IMAGE` to the image it started.
  - **In any other image, `scripts/dejavu run` doesn't use `dejavu`:** every test runs, and nothing is looked up or saved. The same goes for every doubt: no `DEV_IMAGE`, one without a full digest, or a file that isn't exactly one such line.
  - **The file is part of the Git tree,** so the same code then also means the same image. `check` needs no comparison: whatever was saved for this code was saved in its image.
  - **Only the digest counts,** so both have to name the same kind. An image for several processors has one for the list and one for each of them.
  - **A suite that never runs in the image** needs `--outside-dev-image`, before `--`. Give a suite that option always or never. Otherwise results from inside and outside the image mix under one name, and the script can't notice.
  - **It works only through `scripts/dejavu`.** The command itself doesn't know the file, so never call `dejavu run` directly.

**What makes a Playwright pass worth less than a unit test's.** The browser, a server and pictures are part of it, and not all of them are in the Git tree.

| | What we do |
| --- | --- |
| A missing snapshot, written on the first run | Playwright fails that test. The new file also means that the code changed, so nothing is recorded, unless Git ignores it |
| `updateSnapshots` other than `none` or `default`, and `ignoreSnapshots` | The plain command runs: a snapshot was written or skipped, not compared |
| `reuseExistingServer`, and something already listens there | The plain command runs: that server can run other code |
| `baseURL` on another machine, whatever servers the config has | The plain command runs: that machine can run other code |
| `baseURL` on this machine, without `webServer` or `globalSetup` | The plain command runs: nothing says which code is tested |
| Shards | The plain command runs. Playwright divides what is left, so two jobs that leave out different tests could both miss one |
| Setup projects | Point 1 |
| The browser's version | **Not compared.** Playwright's own browser belongs to its version, which is in the lockfile. With `channel` or `executablePath`, it is another installed tool |
| Fonts and graphics, which change screenshots | **Not compared,** like the rest of the image |
| Variables that the config reads, such as `CI` | **Not compared.** What Playwright's own template does with `CI` is covered: retries, `test.only`, `reuseExistingServer`, and `ignoreSnapshots` as its documentation shows it |
| A build made before the tests, such as `dist/` | **Not compared:** Git ignores it. `webServer` should make it |
| Data in a database or on another server | **Not compared.** `max_age_hours` helps |

**When main has moved, recommendation: pull request CI tests the branch's own commit, and main is tested after each merge.**

- **Why:** by default GitHub checks out a trial merge with main. Once main moves, no agent has tested that code, so everything would run again. That applied to 29 of 81 recent runs in clubhouse-cli and 13 of 106 in ADM. The workflow checks out `github.event.pull_request.head.sha` instead.
- **What it misses:** two changes that work alone but break together. GitHub blocks only text conflicts. Testing the trial merge has the same gap, because main can move again before the merge. The workflow file still comes from the trial merge, so a branch may need to merge main after a workflow change.
- **What catches it:** CI on main after each merge, which runs every test and uses no recorded pass (point 6). It holds up no pull request.

## 4. Failed, flaky, skipped and interrupted tests

**Recommendation: skip a recorded pass, and fail at once on a recorded failure.** The same code would only fail again.

- **A failure** recorded for this code and environment stops `dejavu run` before any test starts. It names the test and the run that failed.
- **Only a test that finished can be recorded as failed.** One that was killed, crashed, ran out of memory or reached its own time limit fails the run but gets no result, in any framework. A machine that is slow or short of memory can do that to a test that is fine, and a recorded failure would stop every later run. A crash that is the code's own fault, such as a stack overflow, looks the same from outside, so it isn't recorded either. The price: a test that really hangs reaches its limit again in every run. An assertion that gives up waiting is a failure, because that test did finish.
- **What shares a process with a test that never finished** is in doubt too. A test before it can be the cause, and leaving that one out next time would hide the problem. So its passes aren't recorded:

  | | Tests that share a process | A failure next to it |
  | --- | --- | --- |
  | Rust, through cargo-nextest | None, so nothing else is in doubt | Recorded |
  | Go | A package | Recorded, if the test had ended |
  | Node | A file | Recorded if it came before a time limit: the test that ran out of time goes on, and can break the next ones. If the process died, nothing of the file is recorded, because Node reports none of it |
  | Vitest | A file, or every file with `isolate: false` | The same for a time limit. If a process died, no pass of the whole run is recorded, but failures are |
  | Playwright | The tests of one worker | Recorded: after a failure, Playwright starts a new process |
  | A command as one result | | An exit status from 126 on isn't recorded. With a lower one, we can't tell |

- **Both a pass and a failure:** the failure stands, whichever came first, until someone runs the commit again on purpose.
- **Running a commit again** is for failures that weren't the code's fault. In CI, use GitHub's "Re-run jobs" button: `dejavu` sees a run attempt above 1. In a workspace, use `dejavu run --rerun`. Both run the failed tests again, and the new result replaces the old ones. An empty commit doesn't help: the code is the same.
  - **What can share a process with a failed test runs again too,** also if it passed. It can be the cause of the failure, by a variable it left behind for example. Left out, it would let the failed test pass, although a full run always fails.
  - **That is** a package in Go, a file in Node and Vitest, every file with `isolate: false` in Vitest, and a project in Playwright, which runs one file after another in the same process. In Rust each test has a process of its own.
  - **All other passes are still left out.** Tests can also break each other through a database or a server they share. A rerun doesn't notice that.
  - **A failure recorded while the rerun is going** is replaced by the rerun's pass too. The test did pass on this code, and main runs every test.
- **Interrupted:** only passes are saved, since stopping a run can cause failures. The rest run next time. A run that breaks without naming a test, such as a compile error, records no failure.
- **A package that breaks without naming a test** records none of its tests, not even the passes. Any of them could be the cause, and leaving it out next time would hide the problem.
- **A Node test file counts only if it reached its end.** After `process.exit(0)`, Node calls the whole file passed and leaves out its tests without a word. Nothing of that file is recorded, and the suite isn't complete. The same goes for a file without any `node:test` tests. A Rust test that ends its process is noticed too.
- **A Node file can fail outside its tests:** in a hook at its top, or by an error that a test left behind after it ended. Any of its tests can be the cause, so none of its passes is recorded, but its failures are.
- **If Node leaves out the wrong test,** because a loop makes other tests than before, everything runs again and nothing is recorded.
- **If our own report breaks,** says something else than the exit status, or Node, Vitest, Playwright or cargo-nextest fails without saying which test or file is to blame, the plain command runs and decides, and nothing is recorded. A failure that the report names counts without a second run.
- **An interrupted run** saves the Go packages and the Node files that had ended. For Rust, Vitest and Playwright it saves nothing, because their reports are written at the very end.
- **An error outside Vitest's tests,** such as a promise nobody waited for or a process that died, can come from any file. Vitest even calls that file passed. So no pass of that run is recorded.
- **A Vitest file that breaks while some of its tests are left out** runs again with the plain command, because our setup file could be the cause.
- **What we don't know in Vitest,** the plain command runs: other major versions, browser mode, type checks, and coverage when something would be left out.
- **Playwright blames a test for what another one did:** an error in `afterAll`, or a promise that an earlier test left behind. The failure is recorded, but no pass from the file that caused it.
- **An error outside Playwright's tests,** such as in `globalTeardown`, can come from any of them, so no pass of that run is recorded.
- **`test.only` in Playwright:** the plain command runs, because the other tests would be missing without a word.
- **What we don't know in Playwright,** the plain command runs: versions before 1.65 or from 2, shards, and flags such as `--grep`. Our reporter checks the version before any server or test starts, and Playwright before 1.63 already refuses the flag that adds it. With its coverage reporter, nothing is left out.
- **Skipped, to-do, or passed only after a retry:** not recorded, so the test runs. Go passes a test whose subtest was skipped, and Node's rerun file lists skipped tests as passed, so Déjà vu checks for both. In Playwright, a test with a skipped step isn't recorded either, nor one that fails as expected (`test.fail`), because it can fail for another reason. The same goes for `test.fails` in Vitest, which even counts a time limit as the expected failure.

## 5. HTTP API and tables

**Recommendation: five calls and five tables.**

- `POST /v1/runs` saves a run and its results.
- `GET /v1/results` returns the passes and failures for a tree, suite and environment.
- `DELETE /v1/branches/{name}` marks a branch as deleted. From GitHub, only the event `delete` may.
- `GET /v1/overview` shows the operator's dashboard the last day of every repository, and the failures that still block a commit. It has a token of its own (point 6).
- `GET /healthz` says whether the service is up.

Every answer says `Cache-Control: no-store`, so that no cache can hand out an old pass after a newer failure.

| Table | Holds |
| --- | --- |
| `repositories` | GitHub ID, name |
| `tokens` | Repository, hash, last used, revoked |
| `runs` | Repository, tree, commit, branch, suite, environment, run again on purpose or not, complete or not, time, branch deleted at |
| `tests` | Repository, suite, name, and the name's hash, because a name can be too long for an index |
| `results` | Run, test, outcome, title, milliseconds |

**Size:** one row per test: 543 for a full ADM run and 1,041 for clubhouse-cli. A full set for every workflow run last week in ADM, clubhouse-cli and task-tracker would be about 700,000 rows, or 65 MB. Postgres found 1,500 results among a million in 7 ms and saved them in 83 ms.

**Cleanup:** a small GitHub workflow reports each deleted branch. Its rows go a day later, so other branches with the same code can still use them. Everything goes after 30 days, in case a deletion was missed. This happens each time a run is saved, so it needs no timer. While nothing is saved, nothing is removed.

**One save at a time per repository.** The service locks the repository's row, so runs saved at once give the same result as one after the other. A save of the largest allowed size, about 97,000 results, takes 5 seconds here.

**Nothing waits forever:** Postgres stops a statement after 5 seconds, and the service gives up a silent connection after 7. The caller then gets 503. If the connection breaks at the very moment a run is committed, the caller gets 503 although the run may be saved. Sending the same run again is safe.

**The overview never holds up the rest.** One is made at a time, on one of the four workers, and any other request for one gets 503 at once. It is a single statement with the same five seconds. It looks for the few failures first and then whether a later rerun replaced them, instead of sorting every result as a lookup does.

Measured on 2026-12-26 with 3 million made-up results in 3,000 runs, 700,000 of them from the last week: an overview takes 0.2 seconds. While one caller asked for overviews without a pause, a lookup of 1,000 results took 24 ms instead of 13, and 77 at most. A save of 100 results took 8 ms instead of 7, and 75 at most. With five such callers the longest were 99 and 79 ms. So it needs no index of its own.

**When another Postgres takes over,** it can be read-only for a moment, and behind. A lookup there could miss a failure, so the service answers 503 to everything until it reaches a Postgres that can write. It checks this on every request, and gives up a connection after any error.

## 6. Access

**Recommendation: `https://dejavu.wylynko.dev`, with no secret stored in GitHub.**

- **GitHub Actions** uses the short-lived signed token GitHub gives each job (OIDC). The service checks its signature, expiry and audience, and that the repository's ID is on our list. Any GitHub repository can get a token for our address, so that list is what keeps others out.
- **A job saves results only under its own branch,** which the same token names: `head_ref` for a pull request, otherwise the branch in `ref`. For a tag there is none. Any other save gets 403, and the tests' own result still counts.
- **Only a job started by GitHub's `delete` event marks a branch as deleted.** The token doesn't say which branch was deleted, so the service can't check the name. At worst, a wrong name removes another branch's results a day later, and those tests run again.
- **What stays open: the tree and the commit come from the request.** For a pull request the token names the trial merge with main, not the branch's own commit, so the two can't simply be compared. A job could therefore still record a pass for code it didn't test, and results count for the same tree on any branch. So each project must make sure itself that main never uses a recorded pass.
- **Agents' workspaces** use one token per repository, which can read and write only that repository. They aren't tied to a branch, and can mark any branch as deleted. Nick uses the same kind from the command line. Tokens are created on the server, never over HTTP, and stored as hashes.
  - **A workspace gets its token by itself.** Without a login, and never on GitHub, `scripts/dejavu` runs the project's own `scripts/dejavu-token`, which prints the token. So agents have nothing to remember, and where the token is kept stays the project's business. A login that is already set wins, and an empty `DEJAVU_TOKEN` is none. So a missing token never means that every test runs: only `--no-skip` and the plain command do. The command has 30 seconds, nothing it prints is shown, and its output counts only if it is exactly one repository token.
- **The operator's dashboard** uses one token from the service's settings, `DEJAVU_OVERVIEW_TOKEN`. It opens the overview and nothing else, and no other login opens the overview. Without the setting, the overview doesn't exist. The host name and the scheme play no part in any login, so the dashboard can call the service directly on a private network. Without the proxy's header, all such callers count as one address for failed logins.
- **A stranger** can reach `/healthz`; everything else answers 401. Request sizes and failed logins are limited. Failed logins are counted by the address in a header that the proxy in front sets, so the service must not be reachable without that proxy. They are counted in memory, so there can be only one copy of the service. Flooding the service only makes CI run every test.
- **Memory, connections and slow callers**. The container has 512 MiB. Request bodies are read into memory, so all the bodies being read at one time share two budgets of 32 MiB each. One is for bodies whose GitHub login was already checked before they were read: its signature with a key the service already has, and its claims. That proves only that GitHub signed the login for this service. Whether the repository is on our list is known only after a worker asks Postgres. The other budget is for everything else, repository tokens included, since anyone can make one up in the right form. Each body counts as at least 64 KiB, so each budget holds at most 512 bodies, and a body without a length counts as 6 MiB. A body that doesn't fit gets 503 at once, before it is sent, and lookups go on. A body keeps its room until a worker has answered it, however long it waits. If it stops halfway, its room comes back 65 seconds after its headers, because by then Blood has surely ended it.
  - **A request must arrive within 60 seconds,** head and body together, with no pause over 10 seconds. An honest save of 5 MiB therefore needs about 90 KB/s on average. Connections waiting for their next request are dropped after 60 seconds.
  - **Up to 1,024 connections,** clearly more than the 300 unused ones the proxy may keep open. 1,000 waiting connections take almost no memory.
  - **Measured worst case for saves,** normal build: with both budgets full, about 1,000 connections, and four workers each saving 5 MiB, the whole process peaked at 176 MiB.
  - **Large answers take turns.** An answer to a lookup is made completely before its first byte is sent, and kept in pieces that are freed as they go. One over 4 MiB needs the only turn. The others over 64 KiB share 32 MiB, and one that doesn't fit takes a turn too. A lookup that waits holds only the head of its request: no body, worker or connection to Postgres. It gets a normal answer in the end, but `dejavu` stops waiting after five seconds and runs every test.
  - **A caller has 30 seconds to read an answer.** Then it is cut off without a last chunk, so the answer can't look complete, and the next one gets the turn. Several slow readers in a row can add up to 30 seconds each for other large lookups. Normal lookups don't wait for them.
  - **Measured worst case for lookups,** normal build: with the largest lookups on all four workers, slow readers, both budgets full, four of the largest saves and nearly 1,000 connections, the whole process peaked at 234 MiB.
  - **What the service expects in front of it:** an HTTP proxy that forwards a request only once its headers are complete, and a network policy that lets only that proxy reach the service. Headers that keep trickling in hold one of the 1,024 places for up to 60 seconds. Either budget can be used up, and the memory limit still holds. A stranger can fill the one for logins that aren't checked before the body, and anyone with their own GitHub repository can fill the other. Saves in that budget then get 503 for a while; lookups go on.
- **Pull requests from forks** normally can't get GitHub's token, so they run everything. Déjà vu must not be used in `pull_request_target` workflows.
- **A leaked agent token** shows one repository's test names, branches and commits, and could record false results there until revoked. Test output is never stored.
- **A leaked overview token** shows every repository's name and numbers, and the branches and names of the six latest failures. It can't save or change anything. To replace it, change the setting and restart the service.

## 7. When the service is down or slow

**Recommendation: one lookup, five seconds at most, no retry.** After any error, everything runs. Saving gets ten seconds, and failing to save is only a warning. Without an answer, the exit code comes only from the tests.

## 8. CLI or MCP first

**Recommendation: the CLI, called inside each project's own command.** People and agents keep typing `npm run ci` or `make test`. An MCP server can use the same API later.

- `dejavu run --suite unit -- go test ./...` goes where the project calls the framework itself, so it can add the framework's flags. With a stand-in for `dejavu`, this worked inside `make` or `npm run` for every row in point 1's table.
- **Without `dejavu` installed,** as for an outside contributor, the tests simply run, and the last line says that nothing was recorded. Each project commits `scripts/dejavu`, which calls the real tool if it exists, and otherwise runs the plain command. It also catches a broken tool (point 12). I tried that for each row too. **Without a token,** `dejavu` also just runs the tests. It never passes its token on to them.
- **What a suite runs** is in `dejavu.json` (point 3). The command after `--` is compared with it.
- A command it doesn't know, such as a linter, is recorded as one result, unless it couldn't start or was stopped (exit status 126 and up). Vulnerability audits stay outside it, because their answer changes without the code changing.
- `dejavu check --suites unit,lint` lets a job stop before installing anything. It takes the language version from `dejavu.json` and prints one word: `passed`, `run` or `failed`. Only `failed` has an exit status other than 0. When in doubt it says `run`.
- `dejavu run --no-skip` runs everything, for releases. Its results replace older ones, as with `--rerun`.
- `dejavu status` lists what passed, failed or is missing. To name missing Go or Rust tests it has to compile them. Node can't name its tests without running them, nor Vitest and Playwright without loading their files.
- **When the whole suite has passed,** `dejavu run` ends at once, without compiling.

The service and the command talk over the HTTP API. The "SDKs" are the small reporter files some frameworks need, each written in its framework's own language.

## 9. The first slice

**Recommendation: `go test` in clubhouse-cli as a small proof, then ADM directly after.**

- **clubhouse-cli** needs one framework, and tests are most of the wait: 320 of 391 s in a recent pull request. Compiling still takes about a minute when every test is skipped, unless `dejavu check` ends the job first.
- **ADM** is where the most time goes: its pull requests take 46 to 48 minutes. Its Node and Rust parts are prepared alongside the first slice. Its 35-minute cluster test runs on pull requests under `node --test`, so it is recorded and skipped like any other. When all of it has passed on that code, `dejavu check` skips setting up the cluster too.

The first slice is saving and looking up results, both logins, `dejavu run` for `go test`, the GitHub action and the rollout steps below. It works if a pull request whose commit already passed finishes in under two and a half minutes, even when main has moved. Vitest and Playwright come after ADM.

## 10. Existing work to reuse

**Recommendation: reuse the frameworks' own skipping, and build only the service and CLI.** I found nothing that shares exact per-test passes between machines for these frameworks. I tried Go's cache and only read about the others.

- **Go's own test cache** can be shared between machines through `GOCACHEPROG`, and even across commits. But it works per package and depends on the environment variables and file paths tests use. Between two checkouts of one clubhouse-cli commit, it reused 45 of 47 packages in the same folder (54 s), but only 16 with a folder and environment like a GitHub runner's (678 s). **So point 9 stays as it is.** An existing server, vearutop/gocacheprog, worked unchanged and could speed up main's runs later.
- **already-tested, testedtree** cover whole checks only. **teststamp** is per test, but only for pytest.
- **tiacore, trimtest** predict which tests a change affects, so they skip tests that never ran on this code.
- **Rerun in cargo-nextest and Node** is per test, but doesn't check that the code is the same. Déjà vu writes Node's file itself.

## 11. Language and toolchain

**Decided: the service and the command are written in Blood 0.0.20.** The reporters some frameworks need stay in each framework's own language. Blood is early pre-alpha: its cryptography and TLS are unaudited, and its ownership checker has known gaps. So the parts that must be right lean on something older:

- **GitHub's login:** OpenSSL's libcrypto, called over FFI, checks the RS256 signature. Only RS256 is accepted, whatever the token says. Blood code reads the token and compares its claims.
- **GitHub's keys** are read again when a login comes in and they are more than a day old, so a withdrawn key stops working. If that fails, the old ones stay in use.
- **Outgoing HTTPS:** both programs run `curl`, which checks certificates. The address and the token go to it on standard input, so they never show up in process arguments. Only `https://` addresses are accepted, except on the same machine.
- **Incoming HTTPS** ends in front of the service, which listens on `127.0.0.1` unless told otherwise. In the image it listens on every address.
- **Postgres's password login** is the exception: Blood's `pg` package does it with Blood's own SHA-256. The connection must stay on a private network.
- **The release is pinned** by version and checksum in `scripts/blood`, and Blood's packages by commit and hash in `package.lock`. Nothing upgrades by itself.
- **GitHub's logins last a few minutes** and tests can take longer, so the command asks GitHub for a new one before the lookup and again before saving.
- **Programs are prebuilt** for any x64 processor (`BLOOD_CPU=generic`), so other projects never compile Blood. They need glibc 2.36 or newer, whether built on Debian 12 or Ubuntu 24.04, so they don't run on Ubuntu 22.04. The service also needs OpenSSL 3.

## 12. The safety net

**`scripts/dejavu` doesn't trust the command.** An exit status of 0 can mean "the tests passed" or "the tool did nothing". So the command must also leave a verdict, and the script checks it.

The script makes a new, empty folder and names it in `DEJAVU_REPORT_DIR`. The last thing the command does is to write one line to the file `verdict` in it:

```
dejavu-verdict-1 passed exit=0 ran=3 skipped=2
```

The result counts only if all of this holds:

- There is exactly one line, in exactly this form. The number after `verdict` is the format's version.
- `exit` is the command's real exit status, and it is 0 for `passed` and something else for `failed`.
- A pass covers at least one test: `ran` and `skipped` aren't both 0. `ran` counts tests that ran, and `skipped` those left out because they had passed.

Otherwise, the script stops whatever is left and runs the plain test command, whose result counts. That covers a command that is missing, crashes, prints garbage or exits 0 without doing anything.

**Hanging:** tests can take an hour, so there is no limit on the whole run. The command writes the process ID of the tests, or of another program that can take long, to the file `child`. If it runs for 30 seconds while no such program is running, the script stops it and runs the plain command. While a run is being stopped, the script also stops what is named there, so the command never names its quick helpers, `git` and `mktemp`: that would lose passes or leave a folder behind. It does name slow ones, such as `cargo clean`. The script ignores 0, 1 and its own process ID in that file, because stopping those would stop the script itself or the whole machine.

**In another image** than the one `.dev-image` names, the script doesn't start the command at all (point 3).

**Stopping a run:** the script first stops the tests and leaves the file `interrupted`. The command then has 15 seconds to save what passed. The script exits with 130, whatever the command says.

**`dejavu check`** goes through the script too. Its answer counts only if it is exactly one of the three words, with the exit status that belongs to it. Otherwise the script answers `run`.

**The last line:** if nothing was recorded, the script says so after the tests, and why, because a line before them is easily missed. Some reasons only the command knows, such as files that aren't committed. Since 0.5.0 it leaves them in the file `not-recorded`, one line of at most 1,000 bytes. The script shows only printable ASCII of it, and a file in any other form changes nothing about the result. On GitHub the line is a notice, and another one says how many tests were left out and how many ran.

**Signals:** a shell without job control starts a program in the background with SIGINT and SIGQUIT ignored, and everything it starts inherits that. `dejavu` needs it, to save what passed after Ctrl-C. The tests must not have it, or one that stops its own program with SIGINT hangs, so both start them with `env --default-signal`. `dejavu` also gives them a process group of their own. Ctrl-C then reaches them only through the script, after it has left the file `interrupted`, so a test that fails because of it is never recorded.

**What the tests see:** the command and the script remove `DEJAVU_*` and GitHub's `ACTIONS_ID_TOKEN_*` from the tests' environment, so a test can't log in or write the verdict.

**What it can't catch:** a command that writes a believable but false verdict. The full run before each release is there for that.

## Rolling out to a project

This is how we adopt Déjà vu in our own projects. The product doesn't enforce it.

1. Run development and CI in the same image, pinned by digest in `.dev-image` (point 3).
2. Get the full suite passing in an agent's workspace. A test that fails only there would now block good pull requests.
3. Add the repository and a token for its agents, commit `scripts/dejavu` and a `dejavu.json` with its suites, and call the script inside the project's own test command. That command first makes again what Git ignores. Once the project uses `dejavu` 0.5.0, add `scripts/dejavu-token`, so that agents' runs are recorded without anything else (README, "Before a push"). Change the language version in `dejavu.json` together with the one CI installs.
4. Make pull request CI check out the branch's own commit, and run the same tests on main after each merge, without using recorded passes. clubhouse-cli runs no Go tests on main today.
5. Stop requiring pull requests to be up to date with main.
6. Release in batches, at most every 6 hours, unless production is broken for users.
7. Turn on automatic branch deletion, and add the workflow that reports deleted branches.

## Releases

**Decided: each batch gets one full test run, with nothing skipped, on the exact commit going live.** Merges never wait for main. The full run catches a test skipped by mistake, or one that passes only in a workspace. A batch goes live later by about 7 minutes for clubhouse-cli and 48 for ADM. If the run fails, the batch waits for a fix.

**Suggestion, not decided:** when users are affected, release an urgent fix at once and do the full run alongside.

## Not checked

- The action on a real pull request from a fork, and across separate runs. CI runs it with GitHub's real login, but against a service on the same machine.
- The deleted-branch workflow in our own repositories, because it only runs once it is on `main`. In public repositories that delete branches automatically, the same kind of workflow started 4 to 18 seconds after a merge. A merge that a workflow makes with its own `GITHUB_TOKEN` starts none, so those results go after 30 days.
- Go's shared cache on a real GitHub runner, or with `-race`.
- macOS, Windows, ARM, and the real Postgres cluster.
- Playwright with Firefox, WebKit or its own Chromium. The tests use the Chromium of the dev image.
- `test.only` in Vitest: a file with nothing else passes in a workspace, and is then skipped in CI, where Vitest refuses `only`.
- Whether clubhouse-cli's full tests pass in agents' workspaces. In mine, two of its 49 Go packages had one failing test each.
