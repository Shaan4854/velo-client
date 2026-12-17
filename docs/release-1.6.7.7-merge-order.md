# Before 1.6.7.7 or anything built on it reaches `main`

`release/1.6.7.7` merges the client branch onto `fix/app-zip-tag-alias` (5be2e72d). To settle five
conflicts it took **the alias branch's `workers-backend/`** (`src/index.ts`, `src/registry.ts`), because
the client branch was behind `main` by the whole wallet/store/admin feature.

That worker is **older than what production runs**. Production is on `fix/worker-review-hardening`
(bd24b2a), which carries:

- the delta nudges (the socket sends only what changed, capped at 200 users before falling back to a read),
- the online cache fix,
- the degraded mode that answers 200 with `database:"refused"` instead of throwing,
- the local-only test guard that stops a suite or proof from touching a deployed Worker.

If the worker from `main` is ever deployed after this merge without that branch on top, all four of
those silently regress.

**Merge order for the next person:**

1. `fix/worker-review-hardening` (bd24b2a) into `main` first, and confirm `main`'s worker is the newer one.
2. Then `release/1.6.7.7` on top, re-resolving the worker files in favour of the hardening branch.
3. Then the tag, and only then a deploy.

Nothing on this branch was deployed, tagged or published.
