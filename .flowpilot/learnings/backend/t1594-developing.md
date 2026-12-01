### t1594 (developing, unverified)

- partition-guard.test.ts (t414) flags any SQL on a partitioned table with no project predicate, the UPDATE in a new repository function included. applyProposal's identical UPDATE is on its allowlist. reactivateVersion got `project_id = ?` in its WHERE rather than a new allowlist entry.
