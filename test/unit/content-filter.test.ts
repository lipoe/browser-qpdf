/**
 * Unit tests for filterContent, removeUnreferencedResources,
 * removeDocumentParts and the writePdf writer options against the mocked WASM
 * module: validation, the wire format to the C++ wrapper and result mapping.
 * What the filter keeps is tested against the real binary
 * (test/integration/content-filter.test.ts).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createQpdfImageStreams, type PdfDocument } from '../../src/index.js';
import { mockWasm, resetMockWasm } from '../__mocks__/qpdf-image-stream.js';

async function openDocument(): Promise<PdfDocument> {
    const loaded = (await createQpdfImageStreams()).loadPdf(new Uint8Array([37, 80, 68, 70]));
    if (!loaded.ok) throw new Error(loaded.error);
    return loaded.value;
}

describe('filterContent', () => {
    beforeEach(() => resetMockWasm());

    it('passes the preset as options to the wrapper and returns its report', async () => {
        const calls: unknown[] = [];
        const report = { pageStreams: 3, formStreams: 1, operatorsKept: 10, operatorsRemoved: 4 };
        mockWasm.filterContent = (options: unknown) => {
            calls.push(options);
            return report;
        };
        const doc = await openDocument();
        expect(doc.filterContent({ preset: 'text' })).toEqual({ ok: true, value: report });
        expect(calls).toStrictEqual([{ preset: 'text' }]);
    });

    it.each([
        [{ preset: 'image' }],
        [{ preset: '' }],
        [{ preset: 1 }],
        [{}],
        [null],
        [undefined],
        ['text'],
    ])('rejects %j without calling the wrapper', async (options) => {
        let called = false;
        mockWasm.filterContent = () => {
            called = true;
            return { pageStreams: 0, formStreams: 0, operatorsKept: 0, operatorsRemoved: 0 };
        };
        const doc = await openDocument();
        expect(doc.filterContent(options as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
        expect(called).toBe(false);
    });

    it('maps wrapper errors: damaged_pdf and invalid_argument to INVALID_INPUT', async () => {
        const doc = await openDocument();
        mockWasm.filterContent = () => ({ success: false, kind: 'damaged_pdf', error: 'Content cannot be read: x' });
        expect(doc.filterContent({ preset: 'text' })).toEqual({
            ok: false,
            code: 'INVALID_INPUT',
            error: 'Content cannot be read: x',
        });
        mockWasm.filterContent = () => ({ success: false, kind: 'invalid_argument', error: 'Unknown preset' });
        expect(doc.filterContent({ preset: 'text' })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    });
});

describe('removeUnreferencedResources', () => {
    beforeEach(() => resetMockWasm());

    it('returns ok without a value, or the mapped error', async () => {
        const doc = await openDocument();
        expect(doc.removeUnreferencedResources()).toEqual({ ok: true, value: undefined });
        mockWasm.removeUnreferencedResources = () => ({ success: false, kind: 'unknown', error: 'boom' });
        expect(doc.removeUnreferencedResources()).toEqual({ ok: false, code: 'UNKNOWN', error: 'boom' });
    });
});

describe('removeDocumentParts', () => {
    beforeEach(() => resetMockWasm());

    it('passes a copy of the parts to the wrapper', async () => {
        const calls: unknown[] = [];
        mockWasm.removeDocumentParts = (parts: unknown) => {
            calls.push(parts);
            return { success: true };
        };
        const doc = await openDocument();
        const parts: ('metadata' | 'structure')[] = ['metadata', 'structure'];
        expect(doc.removeDocumentParts(parts)).toEqual({ ok: true, value: undefined });
        expect(calls).toEqual([['metadata', 'structure']]);
        expect(calls[0]).not.toBe(parts);
    });

    it('accepts every part and an empty list', async () => {
        const doc = await openDocument();
        expect(
            doc.removeDocumentParts(['editorData', 'thumbnails', 'metadata', 'structure', 'embeddedFiles']).ok
        ).toBe(true);
        expect(doc.removeDocumentParts([]).ok).toBe(true);
    });

    it.each([[['bogus']], [['metadata', 1]], ['metadata'], [null], [undefined], [{ 0: 'metadata', length: 1 }]])(
        'rejects %j without calling the wrapper',
        async (parts) => {
            let called = false;
            mockWasm.removeDocumentParts = () => {
                called = true;
                return { success: true };
            };
            const doc = await openDocument();
            expect(doc.removeDocumentParts(parts as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
            expect(called).toBe(false);
        }
    );
});

describe('writePdf writer options (qpdf QPDFWriter settings)', () => {
    beforeEach(() => resetMockWasm());

    it('passes exactly the given settings to the wrapper; an absent one leaves qpdf at its default', async () => {
        const calls: unknown[] = [];
        mockWasm.writePdf = (options: unknown) => {
            calls.push(options);
            return new Uint8Array([1]);
        };
        const doc = await openDocument();
        doc.writePdf();
        doc.writePdf({ compressStreams: false });
        doc.writePdf({ objectStreams: 'generate' });
        doc.writePdf({ preserveEncryption: false, compressStreams: true, objectStreams: 'disable' });
        expect(calls).toStrictEqual([
            {},
            { compressStreams: false },
            { objectStreams: 'generate' },
            { preserveEncryption: false, compressStreams: true, objectStreams: 'disable' },
        ]);
    });

    it.each([
        [{ compressStreams: 1 }, 'Invalid option: compressStreams must be a boolean'],
        [{ compressStreams: 'true' }, 'Invalid option: compressStreams must be a boolean'],
        [{ objectStreams: 'compact' }, 'Invalid option: objectStreams must be one of preserve, disable, generate'],
        [{ objectStreams: true }, 'Invalid option: objectStreams must be one of preserve, disable, generate'],
    ])('rejects %j without calling the wrapper', async (options, error) => {
        let called = false;
        mockWasm.writePdf = () => {
            called = true;
            return new Uint8Array([1]);
        };
        const doc = await openDocument();
        expect(doc.writePdf(options as never)).toEqual({ ok: false, code: 'INVALID_INPUT', error });
        expect(called).toBe(false);
    });
});
