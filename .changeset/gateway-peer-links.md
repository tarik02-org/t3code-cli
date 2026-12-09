---
"@t3code-gateway/server": minor
---

link managed environments to each other: turn a pair on under an environment's **Links** and the gateway links it to the other at its public URL, with a pairing code it mints there, at the access chosen. The gateway links again before a link expires, after the other environment's slug changes, or when it expires; unlinks when the pair is turned off or the other environment removed; and retries environments that are down every 15 minutes.
