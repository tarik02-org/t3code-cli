---
"@t3code-gateway/server": minor
---

link managed environments to each other. Give environments tags in the environments list: environments that share a tag are linked both ways at the tag's access (`read-only` for a new tag, changeable in the tag editor), the highest of several shared tags. Under an environment's **Links**, set a pair by hand to override what its tags give, including not linking it, or hand it back to the tags. The gateway links each pair at the target's public URL with a pairing code it mints there, links again before a link expires, after the other environment's slug changes, or when it expires; unlinks when a pair is turned off, its tag removed, or the other environment removed; and retries environments that are down every 15 minutes.
