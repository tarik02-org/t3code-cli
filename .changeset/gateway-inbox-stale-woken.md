---
"@t3code-gateway/server": patch
---

Allow new or coalesced pending companion inbox notices to wake a recipient thread again once a previous wake's turn completes (or after a 2-minute in-flight grace window), so a single undrained `woken` notice can no longer block all subsequent wakes indefinitely.
