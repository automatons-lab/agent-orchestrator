---
"@aoagents/ao-plugin-agent-codex": patch
---

Read each Codex rollout's working directory once, a whole rollout again only after it has changed, and list the rollouts once for the lookups of one refresh. A finished session without a thread id made every dashboard refresh open all the rollouts, and the refreshes piled up until the dashboard ran out of memory.
