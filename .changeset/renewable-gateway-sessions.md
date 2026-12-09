---
"@t3code-gateway/server": minor
---

T3 Code web keeps environments added through the gateway: adding one opens T3 Code's own pairing page, so T3 Code holds a DPoP session it renews instead of a bearer token that expires. Environment routes now pass the public host to the environment, which DPoP needs. The Web column shows whether an install renews or expires; click "Expires" to pair it again.
