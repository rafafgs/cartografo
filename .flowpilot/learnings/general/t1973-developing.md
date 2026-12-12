### t1973 (developing, unverified)

- C12 cannot be listed in KitOptions.skip (runConformanceKit throws), and it runs one extra fake-engine session after C11. Any harness that wraps an adapter and runs the kit must forward auditToolSurface and pass noModelSession (or a real closedBy). Any harness that publishes per-session pids from the sidecar sees C12's session too.
  - symptom: A new or wrapped adapter fails 'C12: ... auditToolSurface is not implemented' for a reason unrelated to the case under test. Or a pid side channel is overwritten by C12's already-exited session, and the reaping check passes vacuously.
  - avoid: Forward auditToolSurface in wrappers, state noModelSession for engines that run no model, and make side channels first-write-wins.
  - applies to: packages/runner/src/engine/conformance-kit.ts, packages/runner/test/fixtures/conformance-kit-non-killing-adapter.ts, any new EngineAdapter
