# status.json conformance cases

One folder per case, the same rules for every catalog that writes or reads `status.json` (oar.status.v1): this repository's `tools/status.ts`, and AppToDate's `apptodatectl catalog sign` for own catalogs. `tools/status.test.ts` runs them here.

Each folder has:

- `case.json`: `description`, `recipes` (the recipe ids of the catalog), the head of the build (`catalog`, `sequence`, `generated_at`), optionally `issues_url`, and for a case that must be refused `error`, a piece of text the refusal must contain.
- `withheld/<id>.yaml` and `deprecated/<id>.yaml`: the decisions, in the formats of [docs/reference.md](../../docs/reference.md#when-one-version-is-withheld).
- `previous.json` (optional): the `status.json` published before, already trusted (its signature checked).
- `expected.json`: the `status.json` that must come out, compared as JSON (key order does not matter). Absent when `error` is set: then nothing may be written.

The texts of `error` are this repository's own; another tool may word its refusal otherwise, but must refuse exactly these cases and accept the others.
