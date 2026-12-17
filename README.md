# @lipoe/browser-qpdf

Browser-compatible WASM module exposing qpdf's library API for reading and replacing PDF image streams,
and for reducing PDFs to the content a task needs (content filter presets).

## Features

- Load PDFs (with or without password) entirely in-browser via WebAssembly
- Encrypted PDFs: RC4 40/128-bit, AES-128 and AES-256; owner-password-only PDFs load without password
- Decrypt PDFs (`writePdf({ preserveEncryption: false })`)
- Machine-readable error codes (`PASSWORD_REQUIRED`, `INVALID_PASSWORD`, ...)
- Catalog of all image XObjects with the facts of the PDF object graph: dimensions,
  structured colour space (references resolved), filter chain, masks in both
  directions, pages each image appears on
- Read any image in its stored encoding (`readImage`): container compression removed,
  the image codec named (`samples`, `jpeg`, `jpeg2000`, `ccitt`, `jbig2`)
- Page facts (`getPageCount`, `getPageInfo`: MediaBox, rotation, user unit)
- Image paints (`getImagePaints`): where each page paints its image XObjects,
  as the transformation matrix at every `Do`, through nested form XObjects
- Codec module `@lipoe/browser-qpdf/codecs`: raw samples and JPEG to pixels
  (`decodeSamples`, `applySoftMask`, `toImageBitmap`)
- Read any stream's data at a qpdf decode level or as stored (`getStreamData`, `getRawStreamData`)
- Replace image streams with new content and metadata
- Content filter (`filterContent`): rewrite the content streams of pages and drawn form
  XObjects with a preset that keeps chosen operator categories (ISO 32000-1, Table 51);
  preset `text` keeps what reading text needs
- Remove unreferenced fonts and XObjects (`removeUnreferencedResources`) and parts the
  display does not need (`removeDocumentParts`: editor data, thumbnails, metadata,
  structure, embedded files)
- Write modified PDFs back to `Uint8Array`, with qpdf's writer settings by name (`compressStreams`, `objectStreams`)
- No filesystem dependencies — works in browsers, web workers and Node >= 18 (random data comes from `crypto.getRandomValues`)

## Why this package?

Existing qpdf WebAssembly builds ([@neslinesli93/qpdf-wasm](https://github.com/neslinesli93/qpdf-wasm),
[@jspawn/qpdf-wasm](https://github.com/jsscheller/qpdf-wasm) and tools built on them) expose
only the qpdf **command line** (`callMain`) and exchange files through Emscripten's virtual
file system. They offer no programmatic access to PDF objects or streams.

This package binds qpdf's **library API** via Embind instead: PDFs go in and out as
`Uint8Array`, and image XObjects can be enumerated, read and replaced directly. The build
setup (Docker, zlib/libjpeg-turbo, libjpeg-turbo patch) follows @neslinesli93/qpdf-wasm.

## Prerequisites

- [Docker](https://www.docker.com/) (for building the WASM module)
- [Node.js](https://nodejs.org/) >= 18
- npm

## Building

The WASM compilation runs inside a Docker container with Emscripten pre-configured.
qpdf is pinned to a release tag (`ARG QPDF_VERSION` in the `Dockerfile`, currently `v12.4.2`)
and cloned inside the image; zlib and libjpeg-turbo are git submodules.

```bash
# 1. Fetch the submodules (zlib, libjpeg-turbo)
git submodule update --init

# 2. Install dependencies
npm install

# 3. Build the WASM module in Docker (artifacts land in ./dist).
#    Dependencies are cached in an image layer; re-run after changing src/wrapper.cpp.
npm run build:wasm

# 4. Build the TypeScript wrapper
npm run build
```

After this you should have `dist/qpdf-image-stream.js`, `dist/qpdf-image-stream.wasm`,
`dist/build-info.json`, `dist/index.js`, `dist/index.d.ts`, `dist/errors.js`, `dist/errors.d.ts`
and `dist/types.d.ts`.

## Usage

```typescript
import { createQpdfImageStreams } from '@lipoe/browser-qpdf';

const qpdf = await createQpdfImageStreams();

// Load a PDF
const pdfBytes = new Uint8Array(/* ... */);
const result = qpdf.loadPdf(pdfBytes);

if (result.ok) {
    const doc = result.value;

    // List all images
    const images = doc.getImages();
    if (images.ok) {
        for (const img of images.value) {
            console.log(`Image ${img.objId}: ${img.width}x${img.height}, ${img.filter}`);
        }
    }

    // Read an image in its stored encoding (container compression removed, codec named)
    const read = doc.readImage(images.value[0].objId, images.value[0].generation);
    if (read.ok) {
        // read.value.encoding.kind: 'samples' | 'jpeg' | 'jpeg2000' | 'ccitt' | 'jbig2'
        // read.value.data: the bytes in that encoding
    }

    // Replace an image stream
    doc.replaceImageStream(objId, generation, newImageData, {
        width: 800,
        height: 600,
        colorSpace: 'DeviceRGB',
        filter: 'DCTDecode',
    });

    // Write modified PDF
    const output = doc.writePdf();
    if (output.ok) {
        // output.value is a Uint8Array with the new PDF
    }

    // Release WASM memory
    doc.close();
}
```

### From facts to pixels: the codec module

The core reports facts and hands out bytes in their stored encoding. Turning
them into pixels is the job of the codec module, a separate entry point that
depends on the core by types only:

```typescript
import { createQpdfImageStreams } from '@lipoe/browser-qpdf';
import { canDecode, toImageBitmap } from '@lipoe/browser-qpdf/codecs';

const images = doc.getImages({ recursive: true });
for (const info of images.ok ? images.value : []) {
    if (info.masks.isStencilMask || info.masks.softMaskOf.length > 0) continue; // a caller's rule, not the library's
    if (!canDecode(info).ok) continue;                                        // decided from facts, no bytes read
    const read = doc.readImage(info.objId, info.generation);
    if (!read.ok) continue;
    // Browser: resize while decoding, so no full-size bitmap is ever kept
    const bitmap = await toImageBitmap(read.value, info, { resizeWidth: 300 });
    if (bitmap.ok) show(bitmap.value);
    else console.log(bitmap.code); // e.g. 'UNSUPPORTED_ENCODING' for JPX in this version
}
```

What you get per image kind (ISO 32000-1 §8.9):

| Image kind in the PDF | `getImages()` facts | `readImage()` bytes | `/codecs` (stage A) |
|---|---|---|---|
| Device colour spaces, 1 to 16 bpc, unfiltered or Flate/LZW/RunLength/ASCII | `colorSpaceInfo`, `bitsPerComponent`, `decode` | `encoding.kind: 'samples'` | `decodeSamples` -> RGBA |
| ICCBased | `components` (`/N`), `iccProfile` reference | samples | mapped by component count (no colour management) |
| Indexed | `base`, `hival`, `lookup` bytes | samples (indices) | `decodeSamples` |
| Separation, DeviceN, Lab, Cal* | `names`, `alternate`, `components` | samples | `UNSUPPORTED_COLOR_SPACE` (tint transforms and Lab ranges are not facts the library has yet) |
| DCTDecode (JPEG) | `filters` | `encoding.kind: 'jpeg'`, a complete JPEG file | `toImageBitmap` (browser decoder) |
| JPXDecode | `filters`, `masks.softMaskInData` | `encoding.kind: 'jpeg2000'` | `UNSUPPORTED_ENCODING` |
| CCITTFaxDecode, JBIG2Decode | `filters` | `encoding.kind: 'ccitt'` with its parameters, `'jbig2'` with its globals reference | `UNSUPPORTED_ENCODING` |
| Stencil masks (`/ImageMask true`) | `masks.isStencilMask`, `decode` | 1-bit samples | coverage (RGB 0, alpha); the fill colour is in the page content, not in the image |
| Soft masks, stencil `/Mask`, colour-key `/Mask` | `masks.softMask`, `masks.mask`, `masks.softMaskOf`, `masks.maskOf` | the mask stream through the same methods | `applySoftMask` |

Three ways to read bytes, three different results:

| Method | Result | Defined by |
|---|---|---|
| `getRawStreamData` | the stream bytes as stored (still compressed) | the PDF |
| `readImage` | container compression removed, codec untouched and named | the PDF (ISO 32000 table 6) |
| `getStreamData` with a `decodeLevel` | every filter of that qpdf decode level removed (`all`: also JPEG via libjpeg); fails when one remains | qpdf (`--decode-level`) |

### Password-protected PDFs

```typescript
const result = qpdf.loadPdf(pdfBytes, { password: 'secret' });
```

`loadPdf` without password also opens encrypted PDFs that have no open
password ("owner password only", i.e. only permissions are restricted).
Both the user and the owner password are accepted.

Errors carry a machine-readable `code`, so no message text needs to be checked:

```typescript
const loaded = qpdf.loadPdf(pdfBytes);
if (!loaded.ok && loaded.code === 'PASSWORD_REQUIRED') {
    // ask the user for a password
}

const retry = qpdf.loadPdf(pdfBytes, { password });
if (!retry.ok && retry.code === 'INVALID_PASSWORD') {
    // ask again
}
```

### Decrypting PDFs

By default `writePdf()` keeps the encryption of the source PDF (e.g. after
replacing images). To write an unencrypted copy, open the document and pass
`preserveEncryption: false`:

```typescript
function decryptPdf(bytes: Uint8Array, password: string): Result<Uint8Array> {
    const loaded = qpdf.loadPdf(bytes, { password });
    if (!loaded.ok) return loaded; // loaded.code: 'INVALID_PASSWORD', 'INVALID_INPUT', ...
    const plain = loaded.value.writePdf({ preserveEncryption: false });
    loaded.value.close();
    return plain;
}
```

`doc.isEncrypted()` tells whether the loaded source PDF is encrypted.

### Reducing a PDF to its text content

To hand a PDF to a text reader without its paths, images and editor data
(e.g. to sort or analyse it on a server), filter the content, remove what is
no longer referenced and write with object streams:

```typescript
const doc = qpdf.loadPdf(bytes);
if (doc.ok) {
    doc.value.filterContent({ preset: 'text' });       // Result<ContentFilterReport>
    doc.value.removeUnreferencedResources();
    doc.value.removeDocumentParts(['editorData', 'thumbnails', 'metadata', 'structure', 'embeddedFiles']);
    const reduced = doc.value.writePdf({ preserveEncryption: false, objectStreams: 'generate' });
    doc.value.close();
}
```

The text keeps its fonts, positions and clipping, so a reader extracts the
same words from the reduced PDF as from the original.

### Custom WASM location

```typescript
const qpdf = await createQpdfImageStreams({
    locateFile: (filename) => `/assets/wasm/${filename}`,
});
```

## Bundler Usage (Vite, Webpack, etc.)

When using this package with a bundler, the WASM file cannot be resolved automatically. You need to tell the library where to find it using `locateFile`.

### Vite

```typescript
// Import the WASM URL as a static asset
import wasmUrl from '@lipoe/browser-qpdf/qpdf-image-stream.wasm?url';
import { createQpdfImageStreams } from '@lipoe/browser-qpdf';

const qpdf = await createQpdfImageStreams({
    locateFile: (name) => name.endsWith('.wasm') ? wasmUrl : name,
});
```

In your `vite.config.ts`:

```typescript
export default defineConfig({
    assetsInclude: ['**/*.wasm'],
    optimizeDeps: {
        exclude: ['@lipoe/browser-qpdf'],
    },
});
```

### Webpack / other bundlers

Copy the `.wasm` file to your public/static directory and point `locateFile` to it:

```typescript
import { createQpdfImageStreams } from '@lipoe/browser-qpdf';

const qpdf = await createQpdfImageStreams({
    locateFile: (filename) => `/static/${filename}`,
});
```

### Why is `locateFile` needed?

Emscripten's generated glue code resolves the `.wasm` file relative to the JS module. After bundling, the JS is typically relocated/renamed while the `.wasm` stays behind, breaking the relative path. `locateFile` gives you explicit control over where the WASM is loaded from.

## Playground

A browser-based playground is included for quick testing:

```bash
npm run playground
```

This serves the project root with a static file server. Open the displayed URL and navigate to `playground/index.html`.

## Local development (npm link)

To use this package locally in another project:

```bash
# In this repo
npm link

# In your consumer project
npm link @lipoe/browser-qpdf
```

## Testing

```bash
npm test                  # unit (mocked WASM) + integration (real WASM in dist/)
npm run test:unit         # only the TypeScript wrapper against a mocked WASM module
npm run test:integration  # real WASM in Node, incl. an npm pack + install check
npm run test:browser      # real WASM in Chromium and Firefox, main thread and Web Worker
npm run test:all          # build + all of the above
```

Integration and browser tests need a built `dist/` (WASM + `npm run build`).
The WASM build writes `dist/build-info.json` (hashes of `src/wrapper.cpp` and
`build-wasm.sh`, qpdf version); an integration test fails if `dist/` is stale,
so a test run can never silently check an outdated binary.
Browser tests need Playwright browsers once: `npx playwright install chromium firefox`.

The encryption behavior is described by one expectation table
(`test/scenarios/expected-observations.mjs`) that Node, browser and worker
tests share. Encrypted fixtures are generated from `multi-image.pdf` with the
qpdf CLI (local or via Docker): `npm run fixtures:encrypted`.

The catalog facts, `readImage` and the page facts are described by
`test/fixtures/manifest.json` (one entry per fixture, generated by
`node test/fixtures/generate-fixtures.mjs`), and the codec module's results by
`test/fixtures/codec-manifest.json`. The image paints are described by
`test/fixtures/paint-manifest.json`, whose matrices are worked out by hand from
the fixtures' content streams. All three are checked in Node, in a browser page
and in a Web Worker through the shared modules in `test/scenarios/`. An
import-graph test keeps the codec module dependent on the core by types only.

## API

All load and document operations return a `Result<T>` and never throw (`close()` returns nothing and never throws either). The only exception is the factory `createQpdfImageStreams()`, whose promise rejects if the WASM module cannot be loaded:

```typescript
type Result<T> =
    | { ok: true; value: T }
    | { ok: false; code: ErrorCode; error: string };
```

`code` is the stable contract; `error` is a human-readable message whose
wording may change.

| `code` | Meaning |
|---|---|
| `PASSWORD_REQUIRED` | `loadPdf` on a PDF that needs a password to open |
| `INVALID_PASSWORD` | `loadPdf` with a `password` that does not open the PDF (also an empty password) |
| `INVALID_INPUT` | Invalid arguments (wrong type, 256 MB limit, object ID/generation, page index, negative or non-integer metadata, object is not a stream) or data that cannot be read as a PDF, including page content `getImagePaints` cannot read |
| `DISPOSED` | The document was already closed |
| `UNKNOWN` | Anything else, see `error` |

New codes may be added in minor versions; treat unknown codes like `UNKNOWN`.
All codes are also exported at runtime:

```typescript
import { ERROR_CODES, type ErrorCode } from '@lipoe/browser-qpdf';
// ERROR_CODES: readonly ['PASSWORD_REQUIRED', 'INVALID_PASSWORD', 'INVALID_INPUT', 'DISPOSED', 'UNKNOWN']
```

### `createQpdfImageStreams(options?): Promise<QpdfImageStreams>`

Factory function that loads and initializes the WASM module.

### `QpdfImageStreams.loadPdf(data, options?): Result<PdfDocument>`

Load a PDF from a `Uint8Array`.

Options:
- `password` — the user or owner password qpdf opens the file with. Without
  it, encrypted PDFs without an open password load as well; others fail with
  `PASSWORD_REQUIRED`. A password that does not open the PDF fails with
  `INVALID_PASSWORD`. Ignored for unencrypted PDFs.

### `QpdfImageStreams.loadPdfWithPassword(data, password): Result<PdfDocument>`

Deprecated since 0.5.0, frozen: same as `loadPdf(data, { password })`.

### `PdfDocument.getImages(options?): Result<ImageInfo[]>`

Enumerate all image XObjects in ascending object order: every image XObject
reachable from the pages' resources (pass `{ recursive: true }` to follow Form
XObjects), including stencil masks (`/ImageMask true`), **plus every image
XObject those images name as `/SMask` or stream `/Mask`** (since 0.3.1; masks
are referenced from the image dictionary, not from resources, so most soft
masks of real PDFs are only in the catalog through this closure). Referenced
masks have `pages: []` and `directPages: []`.

Every `ImageInfo` carries the 0.1.0 fields as written in the stream
dictionary (`width`, `height`, `bitsPerComponent`, `colorSpace`, `filter`,
`streamLength`) and, since 0.3.0, structured facts:

- `colorSpaceInfo`: a discriminated union on `family` (`DeviceGray`, `DeviceRGB`,
  `DeviceCMYK`, `CalGray`, `CalRGB`, `Lab`, `ICCBased`, `Indexed`, `Separation`,
  `DeviceN`, `Pattern`, `Unknown`) with `components`, the resolved `raw` syntax and
  per-family facts (`iccProfile`, `base`/`hival`/`lookup`, `names`/`alternate`).
  Indirect references are resolved before classifying; a colour space in a form
  the spec does not allow is `Unknown`. `null` when `/ColorSpace` is absent.
- `filters`: the filter chain as full names without slash, abbreviations expanded
  (`/Fl` -> `FlateDecode`); `[]` when unfiltered.
- `decode`: the `/Decode` array, or `null`.
- `encoding`: what the filter chain declares, read from the dictionary alone
  (the same object `readImage` returns once the container filters are removed);
  `null` when the chain has more than one filter after the codec. Lets a caller
  decide routes and counts without reading a single byte.
- `masks`: `isStencilMask`, `softMaskInData`, this image's `softMask` and `mask`
  (`{ kind: 'stencil', ref }` or `{ kind: 'colorKey' }`), and the images in the
  catalog that use this stream as a mask (`softMaskOf`, `maskOf`).
- `pages`: 0-based indices of the pages from whose resources the image is reachable
  within the requested scope; `directPages`: pages whose own resources name it.
  Both are reachability facts: a page's resources may be inherited from the page
  tree and shared between pages, so `pages` can be a superset of the pages that
  actually paint the image; `getImagePaints` reports the paints.

The string fields `colorSpace` and `filter` are PDF syntax as qpdf serialises it
(an indirect reference stays `"6 0 R"`); they are kept for compatibility, prefer
`colorSpaceInfo` and `filters`. The library reports facts only: no field judges
an image, and absent keys are `null` unless the spec defines a default.

> **Known limitation:** errors while traversing the pages (e.g. a damaged page
> tree) are not reported. `getImages()` then returns `ok: true` with the images
> found up to that point, so the list can be incomplete for damaged PDFs.
> This behavior is kept for compatibility with 0.1.0. Inline images (`BI … EI`
> in content streams) are not XObjects and are not listed; masks that are not
> in any resource dictionary are referenced (`softMask`, `mask`) but not listed.

### `PdfDocument.readImage(objId, generation): Result<EncodedImage>`

The image bytes with the container compression (every filter before the first
image codec of ISO 32000 table 6) removed and the codec left untouched.
`encoding` says what the bytes are:

| `encoding.kind` | bytes are | standard |
|---|---|---|
| `'samples'` | raw samples, rows byte-aligned, components interleaved, 16 bit big-endian; layout in the `ImageInfo` | ISO 32000-1 §8.9.5 |
| `'jpeg'` | a complete JPEG file | ITU-T T.81 |
| `'jpeg2000'` | a JPEG 2000 codestream or JP2 file | ISO 15444 |
| `'ccitt'` | Group 3/4 fax data; `k`, `columns`, `rows`, `blackIs1`, `byteAlign`, `endOfLine`, `endOfBlock` (spec defaults filled in) | ITU-T T.4 / T.6 |
| `'jbig2'` | JBIG2 embedded stream; `globals` references the globals stream | ITU-T T.88 |

Works for any stream object, so soft masks and ICC profiles can be read the same
way. Fails with `UNKNOWN` (never with partially decoded bytes) on damaged data,
unknown filters, or more than one filter after the codec.

### `PdfDocument.getStreamData(objId, generation, options?): Result<Uint8Array>`

Data of any stream object with the filters of a qpdf decode level removed
(`QPDFObjectHandle::getStreamData`). As in qpdf, the call fails when the data
cannot be fully decoded at that level. For images, prefer `readImage`.

Options:
- `decodeLevel` (qpdf `--decode-level`; qpdf's default: `'generalized'`) —
  `'none'` removes no filter; qpdf's `getStreamData` then fails for every
  stream, also an unfiltered one (use `getRawStreamData` for the stored bytes),
  `'generalized'` general-purpose filters (Flate, LZW, ASCII85, ASCIIHex),
  `'specialized'` also lossless specialized ones (RunLength), `'all'` also
  lossy ones (DCT via libjpeg).

### `PdfDocument.getRawStreamData(objId, generation): Result<Uint8Array>`

The stream's data as stored: decrypted, no filter removed
(`QPDFObjectHandle::getRawStreamData`).

### `PdfDocument.getImageStreamData(objId, generation): Result<Uint8Array>`

Deprecated since 0.5.0, frozen: same as
`getStreamData(objId, generation, { decodeLevel: 'all' })`.

### `PdfDocument.getRawImageStreamData(objId, generation): Result<Uint8Array>`

Deprecated since 0.5.0, frozen: same as `getRawStreamData(objId, generation)`.

### `PdfDocument.getPageCount(): Result<number>`

### `PdfDocument.getPageInfo(index): Result<PageInfo>`

`{ index, mediaBox: { x, y, width, height }, rotate, userUnit }` for a 0-based
page index (`INVALID_INPUT` when out of range). `/MediaBox` and `/Rotate` are
inherited through the page tree; `rotate` is normalised to `0 | 90 | 180 | 270`,
`0` when absent (spec default) and `null` when not a multiple of 90. qpdf
repairs a missing or malformed `/MediaBox` to Letter (612 x 792) while reading
the page tree; the repaired value is what is reported. `userUnit` (since 0.4.0)
is `/UserUnit`, the size of one user space unit in 1/72 inch: `1` when absent
(spec default), `null` when not a positive number; it is not inherited.

### `PdfDocument.getImagePaints(pageIndex): Result<ImagePaint[]>`

Since 0.4.0. Where the page at a 0-based index paints image XObjects, in paint
order:

```typescript
interface ImagePaint {
    ref: ObjRef;                                              // an entry of getImages({ recursive: true })
    matrix: [number, number, number, number, number, number]; // [a, b, c, d, e, f]
}
```

`matrix` is the current transformation matrix at the `Do` operator. It maps
the image's unit square into the page's user space (`x' = a·x + c·y + e`,
`y' = b·x + d·y + f`), before `/Rotate`. The library reports the matrix and
derives nothing from it. The size at which the page shows the image follows
from it: `Math.hypot(a, b)` wide and `Math.hypot(c, d)` high in user space
units, times `PageInfo.userUnit / 72` for inches.

- Covered: the page's content streams (a `/Contents` array is one stream) and
  the form XObjects they draw, nested, with each form's `/Matrix`. A form
  without `/Resources` uses the page's. Stencil masks painted with `Do` are
  reported like pictures.
- An image painted several times has several entries; an image that is only a
  resource has none. So `ImageInfo.pages` (reachable) is a superset of the
  pages that paint an image.
- **All paints or an error, never some of them.** The call fails with
  `INVALID_INPUT` when the content cannot be read reliably: undecodable
  content, anything qpdf's content parser has to recover from, a `cm` without
  exactly six numbers, a form XObject that draws itself or whose `/Matrix` is
  not six numbers, or more than 100,000 XObject draws on the page. The
  document and its other pages are unaffected. Content every viewer treats
  alike is read: a `Q` without `q` restores nothing, a `Do` that names no
  image or form paints nothing.
- Not reported: inline images, and images painted through tiling patterns,
  Type 3 glyphs, annotation appearances or soft-mask groups. Clipping and
  optional content (layer visibility) are not evaluated: a clipped or hidden
  paint is reported with its full matrix.
- No image is decoded. The cost is parsing the page's content, roughly 20 MB
  of content operators per second.

### `PdfDocument.replaceImageStream(objId, generation, data, metadata?): Result<void>`

Replace image stream content. Omit a metadata field to keep its original value.

Metadata fields (all optional):
- `width` / `height` — new pixel dimensions, integer from 1 to 2^31-1
- `bitsPerComponent` — bits per color component (e.g. 8), integer from 1 to 2^31-1
- `colorSpace` — PDF color space name (e.g. `'DeviceRGB'`, `'DeviceGray'`), not empty
- `filter` — PDF filter name (e.g. `'DCTDecode'` for JPEG, `'FlateDecode'` for zlib), not empty

Both `filter` and `colorSpace` accept values with or without a leading `/`; the wrapper adds it where missing.
Other values (wrong type, `0`, empty names, out of range) fail with `INVALID_INPUT`.

### `PdfDocument.filterContent(options): Result<ContentFilterReport>`

Since 0.5.0. Filter the content streams of every page, and of the form
XObjects they draw, with a preset. The document is changed in place;
`writePdf()` writes the result. Each form XObject is filtered once however
often it is drawn, with two exceptions, where the page draws a filtered copy
under a new name: a form whose filtered content differs between the pages
that draw it (it has no `/Resources`, so its names resolve in each page's
resources, or it draws such a form), and a form that is also used outside page content (e.g. as an annotation
appearance), which keeps its content there.

Presets (`options.preset`):
- `'text'` — keeps what reading text needs. Kept operator categories
  (ISO 32000-1, Table 51): text objects, text state, text positioning, text
  showing, general and special graphics state, colour, marked content,
  compatibility. Path construction is kept only where the path ends in a
  clipping operator (written as `W n` / `W* n`); `Do` is kept for form
  XObjects, whose content is filtered in turn. Painted paths, images (XObjects
  and inline), shadings and operators outside ISO 32000-1 are removed.

`ContentFilterReport`: `{ pageStreams, formStreams, operatorsKept, operatorsRemoved }`.

Contract:
- Kept tokens are written as in the source (strings, names, numbers), one
  operator per line.
- Not touched: fonts (including Type 3 glyph procedures), tiling patterns,
  annotation appearances, everything outside content streams. Resources the
  filtered content no longer uses stay until `removeUnreferencedResources()`.
- All streams or none: `INVALID_INPUT`, document unchanged, when the content
  cannot be read reliably (a bad token, anything qpdf warns about while
  parsing it, a form that draws itself) or the preset is unknown.

### `PdfDocument.removeUnreferencedResources(): Result<void>`

Since 0.5.0. Remove fonts and XObjects that no content stream of a page, or of
a form XObject it uses, refers to: qpdf's `removeUnreferencedResources`, after
inherited resources are pushed to the pages. Where qpdf cannot be sure
(unreadable content, a name it cannot resolve) it keeps that page's resources;
that is not an error. Other resource types (shadings, patterns, ...) are kept.

### `PdfDocument.removeDocumentParts(parts): Result<void>`

Since 0.5.0. Remove parts of the document that its display does not need:
- `'editorData'` — page-piece dictionaries (`/PieceInfo`) of the catalog,
  pages and form XObjects, e.g. the whole .ai file Illustrator keeps with
  "Preserve Illustrator Editing Capabilities"
- `'thumbnails'` — page thumbnails (`/Thumb`)
- `'metadata'` — XMP metadata (`/Metadata`) of the catalog, pages and form XObjects
- `'structure'` — `/StructTreeRoot` and `/MarkInfo` of the catalog, `/StructParents` of the pages
- `'embeddedFiles'` — the embedded file name tree (`/EmbeddedFiles` in `/Names`);
  file attachment annotations are not touched

Objects only these entries referred to are left out by `writePdf()`. An empty
list removes nothing; an unknown part fails with `INVALID_INPUT` and removes
nothing.

### `PdfDocument.isEncrypted(): Result<boolean>`

Whether the loaded source PDF is encrypted (not the output of `writePdf`).

### `PdfDocument.writePdf(options?): Result<Uint8Array>`

Serialize the (possibly modified) PDF to a new `Uint8Array`.

Options are qpdf's `QPDFWriter` settings by name; an option left out keeps
qpdf's default:
- `preserveEncryption` (`setPreserveEncryption`; default `true`) — keep the
  encryption of the source PDF. `false` writes an unencrypted PDF.
- `compressStreams` (`setCompressStreams`, qpdf `--compress-streams`; default
  `true`) — compress streams that have no filter with `FlateDecode`.
- `objectStreams` (`setObjectStreamMode`, qpdf `--object-streams`; default
  `'preserve'`) — `'preserve'` keeps the object streams of the source,
  `'disable'` writes none, `'generate'` packs objects into object streams (PDF
  version at least 1.5).

Writing renumbers objects; image pixel data is unchanged.

### Options at the wrapper boundary

Settings reach the C++ wrapper as one options object per call, named as in
qpdf, with exactly the keys the caller set: nothing is filled in on the way,
so qpdf's own default applies to every option left out. The wrapper rejects
keys and values it does not know. `test/unit/wrapper-boundary.test.ts`
enforces this, keeps TypeScript and C++ on the same keys and values, freezes
the list of option keys (a new one is named after its qpdf setting; each
`writePdf` key goes to the `QPDFWriter` setter it names), and freezes the
deprecated methods (`loadPdfWithPassword`, `getImageStreamData`,
`getRawImageStreamData`): each only delegates to its replacement.

### `PdfDocument.close(): void`

Release all WASM memory. After this call, all other methods return a `DISPOSED` error. Multiple calls are no-ops.

### Codec module: `@lipoe/browser-qpdf/codecs`

Stage A, pure TypeScript, no WASM of its own. Imports only types from the
core; the core never imports it. Results use the same shape as the core with
its own codes: `UNSUPPORTED_ENCODING`, `UNSUPPORTED_COLOR_SPACE`,
`INVALID_INPUT`, `DECODE_FAILED`. Nothing throws.

- `canDecode(info): DecodeSupport`: whether and how this stage would decode the
  image, decided from the catalog facts alone (`{ ok: true, route: 'samples' | 'jpeg', components }`
  or the `CodecErrorCode` the decoder would return). The decoders apply exactly
  this rule, so a count of decodable images needs no bytes.
- `decodeSamples(image, info): CodecResult<RgbaImage>`: `'samples'` to RGBA for
  Device colour spaces, ICCBased (by component count, no colour management),
  Indexed, 1/2/4/8/16 bits per component, `/Decode` arrays; stencil masks become
  coverage (RGB 0, alpha 255 where the sample paints). Separation, DeviceN, Lab,
  Cal* and Unknown are refused with `UNSUPPORTED_COLOR_SPACE` rather than
  approximated.
- `applySoftMask(image, mask): CodecResult<RgbaImage>`: the decoded mask's red
  channel becomes the image's alpha (nearest-neighbour resampling).
- `toRgbaImage(image, info)` (browser only): the image as RGBA at full size,
  `'samples'` through `decodeSamples`, `'jpeg'` through the browser's decoder and a
  canvas (RGB values are "as this browser decodes the JPEG"). The building block
  for compositing and pixel inspection.
- `toImageBitmap(image, info, { resizeWidth?, resizeHeight?, resizeQuality?, softMask? })`
  (browser only): `'jpeg'` through the browser's decoder, `'samples'` through
  `decodeSamples`; resizing happens inside `createImageBitmap`. Other kinds return
  `UNSUPPORTED_ENCODING` until their codec stage ships. With
  `softMask: { image, info }` (the image's `/SMask`, read with `readImage` and its
  catalog entry) the mask is composited at full resolution before the resize
  (resampled to the image size, `/Decode` honoured); a mask that cannot be decoded
  fails the call. Without `softMask` the bitmap is opaque (stencil masks excepted).
  Stencil `/Mask`, colour-key masks and `/Matte` are not composited. With a mask the
  picture is held once at full size as RGBA, so decode sequentially.

## Releasing

`npm publish` packs whatever is in `dist/`. The `prepublishOnly` hook runs
`npm run build` and the unit + integration tests first, so a stale TypeScript
build or a WASM binary that does not match `src/wrapper.cpp` (build-info check)
aborts the publish. It does not rebuild the WASM module itself.

```bash
npm run build:wasm        # only if src/wrapper.cpp or build-wasm.sh changed
npm run test:browser      # browser tests are not part of prepublishOnly
npm publish --dry-run     # optional: shows the packed files (test/integration/package.test.ts lists them)
npm publish
git tag v<version> && git push origin v<version>
```

## License

Apache 2.0. See [LICENSE](./LICENSE).

This package includes compiled code from:
- [qpdf](https://github.com/qpdf/qpdf) (Apache 2.0)
- [zlib](https://github.com/madler/zlib) (zlib License)
- [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) (BSD 3-Clause / IJG)

See [THIRD-PARTY-NOTICES](./THIRD-PARTY-NOTICES) for full license texts.
