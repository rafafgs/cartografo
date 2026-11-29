### t1541 (developing, unverified)

- Two doc comments outside the touched files still describe the old behaviour: packages/core/src/domain/graph.ts on max_consecutive_failures (says the check reads it when a session closes `failed`) and WorktreeManager.release in packages/runner/src/dispatch/session-worktree.ts (says a session that did not end well keeps its directory).
