/**
 * filterContent, removeUnreferencedResources, removeDocumentParts and
 * the writePdf writer options against the real WASM binary (Node).
 *
 * content-filter.pdf is described in test/fixtures/generate-fixtures.mjs
 * (generateContentFilter). The filtered content is compared exactly: the
 * filter writes each kept operator on its own line, operands separated by
 * one space, tokens as written in the source.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { createQpdfImageStreams, type PdfDocument, type QpdfImageStreams } from '../../src/index.js';
import { loadFixture, readJson, unwrap, withRawWrapper } from './helpers.js';
import {
    CONTENT_FILTER_EXPECTED,
    CONTENT_FILTER_FIXTURE,
    observeContentFilter,
} from '../scenarios/content-filter-scenarios.mjs';

const lines = (...ops: string[]) => ops.join('\n') + '\n';

const FILTERED_PAGE_1 = lines(
    'q',
    '1 0 0 RG',
    '2 w',
    'Q',
    'q',
    '0 0 200 200 re',
    'W',
    'n',
    '/DeviceRGB cs',
    '0 0 1 sc',
    'Q',
    '0.5 g',
    '/P << /MCID 0 >> BDC',
    'BT',
    '/F1 12 Tf',
    '100 700 Td',
    '(Hello) Tj',
    '[ (Wor) -250 (ld) ] TJ',
    'ET',
    'EMC',
    'q',
    '2 0 0 2 0 0 cm',
    '/Fm1 Do',
    'Q',
    '/Fm1 Do',
    '1 0 0 1 0 0 cm',
    '50 50 m',
    '60 60 l',
    '70 70 80 80 90 90 c',
    'h',
    'W*',
    'n',
    'BT',
    '0 Tr',
    '/F1 10 Tf',
    '1 0 0 1 20 20 Tm',
    '(Clipped) Tj',
    'T*',
    "(next) '",
    'ET'
);

const FILTERED_PAGE_2 = lines('/Fm1 Do', 'BT', '/F1 12 Tf', '(Page two) Tj', '<50616765> Tj', '(a\\)b\\051) Tj', 'ET');
const FILTERED_FM1 = lines('BT', '/F1 8 Tf', '(Form text) Tj', 'ET', '/Fm2 Do');
const FILTERED_FM2 = lines('BT', '/F1 6 Tf', '(Nested) Tj', 'ET');
const UNUSED_FM3 = 'BT /F1 6 Tf (Unused) Tj ET';

interface WrittenObject {
    id: number;
    generation: number;
    /** Dictionary as written (whitespace collapsed) */
    dict: string;
}

/**
 * The objects of a PDF written without object streams, with their
 * dictionaries. QPDFWriter writes every object as `n g obj <<...>>`.
 */
function writtenObjects(pdf: Uint8Array): WrittenObject[] {
    const text = Buffer.from(pdf).toString('latin1');
    return [...text.matchAll(/(\d+) (\d+) obj\s*([\s\S]*?)(?=stream\r?\n|endobj)/g)].map((m) => ({
        id: Number(m[1]),
        generation: Number(m[2]),
        dict: m[3].replace(/\s+/g, ' ').trim(),
    }));
}

/** Decoded content of every page and every form XObject of a written PDF, in object order. */
function writtenContents(api: QpdfImageStreams, pdf: Uint8Array): { pages: string[]; forms: string[] } {
    const doc = unwrap(api.loadPdf(pdf));
    const decoded = (id: number, generation: number) =>
        Buffer.from(unwrap(doc.getImageStreamData(id, generation))).toString('latin1');
    const pages: string[] = [];
    const forms: string[] = [];
    for (const object of writtenObjects(pdf)) {
        if (/\/Type \/Page\b/.test(object.dict)) {
            const contents = /\/Contents (\d+) (\d+) R/.exec(object.dict);
            if (!contents) throw new Error(`page ${object.id} without a /Contents stream`);
            pages.push(decoded(Number(contents[1]), Number(contents[2])));
        } else if (/\/Subtype \/Form\b/.test(object.dict)) {
            forms.push(decoded(object.id, object.generation));
        }
    }
    doc.close();
    return { pages, forms };
}

describe('filterContent (real WASM, Node)', () => {
    let api: QpdfImageStreams;
    let doc: PdfDocument;

    beforeAll(async () => {
        api = await createQpdfImageStreams();
    });

    const open = (name = 'content-filter.pdf') => {
        doc = unwrap(api.loadPdf(loadFixture(name)));
        return doc;
    };
    const write = (target: PdfDocument) => unwrap(target.writePdf({ preserveEncryption: false }));

    it("preset 'text' reports every page, each drawn form once, and the operators kept and removed", () => {
        expect(unwrap(open().filterContent({ preset: 'text' }))).toEqual({
            pageStreams: 2,
            formStreams: 2,
            operatorsKept: 56,
            operatorsRemoved: 16,
        });
        doc.close();
    });

    it("preset 'text' keeps text, state, colour, marked content, clipping and form draws, nothing else", () => {
        unwrap(open().filterContent({ preset: 'text' }));
        const { pages, forms } = writtenContents(api, write(doc));
        expect(pages).toEqual([FILTERED_PAGE_1, FILTERED_PAGE_2]);
        // Fm1 (drawn on both pages), Fm2 (nested, filtered with the page's resources), Fm3 (never drawn: untouched)
        expect(forms.sort()).toEqual([FILTERED_FM1, FILTERED_FM2, UNUSED_FM3].sort());
        doc.close();
    });

    it('filtered content is a fixed point: filtering it again removes nothing and changes nothing', () => {
        unwrap(open().filterContent({ preset: 'text' }));
        const once = write(doc);
        doc.close();
        const again = unwrap(api.loadPdf(once));
        expect(unwrap(again.filterContent({ preset: 'text' }))).toMatchObject({ operatorsRemoved: 0, operatorsKept: 56 });
        expect(writtenContents(api, write(again))).toEqual(writtenContents(api, once));
        again.close();
    });

    it('resources stay until removeUnreferencedResources, which removes images and undrawn forms', () => {
        open();
        expect(unwrap(doc.getImages({ recursive: true })).map((image) => image.objId)).toEqual([9]);
        unwrap(doc.filterContent({ preset: 'text' }));
        expect(unwrap(doc.getImages({ recursive: true })).map((image) => image.objId)).toEqual([9]);

        unwrap(doc.removeUnreferencedResources());
        expect(unwrap(doc.getImages({ recursive: true }))).toEqual([]);
        const { pages, forms } = writtenContents(api, write(doc));
        expect(pages).toEqual([FILTERED_PAGE_1, FILTERED_PAGE_2]);
        expect(forms.sort()).toEqual([FILTERED_FM1, FILTERED_FM2].sort());
        doc.close();
    });

    it('removeUnreferencedResources keeps fonts in use and resource types qpdf does not handle', () => {
        open();
        unwrap(doc.filterContent({ preset: 'text' }));
        unwrap(doc.removeUnreferencedResources());
        const pageDicts = writtenObjects(write(doc))
            .filter((object) => /\/Type \/Page\b/.test(object.dict))
            .map((object) => object.dict);
        expect(pageDicts[0]).toMatch(/\/Font << \/F1 \d+ 0 R >>/);
        expect(pageDicts[0]).toMatch(/\/Shading << \/Sh1 \d+ 0 R >>/);
        expect(pageDicts[0]).not.toMatch(/\/Im1|\/Fm3/);
        doc.close();
    });

    it('content that cannot be read fails the call and leaves every page unchanged', () => {
        open('paint-unreadable-content.pdf');
        const before = write(doc);
        expect(doc.filterContent({ preset: 'text' })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
        const result = doc.filterContent({ preset: 'text' });
        expect(!result.ok && result.error).toMatch(/^Content cannot be read: /);
        const after = write(doc);
        // Pages 0 and 1 cannot be read at all; page 2 (well-formed) would have been filtered.
        const decodedPage2 = (pdf: Uint8Array) => {
            const reloaded = unwrap(api.loadPdf(pdf));
            const page = writtenObjects(pdf).filter((object) => /\/Type \/Page\b/.test(object.dict))[2];
            const [, id, gen] = /\/Contents (\d+) (\d+) R/.exec(page.dict) ?? [];
            const data = Buffer.from(unwrap(reloaded.getImageStreamData(Number(id), Number(gen)))).toString('latin1');
            reloaded.close();
            return data;
        };
        expect(decodedPage2(after)).toBe(decodedPage2(before));
        expect(decodedPage2(after)).toContain('/Im1 Do');
        doc.close();
    });

    it('every fixture is either filtered or rejected as unreadable, and stays loadable', () => {
        const manifest = readJson<{ fixtures: Record<string, unknown> }>('manifest.json');
        for (const name of Object.keys(manifest.fixtures)) {
            const fixture = unwrap(api.loadPdf(loadFixture(name)));
            const pagesBefore = unwrap(fixture.getPageCount());
            const result = fixture.filterContent({ preset: 'text' });
            if (!result.ok) expect(result.code, name).toBe('INVALID_INPUT');
            else expect(result.value.pageStreams, name).toBe(pagesBefore);
            const written = unwrap(fixture.writePdf({ preserveEncryption: false }));
            const reloaded = unwrap(api.loadPdf(written));
            expect(unwrap(reloaded.getPageCount()), name).toBe(pagesBefore);
            expect(unwrap(reloaded.getImages({ recursive: true })), name).toBeDefined();
            reloaded.close();
            fixture.close();
        }
    });

    it('an encrypted document is filtered once opened', () => {
        const encrypted = unwrap(api.loadPdfWithPassword(loadFixture('aes256-user.pdf'), 'geheim'));
        expect(encrypted.filterContent({ preset: 'text' }).ok).toBe(true);
        const reloaded = unwrap(api.loadPdf(unwrap(encrypted.writePdf({ preserveEncryption: false }))));
        expect(unwrap(reloaded.isEncrypted())).toBe(false);
        reloaded.close();
        encrypted.close();
    });

    it('validates the preset', () => {
        open();
        const invalid = { ok: false, code: 'INVALID_INPUT', error: 'Invalid option: preset must be one of text' };
        expect(doc.filterContent({ preset: 'image' as never })).toEqual(invalid);
        expect(doc.filterContent({} as never)).toEqual(invalid);
        expect(doc.filterContent(undefined as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
        doc.close();
    });

    it('the wrapper itself rejects an unknown preset as invalid_argument', async () => {
        const raw = await withRawWrapper((wrapper) => {
            wrapper.loadPdf(loadFixture('content-filter.pdf'));
            return wrapper.filterContent({ preset: 'image' });
        });
        expect(raw).toEqual({
            success: false,
            kind: 'invalid_argument',
            error: 'Unknown content filter preset: image',
        });
    });

    it('a closed document reports DISPOSED', () => {
        open().close();
        expect(doc.filterContent({ preset: 'text' })).toMatchObject({ ok: false, code: 'DISPOSED' });
        expect(doc.removeUnreferencedResources()).toMatchObject({ ok: false, code: 'DISPOSED' });
        expect(doc.removeDocumentParts([])).toMatchObject({ ok: false, code: 'DISPOSED' });
    });
});

describe('removeDocumentParts (real WASM, Node)', () => {
    let api: QpdfImageStreams;

    beforeAll(async () => {
        api = await createQpdfImageStreams();
    });

    const KEYS_BY_PART = {
        editorData: ['/PieceInfo'],
        thumbnails: ['/Thumb'],
        metadata: ['/Metadata'],
        structure: ['/StructTreeRoot', '/MarkInfo', '/StructParents'],
        embeddedFiles: ['/EmbeddedFiles'],
    } as const;
    const ALL_PARTS = Object.keys(KEYS_BY_PART) as (keyof typeof KEYS_BY_PART)[];

    const writtenText = (doc: PdfDocument) =>
        Buffer.from(unwrap(doc.writePdf({ preserveEncryption: false }))).toString('latin1');

    it('the fixture has every part before removal', () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        const text = writtenText(doc);
        for (const key of Object.values(KEYS_BY_PART).flat()) expect(text).toContain(key);
        doc.close();
    });

    it.each(ALL_PARTS)('%s removes its keys and nothing else', (part) => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        unwrap(doc.removeDocumentParts([part]));
        const text = writtenText(doc);
        for (const [other, keys] of Object.entries(KEYS_BY_PART)) {
            for (const key of keys) {
                if (other === part) expect(text, key).not.toContain(key);
                else expect(text, key).toContain(key);
            }
        }
        doc.close();
    });

    it('all parts together leave out the objects only they referred to', () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        const objectsBefore = writtenObjects(unwrap(doc.writePdf({ preserveEncryption: false }))).length;
        unwrap(doc.removeDocumentParts(ALL_PARTS));
        const written = unwrap(doc.writePdf({ preserveEncryption: false }));
        const dicts = writtenObjects(written).map((object) => object.dict);
        // private data, two metadata streams, struct tree root, name tree, file spec, embedded file, thumbnail
        expect(dicts.length).toBe(objectsBefore - 8);
        expect(dicts.some((dict) => /\/Type \/(Metadata|StructTreeRoot|Filespec|EmbeddedFile)\b/.test(dict))).toBe(false);
        expect(unwrap(unwrap(api.loadPdf(written)).getPageCount())).toBe(2);
        doc.close();
    });

    it('an empty list removes nothing', () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        unwrap(doc.removeDocumentParts([]));
        const text = writtenText(doc);
        for (const key of Object.values(KEYS_BY_PART).flat()) expect(text).toContain(key);
        doc.close();
    });

    it('an unknown part is rejected and removes nothing, in the TypeScript layer and in the wrapper', async () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        expect(doc.removeDocumentParts(['metadata', 'bogus' as never])).toEqual({
            ok: false,
            code: 'INVALID_INPUT',
            error: 'Invalid part: must be one of editorData, thumbnails, metadata, structure, embeddedFiles',
        });
        expect(doc.removeDocumentParts('metadata' as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
        expect(writtenText(doc)).toContain('/Metadata');
        doc.close();

        const raw = await withRawWrapper((wrapper) => {
            wrapper.loadPdf(loadFixture('content-filter.pdf'));
            const result = wrapper.removeDocumentParts(['metadata', 'bogus']);
            const written = Buffer.from(wrapper.writePdf({ preserveEncryption: false }) as Uint8Array).toString('latin1');
            return { result, keepsMetadata: written.includes('/Metadata') };
        });
        expect(raw).toEqual({
            result: { success: false, kind: 'invalid_argument', error: 'Unknown document part: bogus' },
            keepsMetadata: true,
        });
    });
});

describe('writePdf writer options (real WASM, Node)', () => {
    let api: QpdfImageStreams;

    beforeAll(async () => {
        api = await createQpdfImageStreams();
    });

    const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

    it("objectStreams 'generate' writes object streams and is smaller; content and pages are unchanged", () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        const plain = unwrap(doc.writePdf({ preserveEncryption: false }));
        const generated = unwrap(doc.writePdf({ preserveEncryption: false, objectStreams: 'generate' }));
        expect(latin1(plain)).not.toContain('/ObjStm');
        expect(latin1(generated)).toContain('/ObjStm');
        expect(generated.length).toBeLessThan(plain.length);

        // Same content: filtering the written file finds the same operators as filtering the original.
        const reloaded = unwrap(api.loadPdf(generated));
        expect(unwrap(reloaded.getPageCount())).toBe(2);
        expect(unwrap(reloaded.filterContent({ preset: 'text' }))).toEqual(unwrap(doc.filterContent({ preset: 'text' })));
        reloaded.close();
        doc.close();
    });

    it("without objectStreams qpdf's default applies (preserve): none stay none, existing ones stay", () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        for (const options of [{}, undefined, { objectStreams: 'preserve' as const }]) {
            expect(latin1(unwrap(doc.writePdf(options)))).not.toContain('/ObjStm');
        }
        const withObjectStreams = unwrap(api.loadPdf(unwrap(doc.writePdf({ objectStreams: 'generate' }))));
        expect(latin1(unwrap(withObjectStreams.writePdf()))).toContain('/ObjStm');
        expect(latin1(unwrap(withObjectStreams.writePdf({ objectStreams: 'preserve' })))).toContain('/ObjStm');
        expect(latin1(unwrap(withObjectStreams.writePdf({ objectStreams: 'disable' })))).not.toContain('/ObjStm');
        withObjectStreams.close();
        doc.close();
    });

    it("compressStreams false leaves uncompressed streams uncompressed; qpdf's default compresses them", () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        const flateStreams = (bytes: Uint8Array) => latin1(bytes).split('/FlateDecode').length - 1;
        const byDefault = unwrap(doc.writePdf());
        const uncompressed = unwrap(doc.writePdf({ compressStreams: false }));
        expect(flateStreams(uncompressed)).toBeLessThan(flateStreams(byDefault));
        expect(unwrap(doc.writePdf({ compressStreams: true }))).toEqual(byDefault);
        doc.close();
    });

    it('validates the options in the TypeScript layer', () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        expect(doc.writePdf({ objectStreams: 'compact' as never })).toEqual({
            ok: false,
            code: 'INVALID_INPUT',
            error: 'Invalid option: objectStreams must be one of preserve, disable, generate',
        });
        expect(doc.writePdf({ compressStreams: 'yes' as never })).toEqual({
            ok: false,
            code: 'INVALID_INPUT',
            error: 'Invalid option: compressStreams must be a boolean',
        });
        doc.close();
    });

    it('filter, cleanup and writing with object streams together: the result reloads with the same text content', () => {
        const doc = unwrap(api.loadPdf(loadFixture('content-filter.pdf')));
        const original = unwrap(doc.writePdf({ preserveEncryption: false, objectStreams: 'generate' }));
        unwrap(doc.filterContent({ preset: 'text' }));
        unwrap(doc.removeUnreferencedResources());
        unwrap(doc.removeDocumentParts(['editorData', 'thumbnails', 'metadata', 'structure', 'embeddedFiles']));
        const reduced = unwrap(doc.writePdf({ preserveEncryption: false, objectStreams: 'generate' }));
        expect(reduced.length).toBeLessThan(original.length);
        // The reduced file holds exactly the filtered content: filtering it again removes nothing.
        const reloaded = unwrap(api.loadPdf(reduced));
        expect(unwrap(reloaded.filterContent({ preset: 'text' }))).toEqual({
            pageStreams: 2,
            formStreams: 2,
            operatorsKept: 56,
            operatorsRemoved: 0,
        });
        expect(unwrap(reloaded.getImages({ recursive: true }))).toEqual([]);
        reloaded.close();
        doc.close();
    });
});

describe('Content filter scenario (real WASM, Node)', () => {
    it('is observed as CONTENT_FILTER_EXPECTED describes (the browser runs the same scenario)', async () => {
        const api = await createQpdfImageStreams();
        expect(observeContentFilter(api, loadFixture(CONTENT_FILTER_FIXTURE))).toEqual(CONTENT_FILTER_EXPECTED);
    });
});
