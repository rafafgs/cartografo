### t2830 (developing, unverified)

- The test helper resolvePinsOver rewrites the document's skill pins in place and registers the fixture skills in project 1 unless the caller adds project_id to both its get and its post.
  - symptom: Reusing one resolved document for a second project adds another '-fixture' suffix to each pin, so the two projects get different version ids; a job in a project with no skills of its own is refused.
  - avoid: Read a fresh copy of the document for each project and pass project_id in both callbacks, as packages/core/test/job-hooks-project-scope.test.ts does.
  - applies to: packages/core/test/*project*, tests that register one graph in several projects
