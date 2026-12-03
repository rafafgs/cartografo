### t1623 (developing, unverified)

- The real PowerShell creation-time command has never been executed: AT9 skips off Windows and CI is ubuntu-only. If it is wrong on a real host the failure is closed (start refused with the manual-check text), so a reused pid would still block there.
- Because the two-round limit is kept (FR8), if the lock changes during round 1 and the new content is then judged orphaned or dead in round 2, it is removed and acquireLock throws 'is being recreated by another process'; the next start takes it over. No test covers this path.
- sameOwner compares `since` through JSON.stringify: a plain === would never match a non-string object `since`, so a dead pid with one could no longer be taken over.
- The setup command was not rerun: node_modules was already present in the checkout and build, tests, lint and typecheck ran against it.
- The full npm test finished within one 10-minute call here (load average about 3), run detached into a log and polled.
