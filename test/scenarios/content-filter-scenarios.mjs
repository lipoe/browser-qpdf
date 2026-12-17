/**
 * Environment-independent content filter scenario.
 *
 * Reduces content-filter.pdf to its text content the way a consumer would
 * (filterContent, removeUnreferencedResources, removeDocumentParts,
 * writePdf with object streams), reloads the result and filters it again. The same
 * observation runs in Node (Vitest), in a browser page and in a Web Worker
 * (Playwright) and is compared with CONTENT_FILTER_EXPECTED.
 *
 * Plain ESM without Node APIs so it can be served to the browser as-is.
 */

export const CONTENT_FILTER_FIXTURE = 'content-filter.pdf';

const ALL_PARTS = ['editorData', 'thumbnails', 'metadata', 'structure', 'embeddedFiles'];

/** What the scenario observes on content-filter.pdf (see test/integration/content-filter.test.ts). */
export const CONTENT_FILTER_EXPECTED = {
    first: { pageStreams: 2, formStreams: 2, operatorsKept: 56, operatorsRemoved: 16 },
    imagesAfterCleanup: 0,
    reducedIsSmaller: true,
    reducedHasObjectStreams: true,
    reloaded: { pageCount: 2, images: 0 },
    second: { pageStreams: 2, formStreams: 2, operatorsKept: 56, operatorsRemoved: 0 },
};

const value = (result) => (result.ok ? result.value : { error: result.code });

/** Observe the scenario through the public API. */
export function observeContentFilter(api, bytes) {
    const doc = api.loadPdf(bytes).value;
    const reloadedDoc = { current: null };
    try {
        const original = value(doc.writePdf({ preserveEncryption: false, objectStreams: 'generate' }));
        const first = value(doc.filterContent({ preset: 'text' }));
        value(doc.removeUnreferencedResources());
        const imagesAfterCleanup = value(doc.getImages({ recursive: true })).length;
        value(doc.removeDocumentParts(ALL_PARTS));
        const reduced = value(doc.writePdf({ preserveEncryption: false, objectStreams: 'generate' }));
        const reducedText = new TextDecoder('latin1').decode(reduced);

        reloadedDoc.current = api.loadPdf(reduced).value;
        const reloaded = {
            pageCount: value(reloadedDoc.current.getPageCount()),
            images: value(reloadedDoc.current.getImages({ recursive: true })).length,
        };
        const second = value(reloadedDoc.current.filterContent({ preset: 'text' }));
        return {
            first,
            imagesAfterCleanup,
            reducedIsSmaller: reduced.length < original.length,
            reducedHasObjectStreams: reducedText.includes('/ObjStm'),
            reloaded,
            second,
        };
    } finally {
        reloadedDoc.current?.close();
        doc.close();
    }
}

/**
 * @param api - QpdfImageStreams instance
 * @param readFixture - (fileName) => Uint8Array (sync) or Promise<Uint8Array>
 */
export async function runContentFilterScenarios(api, readFixture) {
    return observeContentFilter(api, await readFixture(CONTENT_FILTER_FIXTURE));
}
