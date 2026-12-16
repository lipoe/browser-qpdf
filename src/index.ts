/**
 * @module @lipoe/browser-qpdf
 *
 * Browser-compatible WASM module exposing qpdf's library API for reading
 * and replacing PDF image streams, for page facts and image paints, and for
 * filtering content streams and removing what the display does not need.
 *
 * Usage:
 * ```typescript
 * import { createQpdfImageStreams } from '@lipoe/browser-qpdf';
 *
 * const qpdf = await createQpdfImageStreams();
 * const result = qpdf.loadPdf(pdfBytes);
 * if (result.ok) {
 *     const images = result.value.getImages();
 *     // ...
 *     result.value.close();
 * }
 * ```
 *
 * Memory ownership: The caller is responsible for calling `close()` on
 * the PdfDocument to release WASM memory. Failure to do so will leak memory.
 */

import type {
    ContentFilterOptions,
    ContentFilterReport,
    CreateOptions,
    DocumentPart,
    QpdfImageStreams,
    Result,
    PdfDocument,
    EncodedImage,
    ImageInfo,
    ImageMetadata,
    ImagePaint,
    PageInfo,
    WriteOptions,
} from './types.js';

import {
    disposed,
    fromException,
    fromRawError,
    invalidInput,
    isRawError,
    type ErrorContext,
} from './errors.js';
import type { RawStatus, RawWrapper, WasmModule, WasmModuleFactory } from './raw.js';

// Public error contract
export { ERROR_CODES, type ErrorCode } from './errors.js';

// Re-export all public types
export type {
    Result,
    ResultOf,
    ImageInfo,
    ObjRef,
    ColorSpaceFamily,
    ColorSpaceInfo,
    ImageMaskInfo,
    ImageEncoding,
    EncodedImage,
    PageInfo,
    ImagePaint,
    ImageMetadata,
    PdfDocument,
    QpdfImageStreams,
    CreateOptions,
    WriteOptions,
    ContentFilterPreset,
    ContentFilterOptions,
    ContentFilterReport,
    DocumentPart,
} from './types.js';

// --- Calling the raw wrapper (error mapping: see errors.ts) ---

/**
 * Call a raw wrapper method and convert its result: error objects and
 * exceptions become error results, anything else is passed to `convert`.
 */
function callRaw<T>(
    call: () => unknown,
    convert: (value: unknown) => T,
    fallbackMessage: string,
    context: ErrorContext = 'document'
): Result<T> {
    try {
        const result = call();
        if (isRawError(result)) return fromRawError(result, fallbackMessage, context);
        return { ok: true, value: convert(result) };
    } catch (err: unknown) {
        return fromException(err, fallbackMessage);
    }
}

/**
 * Exception boundary of the public API: every public operation runs inside
 * guarded(), so no operation ever throws (mirrors guarded() in wrapper.cpp).
 */
function guarded<T>(operation: () => Result<T>): Result<T> {
    try {
        return operation();
    } catch (err: unknown) {
        return fromException(err, 'Unexpected error');
    }
}

/** Release all WASM memory of a wrapper, including the Embind object itself. */
function destroy(wrapper: RawWrapper): void {
    wrapper.close();
    wrapper.delete();
}

/** Copy a typed_memory_view into a new Uint8Array so the data outlives the WASM buffer. */
const copyBytes = (value: unknown) => new Uint8Array(value as Uint8Array);

// --- Input validation ---

/** Maximum input PDF size: 256 MB */
const MAX_PDF_SIZE = 256 * 1024 * 1024;

/**
 * Largest integer the C++ wrapper accepts (32-bit `int`). Larger values would
 * wrap around in Embind and address a different object or be ignored.
 */
const MAX_INT32 = 2 ** 31 - 1;

/** A non-negative integer that the C++ wrapper can represent. */
function isWrapperInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_INT32;
}

function validatePdfInput(data: Uint8Array): Result<never> | undefined {
    if (!(data instanceof Uint8Array)) return invalidInput('Input must be a Uint8Array');
    if (data.byteLength > MAX_PDF_SIZE) return invalidInput('Data exceeds 256 MB limit');
    return undefined;
}

function validateObjectRef(objId: number, generation: number): Result<never> | undefined {
    if (!isWrapperInteger(objId)) return invalidInput('Invalid object ID');
    if (!isWrapperInteger(generation)) return invalidInput('Invalid generation number');
    return undefined;
}

function validatePageIndex(index: number): Result<never> | undefined {
    if (!isWrapperInteger(index)) return invalidInput('Invalid page index');
    return undefined;
}

/** EncodedImage from the raw result: the data view is copied, the encoding facts pass through. */
function toEncodedImage(value: unknown): EncodedImage {
    const raw = value as { data: Uint8Array; encoding: EncodedImage['encoding'] };
    return { data: copyBytes(raw.data), encoding: raw.encoding };
}

function validatePassword(password: string): Result<never> | undefined {
    if (typeof password !== 'string') return invalidInput('Password must be a string');
    return undefined;
}

function validateWriteOptions(options?: WriteOptions): Result<never> | undefined {
    if (!isOptionalObject(options)) return invalidInput('Invalid options: must be an object');
    if (options === undefined) return undefined;
    if (options.preserveEncryption !== undefined && typeof options.preserveEncryption !== 'boolean')
        return invalidInput('Invalid option: preserveEncryption must be a boolean');
    if (options.compact !== undefined && typeof options.compact !== 'boolean')
        return invalidInput('Invalid option: compact must be a boolean');
    return undefined;
}

/** Every ContentFilterPreset; the C++ wrapper defines what each one keeps. */
const CONTENT_FILTER_PRESETS: readonly string[] = ['text'] satisfies readonly ContentFilterOptions['preset'][];

function validateContentFilterOptions(options: ContentFilterOptions): Result<never> | undefined {
    if (options === null || typeof options !== 'object')
        return invalidInput('Invalid options: must be an object with a preset');
    const preset: unknown = options.preset;
    if (typeof preset !== 'string' || !CONTENT_FILTER_PRESETS.includes(preset))
        return invalidInput(`Invalid option: preset must be one of ${CONTENT_FILTER_PRESETS.join(', ')}`);
    return undefined;
}

/** Every DocumentPart; the C++ wrapper defines which keys each one removes. */
const DOCUMENT_PARTS: readonly string[] = [
    'editorData',
    'thumbnails',
    'metadata',
    'structure',
    'embeddedFiles',
] satisfies readonly DocumentPart[];

function validateDocumentParts(parts: DocumentPart[]): Result<never> | undefined {
    if (!Array.isArray(parts)) return invalidInput('Invalid parts: must be an array');
    for (const part of parts as unknown[]) {
        if (typeof part !== 'string' || !DOCUMENT_PARTS.includes(part))
            return invalidInput(`Invalid part: must be one of ${DOCUMENT_PARTS.join(', ')}`);
    }
    return undefined;
}

/** An options/metadata argument must be omitted or a plain object. */
function isOptionalObject(value: unknown): boolean {
    return value === undefined || (value !== null && typeof value === 'object');
}

function validateGetImagesOptions(options?: { recursive?: boolean }): Result<never> | undefined {
    if (!isOptionalObject(options)) return invalidInput('Invalid options: must be an object');
    if (options?.recursive !== undefined && typeof options.recursive !== 'boolean')
        return invalidInput('Invalid option: recursive must be a boolean');
    return undefined;
}

const INTEGER_METADATA_FIELDS = ['width', 'height', 'bitsPerComponent'] as const;
const NAME_METADATA_FIELDS = ['colorSpace', 'filter'] as const;

function validateMetadata(metadata?: Partial<ImageMetadata>): Result<never> | undefined {
    if (!isOptionalObject(metadata)) return invalidInput('Invalid metadata: must be an object');
    if (!metadata) return undefined;
    for (const field of INTEGER_METADATA_FIELDS) {
        const value: unknown = metadata[field];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isInteger(value))
            return invalidInput(`Invalid metadata: ${field} must be an integer`);
        if (value < 0) return invalidInput(`Invalid metadata: ${field} must not be negative`);
        // 0 is the wire format for "keep original" and never a valid value
        if (value === 0)
            return invalidInput(`Invalid metadata: ${field} must not be 0 (omit it to keep the original)`);
        if (!isWrapperInteger(value))
            return invalidInput(`Invalid metadata: ${field} must not exceed ${MAX_INT32}`);
    }
    for (const field of NAME_METADATA_FIELDS) {
        const value: unknown = metadata[field];
        if (value === undefined) continue;
        if (typeof value !== 'string')
            return invalidInput(`Invalid metadata: ${field} must be a string`);
        // '' is the wire format for "keep original" and never a valid name
        if (toWrapperName(value) === '')
            return invalidInput(`Invalid metadata: ${field} must not be empty (omit it to keep the original)`);
    }
    return undefined;
}

/**
 * PDF name as the C++ wrapper expects it: without leading slash (the wrapper
 * adds it). Accepts names with or without slash.
 */
function toWrapperName(name: string): string {
    return name.startsWith('/') ? name.slice(1) : name;
}

/**
 * Create and initialize the qpdf WASM image streams API.
 *
 * This async factory function loads the WASM module, awaits initialization,
 * and returns a ready-to-use API object. If WASM loading fails (e.g. network
 * error fetching the .wasm file), the returned promise rejects with a
 * descriptive Error.
 *
 * @param options - Optional configuration for WASM loading.
 * @returns A promise that resolves to the QpdfImageStreams API object.
 *
 * @example
 * ```typescript
 * const qpdf = await createQpdfImageStreams({
 *     locateFile: (name) => `/assets/wasm/${name}`
 * });
 * ```
 */
export async function createQpdfImageStreams(
    options?: CreateOptions
): Promise<QpdfImageStreams> {
    try {
        // Dynamically import the Emscripten-generated glue code.
        // Both index.js and qpdf-image-stream.js reside in dist/ after build.
        const { default: createQpdfModule }: { default: WasmModuleFactory } =
            await import('./qpdf-image-stream.js' as string);

        const moduleOptions: { locateFile?: (filename: string) => string } = {};
        if (options?.locateFile) {
            moduleOptions.locateFile = options.locateFile;
        }

        const wasmModule: WasmModule = await createQpdfModule(moduleOptions);

        /**
         * Creates a PdfDocument implementation wrapping a raw WASM wrapper instance.
         * The returned object provides lifecycle-guarded access to all PDF operations.
         */
        function createPdfDocument(wrapper: RawWrapper): PdfDocument {
            let closed = false;

            /**
             * Run an operation on the open document. After close() the C++
             * object is freed, so every operation is rejected here.
             */
            function withDocument<T>(operation: () => Result<T>): Result<T> {
                return closed ? disposed() : guarded(operation);
            }

            return {
                getImages(options?: { recursive?: boolean }): Result<ImageInfo[]> {
                    return withDocument(() => {
                        const invalid = validateGetImagesOptions(options);
                        if (invalid) return invalid;
                        const recursive = options?.recursive ?? false;
                        return callRaw(
                            () => wrapper.getImages(recursive),
                            (value) => value as ImageInfo[],
                            'Failed to get images'
                        );
                    });
                },

                getImageStreamData(objId: number, generation: number): Result<Uint8Array> {
                    return withDocument(
                        () =>
                            validateObjectRef(objId, generation) ??
                            callRaw(
                                () => wrapper.getImageStreamData(objId, generation),
                                copyBytes,
                                'Failed to get stream data'
                            )
                    );
                },

                getRawImageStreamData(objId: number, generation: number): Result<Uint8Array> {
                    return withDocument(
                        () =>
                            validateObjectRef(objId, generation) ??
                            callRaw(
                                () => wrapper.getRawImageStreamData(objId, generation),
                                copyBytes,
                                'Failed to get raw stream data'
                            )
                    );
                },

                readImage(objId: number, generation: number): Result<EncodedImage> {
                    return withDocument(
                        () =>
                            validateObjectRef(objId, generation) ??
                            callRaw(
                                () => wrapper.readImage(objId, generation),
                                toEncodedImage,
                                'Failed to read image'
                            )
                    );
                },

                getPageCount(): Result<number> {
                    return withDocument(() =>
                        callRaw(
                            () => wrapper.getPageCount(),
                            (value) => value as number,
                            'Failed to get page count'
                        )
                    );
                },

                getPageInfo(index: number): Result<PageInfo> {
                    return withDocument(
                        () =>
                            validatePageIndex(index) ??
                            callRaw(
                                () => wrapper.getPageInfo(index),
                                (value) => value as PageInfo,
                                'Failed to get page info'
                            )
                    );
                },

                getImagePaints(pageIndex: number): Result<ImagePaint[]> {
                    return withDocument(
                        () =>
                            validatePageIndex(pageIndex) ??
                            callRaw(
                                () => wrapper.getImagePaints(pageIndex),
                                (value) => value as ImagePaint[],
                                'Failed to get image paints'
                            )
                    );
                },

                replaceImageStream(
                    objId: number,
                    generation: number,
                    data: Uint8Array,
                    metadata?: Partial<ImageMetadata>
                ): Result<void> {
                    return withDocument(() => {
                        if (!(data instanceof Uint8Array))
                            return invalidInput('Data must be a Uint8Array');
                        const invalid =
                            validateObjectRef(objId, generation) ?? validateMetadata(metadata);
                        if (invalid) return invalid;

                        // Wire format for the C++ wrapper: 0 / '' mean "keep original".
                        // Validation guarantees that provided values are never 0 / ''.
                        const wasmMetadata = {
                            width: metadata?.width ?? 0,
                            height: metadata?.height ?? 0,
                            bitsPerComponent: metadata?.bitsPerComponent ?? 0,
                            colorSpace: metadata?.colorSpace ? toWrapperName(metadata.colorSpace) : '',
                            filter: metadata?.filter ? toWrapperName(metadata.filter) : '',
                        };

                        return callRaw(
                            () => wrapper.replaceImageStream(objId, generation, data, wasmMetadata),
                            () => undefined,
                            'Failed to replace stream'
                        );
                    });
                },

                filterContent(options: ContentFilterOptions): Result<ContentFilterReport> {
                    return withDocument(
                        () =>
                            validateContentFilterOptions(options) ??
                            callRaw(
                                () => wrapper.filterContent(options.preset),
                                (value) => value as ContentFilterReport,
                                'Failed to filter content'
                            )
                    );
                },

                removeUnreferencedResources(): Result<void> {
                    return withDocument(() =>
                        callRaw(
                            () => wrapper.removeUnreferencedResources(),
                            () => undefined,
                            'Failed to remove unreferenced resources'
                        )
                    );
                },

                removeDocumentParts(parts: DocumentPart[]): Result<void> {
                    return withDocument(
                        () =>
                            validateDocumentParts(parts) ??
                            callRaw(
                                () => wrapper.removeDocumentParts([...parts]),
                                () => undefined,
                                'Failed to remove document parts'
                            )
                    );
                },

                isEncrypted(): Result<boolean> {
                    return withDocument(() =>
                        callRaw(
                            () => wrapper.isEncrypted(),
                            (value) => value === true,
                            'Failed to determine encryption'
                        )
                    );
                },

                writePdf(options?: WriteOptions): Result<Uint8Array> {
                    return withDocument(() => {
                        const invalid = validateWriteOptions(options);
                        if (invalid) return invalid;
                        const preserveEncryption = options?.preserveEncryption ?? true;
                        const compact = options?.compact ?? false;
                        return callRaw(
                            () => wrapper.writePdf(preserveEncryption, compact),
                            copyBytes,
                            'Failed to write PDF'
                        );
                    });
                },

                close(): void {
                    if (closed) return; // no-op on subsequent calls
                    closed = true;
                    try {
                        destroy(wrapper);
                    } catch {
                        // close() never throws; the document is unusable either way
                    }
                },
            };
        }

        /** Load a PDF into a fresh wrapper instance (one per document). */
        function load(
            data: Uint8Array,
            context: 'loadPdf' | 'loadPdfWithPassword',
            loadInto: (wrapper: RawWrapper) => RawStatus
        ): Result<PdfDocument> {
            const invalid = validatePdfInput(data);
            if (invalid) return invalid;

            return callRaw(
                () => {
                    const wrapper = new wasmModule.QpdfWasmWrapper();
                    try {
                        const result = loadInto(wrapper);
                        // Only an explicit success opens a document; anything else is an error
                        if (result?.success === true) return wrapper;
                        destroy(wrapper);
                        return isRawError(result) ? result : { success: false, kind: 'unknown' };
                    } catch (err: unknown) {
                        destroy(wrapper);
                        throw err;
                    }
                },
                (wrapper) => createPdfDocument(wrapper as RawWrapper),
                'Failed to load PDF',
                context
            );
        }

        return {
            loadPdf(data: Uint8Array): Result<PdfDocument> {
                return guarded(() => load(data, 'loadPdf', (wrapper) => wrapper.loadPdf(data)));
            },

            loadPdfWithPassword(data: Uint8Array, password: string): Result<PdfDocument> {
                return guarded(
                    () =>
                        validatePassword(password) ??
                        load(data, 'loadPdfWithPassword', (wrapper) =>
                            wrapper.loadPdfWithPassword(data, password)
                        )
                );
            },
        };
    } catch (err: unknown) {
        throw new Error(
            `Failed to initialize WASM module: ${err instanceof Error ? err.message : String(err)}`
        );
    }
}
