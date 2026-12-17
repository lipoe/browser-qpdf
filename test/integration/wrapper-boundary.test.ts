/**
 * The wrapper boundary against the real WASM binary (Node); the structural
 * rules are in test/unit/wrapper-boundary.test.ts.
 *
 * - The C++ wrapper itself rejects options it does not know: an unknown key,
 *   a value of the wrong type or an unknown name is invalid_argument, also
 *   when the TypeScript layer is bypassed.
 * - An omitted option leaves qpdf's default: the call without the key equals
 *   the call with qpdf's default value.
 * - Each deprecated method returns what its replacement returns, on every
 *   fixture.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readdirSync } from 'node:fs';
import { createQpdfImageStreams, type DecodeLevel, type QpdfImageStreams } from '../../src/index.js';
import { OPTION_KEYS } from '../../src/options.js';
import { FIXTURES_DIR, loadFixture, readJson, unwrap, withRawWrapper, type RawWrapper } from './helpers.js';

type Raw = keyof typeof OPTION_KEYS;

/** Calls each options-taking raw method on a loaded document (loadPdf: on a fresh wrapper). */
const CALL: Record<Raw, (w: RawWrapper, options: unknown) => unknown> = {
    loadPdf: (w, options) => w.loadPdf(loadFixture('multi-image.pdf'), options as never),
    getImages: (w, options) => w.getImages(options as never),
    getStreamData: (w, options) => w.getStreamData(5, 0, options as never),
    replaceImageStream: (w, options) => w.replaceImageStream(5, 0, new Uint8Array(3), options as never),
    writePdf: (w, options) => w.writePdf(options as never),
    filterContent: (w, options) => w.filterContent(options as never),
};

/** A value of the wrong type (or an unknown name) for every key. */
const WRONG_VALUE: Record<(typeof OPTION_KEYS)[Raw][number], unknown> = {
    password: 1,
    recursive: 'true',
    decodeLevel: 'full',
    width: 'x',
    height: 1.5,
    bitsPerComponent: 0,
    colorSpace: 5,
    filter: '',
    preserveEncryption: 0,
    compressStreams: 'false',
    objectStreams: 'compact',
    preset: 'image',
};

async function rawCall(raw: Raw, options: unknown) {
    return withRawWrapper((w) => {
        if (raw !== 'loadPdf') w.loadPdf(loadFixture('multi-image.pdf'), {});
        return CALL[raw](w, options);
    });
}

describe('The C++ wrapper rejects options it does not know (real WASM, TypeScript layer bypassed)', () => {
    it.each(Object.keys(OPTION_KEYS) as Raw[])('%s: an unknown key is invalid_argument', async (raw) => {
        expect(await rawCall(raw, { ...(raw === 'filterContent' ? { preset: 'text' } : {}), bogus: true })).toMatchObject({
            success: false,
            kind: 'invalid_argument',
            error: expect.stringContaining('unknown key bogus'),
        });
    });

    it.each(Object.keys(OPTION_KEYS) as Raw[])('%s: options that are not an object are invalid_argument', async (raw) => {
        for (const options of [null, 5, 'x', [], true]) {
            expect(await rawCall(raw, options), JSON.stringify(options)).toMatchObject({
                success: false,
                kind: 'invalid_argument',
            });
        }
    });

    it.each(
        (Object.entries(OPTION_KEYS) as [Raw, readonly (keyof typeof WRONG_VALUE)[]][]).flatMap(([raw, keys]) =>
            keys.map((key) => [raw, key] as const)
        )
    )('%s: a wrong value for %s is invalid_argument', async (raw, key) => {
        const base = raw === 'filterContent' ? { preset: 'text' } : {};
        expect(await rawCall(raw, { ...base, [key]: WRONG_VALUE[key] })).toMatchObject({
            success: false,
            kind: 'invalid_argument',
            error: expect.stringContaining(key),
        });
    });
});

const PDFS = readdirSync(FIXTURES_DIR).filter((name) => name.endsWith('.pdf'));
const ENCRYPTED = readJson<{ fixtures: Record<string, { userPassword: string }> }>('encrypted-manifest.json').fixtures;

describe('Omitted options leave qpdf defaults; deprecated methods equal their replacements (real WASM)', () => {
    let api: QpdfImageStreams;

    beforeAll(async () => {
        api = await createQpdfImageStreams();
    });

    /** Every loadable fixture with the password it needs. */
    const openAll = () =>
        PDFS.flatMap((name) => {
            const loaded = api.loadPdf(loadFixture(name), { password: ENCRYPTED[name]?.userPassword ?? '' });
            return loaded.ok ? [{ name, doc: loaded.value }] : [];
        });

    it('finds fixtures to compare on', () => {
        const docs = openAll();
        expect(docs.length).toBeGreaterThan(30);
        docs.forEach(({ doc }) => doc.close());
    });

    it('getImages() equals getImages({ recursive: false })', () => {
        for (const { name, doc } of openAll()) {
            expect(doc.getImages(), name).toEqual(doc.getImages({ recursive: false }));
            expect(doc.getImages({}), name).toEqual(doc.getImages({ recursive: false }));
            doc.close();
        }
    });

    it("getStreamData without decodeLevel equals decodeLevel 'generalized'", () => {
        let compared = 0;
        for (const { name, doc } of openAll()) {
            for (const image of unwrap(doc.getImages({ recursive: true }))) {
                const ref = `${name} ${image.objId} ${image.generation}`;
                expect(doc.getStreamData(image.objId, image.generation), ref).toEqual(
                    doc.getStreamData(image.objId, image.generation, { decodeLevel: 'generalized' })
                );
                compared++;
            }
            doc.close();
        }
        expect(compared).toBeGreaterThan(50);
    });

    it("getImageStreamData equals getStreamData(..., { decodeLevel: 'all' }); getRawImageStreamData equals getRawStreamData", () => {
        let compared = 0;
        for (const { name, doc } of openAll()) {
            for (const image of unwrap(doc.getImages({ recursive: true }))) {
                const ref = `${name} ${image.objId} ${image.generation}`;
                expect(doc.getImageStreamData(image.objId, image.generation), ref).toEqual(
                    doc.getStreamData(image.objId, image.generation, { decodeLevel: 'all' })
                );
                expect(doc.getRawImageStreamData(image.objId, image.generation), ref).toEqual(
                    doc.getRawStreamData(image.objId, image.generation)
                );
                compared++;
            }
            doc.close();
        }
        expect(compared).toBeGreaterThan(50);
    });

    it('getRawStreamData returns the stored bytes; qpdf level none is not offered, in TypeScript or in the wrapper', async () => {
        const doc = unwrap(api.loadPdf(loadFixture('jpeg-compressed.pdf')));
        const [jpeg] = unwrap(doc.getImages());
        const stored = unwrap(doc.getRawStreamData(jpeg.objId, jpeg.generation));
        expect([...stored.subarray(0, 2)]).toEqual([0xff, 0xd8]); // JPEG SOI: DCTDecode not removed
        expect(doc.getStreamData(jpeg.objId, jpeg.generation, { decodeLevel: 'none' as never })).toEqual({
            ok: false,
            code: 'INVALID_INPUT',
            error: 'Invalid option: decodeLevel must be one of generalized, specialized, all',
        });
        doc.close();
        const raw = await withRawWrapper((wrapper) => {
            wrapper.loadPdf(loadFixture('decode-levels.pdf'), {});
            return wrapper.getStreamData(5, 0, { decodeLevel: 'none' });
        });
        expect(raw).toMatchObject({ success: false, kind: 'invalid_argument', error: expect.stringContaining('none') });
    });

    it('each decode level removes exactly the filters qpdf gives it', () => {
        // decode-levels.pdf: 5 unfiltered, 6 Flate, 7 RunLength, 8 DCT (generate-fixtures.mjs)
        const doc = unwrap(api.loadPdf(loadFixture('decode-levels.pdf')));
        const decodes = (objId: number, decodeLevel?: DecodeLevel) => {
            const result = doc.getStreamData(objId, 0, decodeLevel === undefined ? undefined : { decodeLevel });
            if (!result.ok) return false;
            return objId === 8 || Buffer.from(result.value).toString('latin1') === 'Decode levels';
        };
        const levels = [undefined, 'generalized', 'specialized', 'all'] as const;
        expect(Object.fromEntries(levels.map((level) => [String(level), [5, 6, 7, 8].map((id) => decodes(id, level))]))).toEqual({
            undefined: [true, true, false, false], // qpdf's default: generalized
            generalized: [true, true, false, false],
            specialized: [true, true, true, false],
            all: [true, true, true, true],
        });
        doc.close();
    });

    it.each([...Object.entries(ENCRYPTED), ['multi-image.pdf', { userPassword: '' }] as const])(
        'loadPdfWithPassword equals loadPdf(data, { password }) for %s',
        (name, { userPassword }) => {
            for (const password of [userPassword, 'wrong', '']) {
                const deprecated = api.loadPdfWithPassword(loadFixture(name), password);
                const replacement = api.loadPdf(loadFixture(name), { password });
                expect(deprecated.ok, `${name} / ${password}`).toBe(replacement.ok);
                if (deprecated.ok && replacement.ok) {
                    expect(unwrap(deprecated.value.getImages())).toEqual(unwrap(replacement.value.getImages()));
                    deprecated.value.close();
                    replacement.value.close();
                } else {
                    expect(deprecated).toEqual(replacement);
                }
            }
        }
    );
});
