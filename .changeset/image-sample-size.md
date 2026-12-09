---
'@contentmap/image': patch
---

An out-of-range `sampleSize` is refused when the config loads, instead of silently dropping every placeholder.

thumbhash takes at most 100x100, and its error landed in the catch that keeps undecodable images building. So `image({ sampleSize: 200 })` built every image without a placeholder and said nothing. `image()` now throws a RangeError unless `sampleSize` is a whole number from 1 to 100.

**Behaviour change:** a config with an invalid `sampleSize` now fails to load.

The README no longer says to install sharp. sharp is an optional dependency, installed by default, and the README now names the two cases where it is missing (`--omit=optional`, or no prebuilt binary). Its example URL matches the defaults (`/_content/cover-a1b2c3d4.png`), and it says an image field's placeholder is carried in the index unless the field is `heavy`.
