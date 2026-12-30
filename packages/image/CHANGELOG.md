# @contentmap/image

## 2.0.0

### Patch Changes

- Updated dependencies [2c8b336]
- Updated dependencies [349ca5e]
- Updated dependencies [282db1f]
- Updated dependencies [130373c]
- Updated dependencies [3453bbf]
- Updated dependencies [c19624d]
- Updated dependencies [babbe59]
- Updated dependencies [1446afb]
- Updated dependencies [b6aa445]
- Updated dependencies [ddbfd2b]
- Updated dependencies [5cc9a8c]
- Updated dependencies [bbb7357]
- Updated dependencies [4cc04a6]
- Updated dependencies [03c55c1]
- Updated dependencies [a8ff1c7]
- Updated dependencies [66acb0b]
- Updated dependencies [2298c78]
- Updated dependencies [a1849f3]
- Updated dependencies [a031693]
- Updated dependencies [ff58189]
- Updated dependencies [ac1349c]
- Updated dependencies [29a30a4]
- Updated dependencies [aa106e9]
- Updated dependencies [eb80424]
- Updated dependencies [f02b32a]
- Updated dependencies [7aa6134]
- Updated dependencies [d238974]
- Updated dependencies [5bd161f]
- Updated dependencies [2c8b336]
- Updated dependencies [95b57ef]
- Updated dependencies [265ca3e]
- Updated dependencies [6733d19]
- Updated dependencies [5195b2a]
- Updated dependencies [7cde878]
- Updated dependencies [c4150de]
- Updated dependencies [a10c1c4]
- Updated dependencies [ba02990]
- Updated dependencies [0679347]
- Updated dependencies [eb80424]
- Updated dependencies [08f5f7d]
- Updated dependencies [a46af90]
- Updated dependencies [2187c1e]
- Updated dependencies [810be07]
  - contentmap@2.0.0

## 1.6.0

### Patch Changes

- be02807: - **image:** a photo with an EXIF rotation gets the width, height and placeholder a browser shows, instead of its sides swapped.
  - **markdown:** heading ids no longer depend on which page finished first when an extension is async, and an extension's own heading renderer is used.
  - **markdown, unified:** options changed between two `ctx.markdown({ renderer })` calls are noticed.
  - **shiki:** a fence's language matches in any case (` ```JSON `), and ` ```ansi ` is rendered.
- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
- Updated dependencies [be02807]
  - contentmap@1.6.0

## 1.5.0

### Patch Changes

- Updated dependencies [c05751f]
- Updated dependencies [a47177b]
  - contentmap@1.5.0

## 1.4.2

### Patch Changes

- Updated dependencies
  - contentmap@1.4.2

## 1.4.1

### Patch Changes

- 1c6b5b2: Requires the patched versions of its image libraries, so an install can no longer resolve to a vulnerable one:

  - `image-size` `^2.0.3`. Earlier versions loop forever on a crafted ICNS, JXL or HEIF file ([GHSA-w3rx-r6r6-pgpr](https://github.com/advisories/GHSA-w3rx-r6r6-pgpr), [GHSA-5p2g-fcmc-qvqq](https://github.com/advisories/GHSA-5p2g-fcmc-qvqq)), which would hang a build that measures one.
  - `sharp` `>=0.35.5`, the optional processor. Earlier versions bundle libvips, libheif and librsvg with known vulnerabilities ([GHSA-f88m-g3jw-g9cj](https://github.com/advisories/GHSA-f88m-g3jw-g9cj), [GHSA-rgj7-g3m4-5g8c](https://github.com/advisories/GHSA-rgj7-g3m4-5g8c), [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w)).

- Updated dependencies [1c6b5b2]
  - contentmap@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [77d3362]
  - contentmap@1.4.0

## 1.3.0

### Patch Changes

- f378299: An out-of-range `sampleSize` is refused when the config loads, instead of silently dropping every placeholder.

  thumbhash takes at most 100x100, and its error landed in the catch that keeps undecodable images building. So `image({ sampleSize: 200 })` built every image without a placeholder and said nothing. `image()` now throws a RangeError unless `sampleSize` is a whole number from 1 to 100.

  **Behaviour change:** a config with an invalid `sampleSize` now fails to load.

  The README no longer says to install sharp. sharp is an optional dependency, installed by default, and the README now names the two cases where it is missing (`--omit=optional`, or no prebuilt binary). Its example URL matches the defaults (`/_content/cover-a1b2c3d4.png`), and it says an image field's placeholder is carried in the index unless the field is `heavy`.

- ed3e42e: Packages no longer ship sourcemaps, which were most of what they published. `contentmap` goes from 634.6 KB to 253.2 KB unpacked and `@contentmap/migrate` from 288.8 KB to 105.1 KB. The declaration maps pointed at `src/`, which was never published, so they could not resolve. The JavaScript in `dist/` is unminified ESM, so a stack trace into it stays readable without a map.

  Every package now names its author, Satvik Jagannath, in `package.json`, and the root `package.json` points at the right repository.

- Updated dependencies [6a6d738]
- Updated dependencies [14b0ece]
- Updated dependencies [ed3e42e]
- Updated dependencies [d0f19a5]
- Updated dependencies [f0f51d2]
  - contentmap@1.3.0

## 1.2.1

### Patch Changes

- Updated dependencies [a65f7b6]
  - contentmap@1.2.1

## 1.2.0

### Patch Changes

- Updated dependencies [276cd18]
  - contentmap@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies [07dce53]
- Updated dependencies [375b075]
- Updated dependencies [3e5a180]
- Updated dependencies [07dce53]
- Updated dependencies [abd668a]
  - contentmap@1.1.0

## 1.0.1

### Patch Changes

- Updated dependencies
  - contentmap@1.0.1

## 1.0.0

### Patch Changes

- Updated dependencies
  - contentmap@1.0.0

## 0.5.2

### Patch Changes

- Updated dependencies
  - contentmap@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies
  - contentmap@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies
  - contentmap@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies
  - contentmap@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies
  - contentmap@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies
  - contentmap@0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies
  - contentmap@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies
  - contentmap@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies
  - contentmap@0.1.1

## 0.1.0

### Patch Changes

- Updated dependencies [feb9236]
  - contentmap@0.1.0
