# Managed inference budget

The gateway holds the requested output-token allowance before dispatch. Once a
definitive terminal reply supplies valid usage, the gateway charges the reported
output tokens instead. This includes a documented output-limit or content-filter
stop: accounting for tokens does not publish its partial reply or run tools.
Missing usage, interrupted delivery, and ambiguous provider failures retain
the full hold. A locally denied request that never went
upstream releases its output hold but still counts toward the call limits.

On streaming Responses routes, settlement uses one complete SSE terminal
event, not an arbitrary `data:` line or a stream-closing marker. Oversized replies
that cannot be checked are distinct from input or output-token limits. On Gemini's
Chat Completions route, reasoning counts toward output; the reported total
distinguishes separate from already-included reasoning tokens. Inconsistent
usage leaves the hold in place, without discarding the reply.

Admission and usage reporting use the same calculation. In the existing budget
response, `outputReserved` is the amount counting against the output ceiling:
settled usage plus outstanding holds. The ledger retains the original
reservation as audit data. The accounting works on existing ledger rows
without a migration, quota reset, or budget increase.

A quota rejection reports `INFERENCE_BUDGET_LIMIT` before any provider call and
does not advertise a retry. Payload-free diagnostics distinguish limits on turn
calls, space calls, user/model calls, and user/model output tokens. Request
validation also classifies malformed input, authorization, history, and local
runtime setup errors without logging message contents or keys.
