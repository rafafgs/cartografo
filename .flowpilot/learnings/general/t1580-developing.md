### t1580 (developing, unverified)

- V8's JSON.parse message includes a snippet of the source text, newlines and all, as well as '(line N column M)'. describeLastObjectBlock collapses whitespace and cuts the message at 300 characters, so error stays on one line.
- Behaviour change, as the ticket intended: a two-exit gate whose block does not parse used to raise a routing question and now retries the node, with no question.
- dispatch.ts grew from 744 to 752 lines and stays under its existing recorded exception in file-size-budget.test.ts; I added no new exception. report.ts is 553 lines.
- close-after-failure.ts still says its own compensating closure is 'failed with no failure_kind'. That remains true for that closure, so I left it alone.
