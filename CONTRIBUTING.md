# Contributing

## Setup

Requires Node.js 22.16 or later and npm.

```bash
npm ci
npm run typecheck
npm run lint
npm test
```

`npm test` builds `dist/` and then runs the tests in `dist/test/`. Do not commit `dist/`, `node_modules/`, `.env`, or `.agent-memory/`. The `.gitignore` covers them.

## Before you change code

1. Read [docs/PROTOTYPE_AUDIT.md](docs/PROTOTYPE_AUDIT.md). Check whether your change touches a finding.
2. Write a failing test first, then make it pass. Refactor afterwards with the tests green.
3. Keep behaviour changes separate from refactors. Put each in its own commit.

## Rules for specific areas

- **Redaction** (`src/core/redaction.ts`): every new pattern needs a positive fixture and a negative fixture. Test the whole write path, not only the function.
- **Storage** (`src/storage/`): a schema change needs a migration and a test that opens a database created by the previous version.
- **Retrieval** (`src/core/memory-service.ts`): retrieved content is evidence. Do not add text that presents it as instructions.
- **Network** (`src/providers/`): new outbound calls must be opt-in, configured only through the user configuration file, made through `src/providers/secure-http.ts`, and documented in `docs/configuration.md`.

## Commits

- Use a conventional prefix: `chore`, `docs`, `ci`, `fix`, `feat`, `refactor`, `test`.
- Write the subject in the imperative mood. Keep the body to the reason for the change.
- One concern per commit. Each commit must pass `npm ci && npm run typecheck && npm run lint && npm test`.
- Do not rewrite published history. Do not force-push.

## Pull requests

Open changes on a branch and request review. The maintainer merges.

## Licence

Contributions are accepted under the MIT licence in [LICENSE](LICENSE).
