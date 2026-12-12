### t1974 (developing, unverified)

- Adding a migration breaks four pins of the migration count in three test files, and one of them (t1282 AT30) regex-matches the other two files' source text.
  - symptom: npm test fails in the core group with '42 !== 41' in migrate.test.ts (t235, t491 AT7), startup.test.ts AT9 and session-capability.test.ts t1282 AT30, while the new feature's own tests pass.
  - avoid: When adding migration N, bump the count in migrate.test.ts (two assertions), startup.test.ts (migrationsApplied) and session-capability.test.ts (AT30 regexes, title and count) in the same commit. Use perl, not BSD sed, for a word-boundary replace on macOS.
  - applies to: packages/core/migrations, packages/core/test/migrate.test.ts, packages/core/test/startup.test.ts, packages/core/test/session-capability.test.ts
