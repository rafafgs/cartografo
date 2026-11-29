### t1541 (developing, unverified)

- A timed-out tree that holds only git-ignored files (node_modules, build output, a local .env) reads clean to `git status --porcelain` and is now removed, as completed trees already are.
- The runner tests' resolvePins from @cartografo/test-support takes (baseUrl, token, document); core's test/support.ts has a different resolvePins and resolvePinsOver.
- The full `npm test` ran past the 10-minute tool limit at load average about 100. Running it detached into a log and polling worked; it ended EXIT 0 with every group at fail 0. After that run only comment line wrapping in job.ts changed; typecheck, lint, build and the cap tests were run again.
