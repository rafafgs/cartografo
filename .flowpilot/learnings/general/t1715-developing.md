### t1715 (developing, unverified)

- A transition on a job whose graph version resolves is now accepted only along a declared edge, and never for a cancelled job.
  - symptom: A test or script that moves a versioned job to an arbitrary node, or back along an edge, gets 409 transition_not_an_edge.
  - avoid: Declare the edge in the fixture graph (the minimal example has only redigir -> revisar), or create the job with no graph_version_id when the graph does not matter.
  - applies to: packages/core/test, anything calling POST /v1/jobs/:id/transitions
- mutate() in repositories/job.ts calls build() before it validates the event payload.
  - symptom: A state guard added inside build() answers a malformed body with its own refusal (a 409) instead of 400 validation_failed.
  - avoid: Call requireValidData on the payload at the top of the guard, as requireOpenEdge does.
  - applies to: packages/core/src/repositories/job.ts
