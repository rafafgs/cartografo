### t2199 (integrating, unverified)

- properties.data of job.blocked.schema.json now holds an allOf list of if/then entries, one per block code that types its data. A ticket that adds a bare if/then for another code either conflicts with this list or replaces it.
  - symptom: A merge conflict in job.blocked.schema.json where one side has a bare "if"/"then" and the other has "allOf". Or a schemas.test.mjs assertion on properties.data.if finds nothing.
  - avoid: Add a new code's condition as one more allOf entry, and have its test look up its entry inside allOf by code const.
  - applies to: specs/events/schemas/job.blocked.schema.json, specs/events/tests/schemas.test.mjs, typing block_data keys for a block code
