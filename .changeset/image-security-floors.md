---
'@contentmap/image': patch
---

Requires the patched versions of its image libraries, so an install can no longer resolve to a vulnerable one:

- `image-size` `^2.0.3`. Earlier versions loop forever on a crafted ICNS, JXL or HEIF file ([GHSA-w3rx-r6r6-pgpr](https://github.com/advisories/GHSA-w3rx-r6r6-pgpr), [GHSA-5p2g-fcmc-qvqq](https://github.com/advisories/GHSA-5p2g-fcmc-qvqq)), which would hang a build that measures one.
- `sharp` `>=0.35.5`, the optional processor. Earlier versions bundle libvips, libheif and librsvg with known vulnerabilities ([GHSA-f88m-g3jw-g9cj](https://github.com/advisories/GHSA-f88m-g3jw-g9cj), [GHSA-rgj7-g3m4-5g8c](https://github.com/advisories/GHSA-rgj7-g3m4-5g8c), [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w)).
