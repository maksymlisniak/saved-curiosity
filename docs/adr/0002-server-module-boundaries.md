# Each server module owns its data and its external calls

**Context.** Modules wrote each other's tables and called Workers AI and Firecrawl directly. The conditions that make a background job safe (owner, status, lease, due time) were spread over routes, services and helpers, so a change in one place could break a rule in another.

**Decision.** Each module in `src/server` has one responsibility. When a module exists, its functionality is used, never bypassed or repeated. The modules and the direction of their imports are listed in [ARCHITECTURE.md](../../ARCHITECTURE.md#server-modules).

- A table is written only by the module that owns it. `links/`, `scraping/` and `enrichment/` keep their queries in `repository.ts`. A method says what happens, such as `claim`, and contains every condition that makes it safe.
- When one transaction spans two modules, each table's owner builds its statement and the coordinator passes it on.
- Queries use Drizzle's query builder and pass through `withD1Errors`, because Drizzle's own errors quote the bound values. `sql` is for a part the builder lacks. Only the dashboard, which reads and never writes, prepares SQL text.
- `providers/` makes every call to Workers AI and Firecrawl. Other modules import only its `index.ts`.

**Allowed reads across tables.** Writes have no exceptions. These reads stay one query, because splitting them would change paging, cost or atomicity:

1. The list in `links/repository.ts` joins scrape status, enrichment and tags.
2. Job queries check the owner through `ownedBy` and join `links` for the user ID and age.
3. `enrichment/` creates its job from the completed scrape in one `INSERT … SELECT`.
4. `admin/repository.ts` reads every table.

**Reasons.** A safety condition has one place, where it can be tested. Changing a provider or model does not touch job code. The cost is more files, and statements passed between modules for shared transactions. We chose this over one shared repository because the scrape and enrichment jobs look alike but differ in detail.

**Enforcement.** `bun run lint` checks imports, table writes and query style; the rules are in `eslint.config.js`. Type-only imports and tests are exempt. A new table needs an owner in that file, and a new path alias needs a check of the import patterns.

A clean lint run is not proof. Lint compares names: it does not see a table under another name, a query kept in a variable, SQL text (including `exec`), or a missing `withD1Errors`. It checks the import direction between modules, but not direct calls to Workers AI, Firecrawl, R2 or a queue from the wrong module, nor an import of another module's repository instead of its entry point. Review still has to check these.
