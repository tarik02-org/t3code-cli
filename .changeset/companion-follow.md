---
"t3code-cli": minor
---

add `t3cli companion run`: an MCP daemon whose `follow` and `yield` tools tell a thread when threads it follows end their turn or wait on a question or approval: `yield` returns structured notices (done, failed, interrupted, asks with the open question), batched, with guidance to answer questions through `t3_pending_request`, and a thread outside `yield` gets one static wake message telling it to call `yield`; follows survive restarts and span stored environments
