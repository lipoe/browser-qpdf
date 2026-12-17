# Changelog

## 0.5.0 (unreleased)

Additive to 0.4.0: every existing field and method keeps its type and value.
Widens the package from image streams to reducing a PDF to the content a task
needs. The PDF knowledge (operator categories, clipping, inline images, which
keys make up a document part) stays inside; the API names intents.

### Added
- `PdfDocument.filterContent({ preset }): Result<ContentFilterReport>`: rewrites
  the content streams of every page and of the form XObjects they draw (each
  once) through qpdf's token filter, keeping the operator categories of a
  preset (ISO 32000-1, Table 51). Preset `'text'`: text objects, text state,
  positioning and showing, graphics state, colour, marked content,
  compatibility; clipping paths (as `W n`); `Do` of form XObjects. Painted
  paths, images, inline images and shadings are removed. Exported types
  `ContentFilterPreset`, `ContentFilterOptions`, `ContentFilterReport`.
- `PdfDocument.removeUnreferencedResources(): Result<void>`: qpdf's
  `removeUnreferencedResources` (fonts and XObjects), after pushing inherited
  resources to the pages.
- `PdfDocument.removeDocumentParts(parts): Result<void>`: removes editor data
  (`/PieceInfo`), thumbnails, XMP metadata, logical structure and embedded
  files. Exported type `DocumentPart`.
- `writePdf` takes qpdf's `QPDFWriter` settings by name: `compressStreams`
  (`setCompressStreams`) and `objectStreams` (`setObjectStreamMode`:
  `'preserve'`, `'disable'`, `'generate'`), next to `preserveEncryption`. An
  option left out keeps qpdf's default. Exported type `ObjectStreamMode`.
- `QpdfImageStreams.loadPdf(data, { password })`: one load with qpdf's
  password option. Exported type `LoadOptions`.
- `PdfDocument.getStreamData(objId, generation, { decodeLevel })`:
  `QPDFObjectHandle::getStreamData` at a qpdf decode level (`'generalized'`,
  `'specialized'`, `'all'`; default `'generalized'`) for any stream. qpdf's
  level `none` is not offered: `getStreamData` fails there for every stream;
  `getRawStreamData` returns the stored bytes. Exported types `DecodeLevel`,
  `StreamDataOptions`.
- `PdfDocument.getRawStreamData(objId, generation)`:
  `QPDFObjectHandle::getRawStreamData`.
- Exported type `ImagesOptions` (the options of `getImages`, unchanged).

### Deprecated (frozen, unchanged behaviour)
- `loadPdfWithPassword(data, password)`: same as `loadPdf(data, { password })`.
- `getImageStreamData(objId, generation)`: same as
  `getStreamData(objId, generation, { decodeLevel: 'all' })`.
- `getRawImageStreamData(objId, generation)`: same as
  `getRawStreamData(objId, generation)`.

Each only delegates to its replacement; none has a wrapper method of its own.

### Options at the wrapper boundary
- Settings cross into the C++ wrapper as one options object per call, named as
  in qpdf, with exactly the keys the caller set. No positional flags, no
  placeholder values (`replaceImageStream` metadata used to send `0` and `''`
  for "keep"), no defaults filled in on the way. The wrapper rejects unknown
  keys and values (`invalid_argument`), also when the TypeScript layer is
  bypassed.
- `test/unit/wrapper-boundary.test.ts` enforces it: parameter types of the
  public API, of `RawWrapper` and of the bound C++ methods (the list of part
  names of `removeDocumentParts` is the one named exception); the same keys
  and allowed values in TypeScript (`src/options.ts`) and C++; pass-through of
  exactly the set keys (property test); the deprecated methods frozen (list,
  signatures, bodies, delegation, same results); names as in qpdf (the option
  keys are a frozen list, and each `writePdf` key goes to the `QPDFWriter`
  setter it names). The real binary is checked in
  `test/integration/wrapper-boundary.test.ts`.

### Contract of `filterContent`
- All streams or none: `INVALID_INPUT` and the document unchanged when the
  content cannot be read reliably (a bad token, anything qpdf warns about
  while parsing it, a form that draws itself), as `getImagePaints` does, or
  when the preset is unknown.
- Kept tokens are written as in the source, one operator per line.
- Fonts, Type 3 glyph procedures, tiling patterns and annotation appearances
  are not touched, also where they use a form that a page draws: the page
  then draws a filtered copy.
- A form is filtered once for all pages that draw it; a form without
  `/Resources` (its names resolve in the page's), or one that draws such a
  form, gets a copy per page where the result differs. Every stream is
  filtered after the forms it draws, whichever path reaches them first.

### Measured
- On three synthetic sewing pattern PDFs (instructions with photos 53 MB, A0
  vector sheet 6.8 MB, A4 sheet of 30 tiles drawing one form 4.5 MB) the
  reduced PDFs are 79, 41 and 48 KB, and a PDFBox-based text reader extracts
  the identical words (text, page, position, size, rotation) from original
  and reduced file. Reducing takes 1.2 to 1.8 s in Node (WASM, `-Os`).

### Known limitations
- `removeUnreferencedResources` removes fonts and XObjects only (qpdf's
  scope); unused shadings and patterns stay.
- Text that only a tiling pattern or an annotation appearance shows is kept as
  it is (not filtered, not removed).

## 0.4.0 (unreleased)

Additive to 0.3.1: every existing field and method keeps its type and value.
Closes the limitation 0.3.1 names ("painted images per page are not reported
yet").

### Added
- `PdfDocument.getImagePaints(pageIndex): Result<ImagePaint[]>`: where a page
  paints image XObjects, in paint order, as `{ ref, matrix }` with the current
  transformation matrix at each `Do`. Follows `q`/`Q`/`cm` through the page's
  content streams and nested form XObjects (their `/Matrix`; a form without
  `/Resources` uses the page's). No image is decoded. Exported type
  `ImagePaint`.
- `PageInfo.userUnit`: `/UserUnit`, `1` when absent, `null` when not a positive
  number. Needed to turn a paint matrix into a physical size.

### Contract of `getImagePaints`
- All paints of the page or an error, never some of them. `INVALID_INPUT` when
  the page index is out of range and when the content cannot be read reliably:
  undecodable content, anything qpdf's content parser recovers from with a
  warning, a `cm` without exactly six numbers, a form XObject that draws
  itself or has a malformed `/Matrix`, more than 100,000 XObject draws on one
  page. Other pages are unaffected. (`getImages()` keeps its 0.1.0 behaviour
  of returning what it found.)
- Tolerated, because every viewer treats it alike: a `Q` without `q`, and `Do`
  of something that is neither an image nor a form.

### Known limitations
- Not reported: inline images, and images painted through tiling patterns,
  Type 3 glyphs, annotation appearances or soft-mask groups. An image painted
  only this way has no paint; one painted both ways has only the `Do` paints.
- Clipping and optional content are not evaluated.
- The strictness about qpdf warnings is checked against synthetic fixtures and
  a handful of real PDFs only; how often real content trips it is not measured
  yet.

## 0.3.1 (unreleased)

Additive to 0.3.0, with one observable change: `getImages()` now also lists
the mask streams that catalog images reference (see "Changed"). Driven by a
measurement over 32 real pattern PDFs in which 138 of 203 soft masks were in
no resource dictionary and therefore had no facts in 0.3.0.

### Added
- The catalog is closed under mask references: every image XObject that a
  catalog image names in `/SMask` or in a stream-valued `/Mask` is a catalog
  entry too, with `pages: []` and `directPages: []` (no page resources reach
  it) and `softMaskOf` / `maskOf` filled as before. Masks inside and outside
  resource dictionaries have identical facts except the page lists, so a
  consumer works with one list and one lookup by `ObjRef`.
- Codec module: `toRgbaImage(image, info)` (browser adapter) decodes to RGBA
  at full size, JPEG through the browser's decoder and a canvas, samples
  through `decodeSamples`. `ToImageBitmapOptions.softMask: { image, info }`
  composites the image's soft mask before resizing (mask resampled to the
  image size, its `/Decode` honoured, compositing at full resolution); a mask
  that cannot be decoded fails the call with its codec error. Stencil and
  colour-key `/Mask` and `/Matte` are not composited.

### Changed
- **Compatibility:** `getImages()` lists referenced mask streams in addition
  to the images reachable from page resources (0.3.0 listed only the
  latter). **Migration:** pictures only:
  `images.filter((i) => i.masks.softMaskOf.length === 0 && i.masks.maskOf.length === 0)`.
  0.2.0 callers that filter by `filter === '/DCTDecode'` are unaffected
  (masks are raw or Flate).

### Known limitations
- `pages` and `directPages` are reachability facts: a page's resources may be
  inherited from the page tree and shared between pages, so `pages` can be a
  superset of the pages that actually paint the image. Painted images per
  page (paint order) are not reported yet.
- JPEG pixel values from `toRgbaImage` are "as this browser decodes the JPEG"
  (colour management and chroma upsampling differ between browsers).

## 0.3.0

Additive: every 0.2.0 field of `ImageInfo` keeps its type and value. Check
the two entries under "Changed" (stencil masks are now listed; the catalog
is sorted by object id).

### Added
- `ImageInfo` reports structured facts next to the unchanged 0.2.0 fields:
  `colorSpaceInfo` (colour space family, component count, resolved
  references, ICC profile reference, Indexed base/hival/lookup, Separation
  and DeviceN names and alternate space), `filters` (filter chain as full
  names, abbreviations expanded), `decode`, `masks` (`isStencilMask`,
  `softMask`, `mask`, `softMaskOf`, `maskOf`, `softMaskInData`), `pages` and
  `directPages` (0-based page indices), and `encoding` (what the filter
  chain declares, read from the dictionary alone, so a caller can decide
  without reading bytes). Exported types `ObjRef`, `ColorSpaceFamily`,
  `ColorSpaceInfo`, `ImageMaskInfo`.
- `PdfDocument.readImage(objId, generation): Result<EncodedImage>`: the
  image bytes with the container compression (Flate, LZW, RunLength, ASCII)
  removed and the image codec left untouched; `encoding.kind` names what the
  bytes are (`samples`, `jpeg`, `jpeg2000`, `ccitt` with its parameters,
  `jbig2` with its globals reference). Works for any stream object (soft
  masks, ICC profiles). Unlike `getImageStreamData` it does not fail on
  JPX, CCITT or JBIG2. Exported types `EncodedImage`, `ImageEncoding`.
- `PdfDocument.getPageCount(): Result<number>` and
  `PdfDocument.getPageInfo(index): Result<PageInfo>` (inherited `/MediaBox`
  as origin and size, `/Rotate` normalised to 0/90/180/270 or `null` when
  invalid). qpdf repairs a missing or malformed `/MediaBox` to Letter while
  reading the page tree; the repaired value is reported. Exported type
  `PageInfo`.
- Codec module as subpath export `@lipoe/browser-qpdf/codecs` (stage A):
  `canDecode(info)` (whether and how this stage would decode an image,
  from the catalog facts alone; the decoders apply the same rule),
  `decodeSamples` (Device colour spaces, ICCBased by component count,
  Indexed, 1 to 16 bits per component, `/Decode`, stencil masks as
  coverage), `applySoftMask`, and the browser adapter `toImageBitmap`
  (JPEG via the browser, samples via `decodeSamples`; the image's own soft
  mask is not applied, the bitmap is opaque). Own error codes
  `CodecErrorCode` on the shared result shape; `ResultOf<T, Code>` is
  exported from the core and `Result<T>` is now an alias of it (no change
  for callers). JPX, CCITT and JBIG2 return `UNSUPPORTED_ENCODING` in this
  version; Separation, DeviceN, Lab and Cal* return `UNSUPPORTED_COLOR_SPACE`.

### Changed
- **Compatibility:** `getImages()` lists stencil masks (`/ImageMask true`),
  which qpdf's `forEachImage` excluded in 0.1.0 and 0.2.0. They have
  `masks.isStencilMask: true`. **Migration:** to restore the 0.2.0 list use
  `images.filter((i) => !i.masks.isStencilMask)`; code that replaces every
  listed stream should apply that filter.
- **Compatibility:** `getImages()` returns the catalog in ascending
  `(objId, generation)` order instead of qpdf's traversal order.
  **Migration:** order by `pages[0]` (then `objId`) for page order.

Type-level notes: `ColorSpaceInfo` and `ImageEncoding` are discriminated
unions; narrow on `family` / `kind` before reading the per-variant fields
(`cs.family === 'Indexed' && cs.lookup`). `Result<T>` is now an alias of
`ResultOf<T, ErrorCode>`; nothing changes for code that reads results.

### Known limitations
- `getImages()` does not report errors while traversing the pages; it returns
  the images found so far as a successful result (unchanged since 0.1.0).
- Inline images (`BI … EI` in content streams) are not XObjects and are not
  listed. Masks that are not in any resource dictionary are referenced
  (`masks.softMask`, `masks.mask`) but not listed. Paint order within a page
  is not reported.
- qpdf repairs a missing or malformed `/MediaBox` to Letter while reading the
  page tree and warns on the console (as it does for a missing `/Resources`);
  `getPageInfo` reports the repaired value.
- Codec module stage A decodes raw samples and JPEG. JPX, CCITT and JBIG2
  return `UNSUPPORTED_ENCODING`; Separation, DeviceN, Lab and Cal* colour
  spaces return `UNSUPPORTED_COLOR_SPACE`. The facts for all of them are
  reported by the core (`readImage`, `colorSpaceInfo`), so a caller can
  route them to another decoder.
- Colour handling in the codec module is uncalibrated: device colour spaces
  map to sRGB directly, ICCBased by component count.

### Build
- qpdf stays at `v12.4.2`; the WASM module was rebuilt for the new wrapper
  (`dist/build-info.json`).
- TypeScript emits the codec module to `dist/codecs/`, published as the
  subpath export `./codecs`; nothing else in the package layout changed.

## 0.2.0

Mostly backward compatible: unencrypted PDFs behave as in 0.1.0, existing
error messages are unchanged, `writePdf()` without options keeps the
encryption. Check the **Compatibility** entry under "Changed": `0` and empty
strings in `replaceImageStream` metadata are now rejected.

Type-level note: the failure branch of `Result<T>` now requires `code`. Code
that only reads results is unaffected; code that *creates* failure results
typed as `Result<T>` (e.g. test doubles) must add a `code`.

### Added
- `Result` failures carry a machine-readable `code: ErrorCode`
  (`PASSWORD_REQUIRED` | `INVALID_PASSWORD` | `INVALID_INPUT` | `DISPOSED` | `UNKNOWN`)
  next to the unchanged `error` message. Exported type `ErrorCode` and the
  runtime list `ERROR_CODES` (single source of the codes).
- `PdfDocument.writePdf(options?: WriteOptions)` with `preserveEncryption`
  (default `true`); `false` writes an unencrypted PDF. Exported type `WriteOptions`.
- `PdfDocument.isEncrypted(): Result<boolean>`.

### Changed
- All arguments are type-checked and rejected with `INVALID_INPUT` instead of
  being coerced. This only affects calls the TypeScript types already forbid,
  e.g. from plain JavaScript: `getImages({ recursive: 'false' })` used to
  enumerate recursively, `replaceImageStream(..., { width: '5' })` or
  `{ height: 1.5 }` were silently converted.
- **Compatibility:** `replaceImageStream` metadata no longer accepts `0` for
  `width` / `height` / `bitsPerComponent` or empty strings (also `'/'`) for
  `colorSpace` / `filter`. In 0.1.0 these values were silently treated as
  "keep the original value" (an undocumented internal marker). They now fail
  with `INVALID_INPUT`. **Migration:** omit the field instead, e.g.
  `{ filter: '' }` -> `{}`. This also affects TypeScript callers, because
  the types allow these values.

### Fixed
- AES-256 PDFs could not be opened at all (also owner-password-only ones),
  and writing any AES-encrypted PDF failed ("unable to read N bytes from
  random number device"). The WASM build now uses `crypto.getRandomValues`
  as qpdf's random source (browser, Web Worker, Node >= 18).
- Type declarations were missing from the npm package (`dist/types.d.ts`).
- A failed load (e.g. a wrong password) kept a copy of the whole PDF in WASM
  memory; the wrapper is now freed.
- Object IDs, generation numbers and metadata integers >= 2^31 overflowed in
  the 32-bit WASM interface: e.g. object ID 2^32 + 5 read or replaced object 5,
  and a width >= 2^31 was silently ignored. Such values are now rejected with
  `INVALID_INPUT`.

### Known limitations
- `getImages()` does not report errors while traversing the pages; it returns
  the images found so far as a successful result (unchanged since 0.1.0).

### Build
- qpdf pinned to `v12.4.2`, cloned inside the Docker build. Dependencies are
  built in a cached image layer.
- `dist/build-info.json` records the build inputs; tests fail on a stale `dist/`.
