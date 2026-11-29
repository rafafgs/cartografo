### t1534 (developing, unverified)

- In multi-project mode a successful per-turn registerRunner also counts as accepting `serves`, so a failed declareServes is retried by it only until the next refresh lands. A test that wants to see declareServes retried has only the startup send and the pre-first-pass send, unless the value changes again.
- The red run had AT7 (a retired runner stays retired after a heartbeat) passing before implementation, as expected: it pins existing behaviour. The other new tests failed for missing behaviour.
- `ControlPlaneClient.declareServes` goes through `registerRunner`, so it is the same POST /v1/runners. A fake client in a test has to provide both methods.
- Running core's migrate and startup suites together with others takes about 2 minutes, past the default 120s foreground timeout. Run `npm test` with output to a file and poll it.
