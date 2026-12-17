/**
 * Options at the wrapper boundary: the single place that knows which keys an
 * operation passes to the C++ wrapper.
 *
 * Rule (checked by test/unit/wrapper-boundary.test.ts): settings cross into
 * the wrapper as one object per call, with the keys of the public option type
 * and the values the caller gave. No defaults are filled in and no
 * placeholder values stand for "not set": an omitted key reaches the wrapper
 * as an omitted key, and the wrapper then leaves qpdf's default. The wrapper
 * names the same keys in its *_KEYS lists (src/wrapper.cpp).
 */

import type {
    ContentFilterOptions,
    ContentFilterPreset,
    DecodeLevel,
    DocumentPart,
    ImageMetadata,
    ImagesOptions,
    LoadOptions,
    ObjectStreamMode,
    StreamDataOptions,
    WriteOptions,
} from './types.js';

/**
 * Every key of T, each once: omitting a key of T is a compile error, so an
 * option added to a public type cannot be forgotten here.
 */
function allKeysOf<T>() {
    return <const K extends readonly (keyof T)[]>(
        keys: K & ([Exclude<keyof T, K[number]>] extends [never] ? unknown : 'a key of the option type is missing')
    ): K => keys;
}

/** The keys each operation passes to the wrapper, by raw wrapper method. */
export const OPTION_KEYS = {
    loadPdf: allKeysOf<LoadOptions>()(['password']),
    getImages: allKeysOf<ImagesOptions>()(['recursive']),
    getStreamData: allKeysOf<StreamDataOptions>()(['decodeLevel']),
    replaceImageStream: allKeysOf<ImageMetadata>()(['width', 'height', 'bitsPerComponent', 'colorSpace', 'filter']),
    writePdf: allKeysOf<WriteOptions>()(['preserveEncryption', 'compressStreams', 'objectStreams']),
    filterContent: allKeysOf<ContentFilterOptions>()(['preset']),
} as const;

/** Every member of the string union T, each once (compile error otherwise). */
function allValuesOf<T extends string>() {
    return <const V extends readonly T[]>(
        values: V & ([Exclude<T, V[number]>] extends [never] ? unknown : 'a value of the type is missing')
    ): V => values;
}

/**
 * The values an option with a fixed set of names accepts. The wrapper lists
 * the same names (DECODE_LEVELS, OBJECT_STREAM_MODES, contentFilterPreset in
 * src/wrapper.cpp).
 */
export const OPTION_VALUES = {
    decodeLevel: allValuesOf<DecodeLevel>()(['none', 'generalized', 'specialized', 'all']),
    objectStreams: allValuesOf<ObjectStreamMode>()(['preserve', 'disable', 'generate']),
    preset: allValuesOf<ContentFilterPreset>()(['text']),
} as const;

/** Every DocumentPart; the wrapper defines which keys each one removes (DOCUMENT_PARTS). */
export const DOCUMENT_PARTS = allValuesOf<DocumentPart>()([
    'editorData',
    'thumbnails',
    'metadata',
    'structure',
    'embeddedFiles',
]);

/**
 * The object the wrapper receives: the known keys the caller set (value not
 * undefined), with the caller's values. Unknown keys are not passed on.
 */
export function wireOptions(options: object | undefined, keys: readonly string[]): Record<string, unknown> {
    const wire: Record<string, unknown> = {};
    if (options === undefined) return wire;
    for (const key of keys) {
        const value: unknown = (options as Record<string, unknown>)[key];
        if (value !== undefined) wire[key] = value;
    }
    return wire;
}
