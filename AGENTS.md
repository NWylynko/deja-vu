# AGENTS.md

Keep this file up to date.

Déjà vu remembers which tests passed or failed on which code, so CI doesn't run them again. It will be a small HTTP service on Postgres and a command, `dejavu`. Neither exists yet. When in doubt, a test runs: never count a doubtful result as a pass.

**Everything here is public:** files, commits, branches, pull requests, comments and CI logs. Never include secrets, private keys, addresses inside a private network, or anything about private projects. Use made-up names such as `example.com/shop` in examples.

## Where things are

- `docs/design.md`: what we are building and why.
- `contract/openapi.yaml`: the HTTP API and its rules. The service and the command must both follow it.
- `contract/cases/`: test cases for any service that claims to follow it. `contract/README.md` explains the format.
- `contract/check.js`: checks the contract and the cases. It is only a check, and says nothing about the language of the service or the command.

Change the contract and its cases together, and before the code that relies on them.

## Checks

With Node 24:

```sh
cd contract && npm ci && npm run check
```

Three checks run on every pull request. Don't rename their jobs, because `main` can require them by name.

- **`contract`:** the command above.
- **`gitleaks`:** looks for secrets in the full history. If it finds a real one, tell the maintainer, who replaces it; deleting it in a later commit doesn't help. Never repeat the value anywhere.
- **`workflows-reviewed`:** fails when a pull request changes `.github/workflows/` without the `workflows-reviewed` label. The maintainer reads the change and adds the label, which starts the check again. Agents never label their own pull request. The label stays after later pushes, so remove it if the workflows change again.

## CI rules

Anyone can open a pull request, so treat each one as untrusted.

- Pin every action to a full commit SHA, with its version in a comment.
- Give workflows `contents: read` and nothing more unless a job needs it. Check out with `persist-credentials: false`.
- Never use `pull_request_target`, and never give a pull request job a secret.

Work on a branch and open a pull request. `main` is protected.
