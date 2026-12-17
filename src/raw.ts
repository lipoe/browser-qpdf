/**
 * Internal types of the Embind-generated WASM module (src/wrapper.cpp).
 * Not part of the public API; shared by the wrapper and the integration tests.
 */

import type { RawError } from './errors.js';

/** Status object returned by C++ wrapper operations without a value. */
export type RawStatus = { success: true } | RawError;

/**
 * Settings as the wrapper receives them: one object per call with the keys of
 * the public option type, see src/options.ts.
 */
export type WireOptions = Record<string, unknown>;

/**
 * Embind-exposed C++ class QpdfWasmWrapper. Value-returning methods return the
 * value or a RawError. Parameters are object references (numbers), data and
 * one options object; never positional flags (test/unit/wrapper-boundary.test.ts).
 */
export interface RawWrapper {
    loadPdf(data: Uint8Array, options: WireOptions): RawStatus;
    getImages(options: WireOptions): unknown;
    getStreamData(objId: number, gen: number, options: WireOptions): unknown;
    getRawStreamData(objId: number, gen: number): unknown;
    readImage(objId: number, gen: number): unknown;
    replaceImageStream(objId: number, gen: number, data: Uint8Array, metadata: WireOptions): RawStatus;
    isEncrypted(): unknown;
    writePdf(options: WireOptions): unknown;
    close(): void;
    getPageCount(): unknown;
    getPageInfo(index: number): unknown;
    getImagePaints(index: number): unknown;
    filterContent(options: WireOptions): unknown;
    removeUnreferencedResources(): RawStatus;
    removeDocumentParts(parts: string[]): RawStatus;
    /** Embind: frees the C++ object itself. */
    delete(): void;
}

/** Instantiated WASM module. */
export interface WasmModule {
    QpdfWasmWrapper: new () => RawWrapper;
}

/** Default export of the Emscripten-generated glue code (qpdf-image-stream.js). */
export interface WasmModuleFactory {
    (options?: { locateFile?: (filename: string) => string }): Promise<WasmModule>;
}
