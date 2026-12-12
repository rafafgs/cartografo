### t1970 (developing, unverified)

- A test that starts a session which is refused or fails before it ever ends, using a helper whose end promise carries a deadline timer, leaves that promise pending.
  - symptom: The whole test file fails in the full run with 'generated asynchronous activity after the test ended' roughly 15s later, while the file passes alone.
  - avoid: For a session that will never end, pass a plain no-op listener instead of a deadline-bearing one.
  - applies to: packages/runner/test/engine/*.test.ts, tests of refused or failed session starts
