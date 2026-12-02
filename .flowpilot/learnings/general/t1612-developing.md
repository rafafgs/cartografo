### t1612 (developing, unverified)

- tests/refinement-overlay.test.mjs matches the heading and the five item lines of .flowpilot/overlays/refinement.md as whole lines, so re-wrapping or rewording them fails the root test group. A later change to the checklist has to update the overlay and the test together.
- The full npm test did not finish within one 10-minute foreground call on this host. Running it detached into a log and polling for an EXIT line within the same turn worked.
