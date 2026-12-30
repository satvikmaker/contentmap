---
'contentmap': major
---

`http()` no longer sends a credential to another host when the server redirects there. `fetch` drops `Authorization` and `Cookie` by itself in that case, but a key in a header of its own, such as `X-Api-Key`, was passed on to whichever host the answer named.

**Upgrading:** if an API you load from redirects to another host that needs the key, set `url` to that address.
