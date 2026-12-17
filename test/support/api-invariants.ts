/**
 * The public API surface and its invariants, shared by unit, property and
 * integration tests. This is the only list of public operations in the
 * tests; test/unit/api-surface.test.ts checks it against the real objects,
 * so a new public method cannot be missed by the invariant tests.
 *
 * Invariants:
 * - no public operation ever throws
 * - every operation returns a well-formed Result; failures carry a known
 *   ErrorCode and a non-empty message
 */

import { expect } from 'vitest';
import * as fc from 'fast-check';
import { ERROR_CODES, type PdfDocument, type QpdfImageStreams } from '../../src/index.js';

interface Operation<Target> {
    /** Call the operation with arbitrary arguments. */
    call(target: Target, args: unknown[]): unknown;
    /** Arguments that pass validation (object 1 0 is used as reference). */
    validArgs: unknown[];
}

/** Every public PdfDocument method. */
export const DOCUMENT_OPERATIONS: Record<keyof PdfDocument, Operation<PdfDocument>> = {
    getImages: { call: (doc, [options]) => doc.getImages(options as never), validArgs: [] },
    getStreamData: {
        call: (doc, [objId, gen, options]) => doc.getStreamData(objId as never, gen as never, options as never),
        validArgs: [1, 0],
    },
    getRawStreamData: {
        call: (doc, [objId, gen]) => doc.getRawStreamData(objId as never, gen as never),
        validArgs: [1, 0],
    },
    getImageStreamData: {
        call: (doc, [objId, gen]) => doc.getImageStreamData(objId as never, gen as never),
        validArgs: [1, 0],
    },
    getRawImageStreamData: {
        call: (doc, [objId, gen]) => doc.getRawImageStreamData(objId as never, gen as never),
        validArgs: [1, 0],
    },
    readImage: {
        call: (doc, [objId, gen]) => doc.readImage(objId as never, gen as never),
        validArgs: [1, 0],
    },
    getPageCount: { call: (doc) => doc.getPageCount(), validArgs: [] },
    getPageInfo: { call: (doc, [index]) => doc.getPageInfo(index as never), validArgs: [0] },
    getImagePaints: { call: (doc, [index]) => doc.getImagePaints(index as never), validArgs: [0] },
    replaceImageStream: {
        call: (doc, [objId, gen, data, metadata]) =>
            doc.replaceImageStream(objId as never, gen as never, data as never, metadata as never),
        validArgs: [1, 0, new Uint8Array(1)],
    },
    filterContent: { call: (doc, [options]) => doc.filterContent(options as never), validArgs: [{ preset: 'text' }] },
    removeUnreferencedResources: { call: (doc) => doc.removeUnreferencedResources(), validArgs: [] },
    removeDocumentParts: {
        call: (doc, [parts]) => doc.removeDocumentParts(parts as never),
        validArgs: [['editorData', 'thumbnails']],
    },
    isEncrypted: { call: (doc) => doc.isEncrypted(), validArgs: [] },
    writePdf: { call: (doc, [options]) => doc.writePdf(options as never), validArgs: [] },
    close: { call: (doc) => doc.close(), validArgs: [] },
};

/** Every public QpdfImageStreams method. */
export const LOAD_OPERATIONS: Record<keyof QpdfImageStreams, Operation<QpdfImageStreams>> = {
    loadPdf: {
        call: (api, [data, options]) => api.loadPdf(data as never, options as never),
        validArgs: [new Uint8Array([1])],
    },
    loadPdfWithPassword: {
        call: (api, [data, password]) => api.loadPdfWithPassword(data as never, password as never),
        validArgs: [new Uint8Array([1]), 'password'],
    },
};

/**
 * Deprecated public methods and the method each delegates to. The list is
 * frozen: test/unit/wrapper-boundary.test.ts checks it against the
 * @deprecated tags in src/types.ts, so no method is deprecated silently and
 * no deprecated method gets a raw wrapper method of its own.
 */
export const DEPRECATED_OPERATIONS = {
    loadPdfWithPassword: 'loadPdf',
    getImageStreamData: 'getStreamData',
    getRawImageStreamData: 'getRawStreamData',
} as const;

type DeprecatedName = keyof typeof DEPRECATED_OPERATIONS;
const isDeprecated = (name: string): name is DeprecatedName => name in DEPRECATED_OPERATIONS;

/** The raw wrapper method behind a public method: its own name, or its replacement's. */
export function rawMethodOf(name: string): string {
    return isDeprecated(name) ? DEPRECATED_OPERATIONS[name] : name;
}

/**
 * Document operations backed by a raw wrapper method (all except close,
 * which only releases memory), with the raw method behind each.
 */
export const WRAPPER_BACKED_OPERATIONS = (Object.keys(DOCUMENT_OPERATIONS) as (keyof PdfDocument)[])
    .filter((name) => name !== 'close')
    .map((name) => ({ name, raw: rawMethodOf(name) }));

/** Assert that `result` is a well-formed Result (or undefined for close()). */
export function expectWellFormedResult(result: unknown): void {
    if (result === undefined) return;
    const r = result as { ok?: unknown; code?: unknown; error?: unknown };
    expect(typeof r.ok).toBe('boolean');
    if (r.ok) return;
    expect(ERROR_CODES).toContain(r.code);
    expect(typeof r.error).toBe('string');
    expect((r.error as string).length).toBeGreaterThan(0);
}

/** Call `operation` and assert it neither throws nor returns a malformed Result. */
export function expectNeverThrows(operation: () => unknown): unknown {
    let result: unknown;
    expect(() => {
        result = operation();
    }).not.toThrow();
    expectWellFormedResult(result);
    return result;
}

/** Any JS value, biased towards values that are close to valid arguments. */
export const anyArgument = fc.oneof(
    fc.anything(),
    fc.integer({ min: -2, max: 20 }),
    fc.constantFrom(2 ** 31 - 1, 2 ** 31, 2 ** 32 + 5),
    fc.boolean(),
    fc.constantFrom('', '/DCTDecode', 'DeviceRGB', 'false'),
    fc.constant(new Uint8Array([1, 2, 3])),
    fc.constantFrom(['metadata'], ['structure', 'unknown'], [1], [], ['editorData', 'embeddedFiles']),
    fc.record(
        {
            recursive: fc.anything(),
            preserveEncryption: fc.anything(),
            compressStreams: fc.anything(),
            objectStreams: fc.oneof(fc.anything(), fc.constantFrom('disable', 'preserve', 'generate', 'compact')),
            decodeLevel: fc.oneof(fc.anything(), fc.constantFrom('none', 'generalized', 'specialized', 'all', 'full')),
            password: fc.oneof(fc.anything(), fc.constantFrom('', 'user', 'owner')),
            preset: fc.oneof(fc.anything(), fc.constantFrom('text', 'image', '')),
            width: fc.oneof(fc.anything(), fc.integer({ min: -2, max: 20 })),
            height: fc.anything(),
            bitsPerComponent: fc.anything(),
            colorSpace: fc.anything(),
            filter: fc.anything(),
        },
        { requiredKeys: [] }
    )
);

/** A sequence of document operations with arbitrary (or valid) arguments. */
export const operationSequence = fc.array(
    fc.record({
        name: fc.constantFrom(...(Object.keys(DOCUMENT_OPERATIONS) as (keyof PdfDocument)[])),
        args: fc.option(fc.array(anyArgument, { maxLength: 4 }), { nil: undefined }),
    }),
    { minLength: 1, maxLength: 8 }
);

/** Run one step of an operationSequence and check the invariants. */
export function runStep(doc: PdfDocument, step: { name: keyof PdfDocument; args?: unknown[] }): void {
    const operation = DOCUMENT_OPERATIONS[step.name];
    expectNeverThrows(() => operation.call(doc, step.args ?? operation.validArgs));
}
