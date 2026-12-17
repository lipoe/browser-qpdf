/**
 * Mock of the Emscripten-generated WASM glue module.
 *
 * This mock exposes a configurable MockQpdfWasmWrapper class whose methods
 * can be controlled via the exported `mockWasm` object. Tests import `mockWasm`
 * to set up return values and assertions. The methods mirror RawWrapper
 * (src/raw.ts): settings arrive as one options object.
 */

/** Mock function references - tests configure these to control behavior */
export const mockWasm = {
    loadPdf: null,
    getImages: null,
    getStreamData: null,
    getRawStreamData: null,
    readImage: null,
    replaceImageStream: null,
    isEncrypted: null,
    writePdf: null,
    close: null,
    getPageCount: null,
    getPageInfo: null,
    getImagePaints: null,
    filterContent: null,
    removeUnreferencedResources: null,
    removeDocumentParts: null,
    delete: null,
};

class MockQpdfWasmWrapper {
    loadPdf(data, options) {
        if (mockWasm.loadPdf) return mockWasm.loadPdf(data, options);
        return { success: true };
    }
    getImages(options) {
        if (mockWasm.getImages) return mockWasm.getImages(options);
        return [];
    }
    getStreamData(objId, gen, options) {
        if (mockWasm.getStreamData) return mockWasm.getStreamData(objId, gen, options);
        return new Uint8Array(0);
    }
    getRawStreamData(objId, gen) {
        if (mockWasm.getRawStreamData) return mockWasm.getRawStreamData(objId, gen);
        return new Uint8Array(0);
    }
    readImage(objId, gen) {
        if (mockWasm.readImage) return mockWasm.readImage(objId, gen);
        return { data: new Uint8Array(0), encoding: { kind: 'samples' } };
    }
    getPageInfo(index) {
        if (mockWasm.getPageInfo) return mockWasm.getPageInfo(index);
        return { index, mediaBox: { x: 0, y: 0, width: 1, height: 1 }, rotate: 0, userUnit: 1 };
    }
    getImagePaints(index) {
        if (mockWasm.getImagePaints) return mockWasm.getImagePaints(index);
        return [];
    }
    filterContent(options) {
        if (mockWasm.filterContent) return mockWasm.filterContent(options);
        return { pageStreams: 1, formStreams: 0, operatorsKept: 0, operatorsRemoved: 0 };
    }
    removeUnreferencedResources() {
        if (mockWasm.removeUnreferencedResources) return mockWasm.removeUnreferencedResources();
        return { success: true };
    }
    removeDocumentParts(parts) {
        if (mockWasm.removeDocumentParts) return mockWasm.removeDocumentParts(parts);
        return { success: true };
    }
    replaceImageStream(objId, gen, data, metadata) {
        if (mockWasm.replaceImageStream) return mockWasm.replaceImageStream(objId, gen, data, metadata);
        return { success: true };
    }
    isEncrypted() {
        if (mockWasm.isEncrypted) return mockWasm.isEncrypted();
        return false;
    }
    writePdf(options) {
        if (mockWasm.writePdf) return mockWasm.writePdf(options);
        return new Uint8Array(0);
    }
    close() {
        if (mockWasm.close) return mockWasm.close();
    }
    getPageCount() {
        if (mockWasm.getPageCount) return mockWasm.getPageCount();
        return 1;
    }
    delete() {
        if (mockWasm.delete) return mockWasm.delete();
    }
}

export default async function createQpdfModule(_options) {
    return {
        QpdfWasmWrapper: MockQpdfWasmWrapper,
    };
}

/** Reset all mock functions to their defaults (null). */
export function resetMockWasm() {
    for (const key of Object.keys(mockWasm)) mockWasm[key] = null;
}
