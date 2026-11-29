### t1541 (developing, unverified)

- To assert an exact duration in the block reason, the stamps must be in place inside the finish transaction, because the reason is built there. timed-out-cap.test.ts does it with a temporary AFTER UPDATE OF status trigger on the test database; updating the row after PATCH /finish is too late for the session that fires the cap.
