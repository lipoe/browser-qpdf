/**
 * Architecture rule of the package: the wrapper exposes qpdf's functionality
 * and hands settings through as qpdf names them, instead of inventing flags.
 *
 * 1. Settings cross into the C++ wrapper as ONE options object per call, with
 *    the keys of the public option type. No positional boolean or string
 *    flags, in the public API, in RawWrapper (src/raw.ts) or in the bound C++
 *    methods (src/wrapper.cpp).
 * 2. TypeScript and C++ know the same keys and the same allowed values.
 * 3. An option the caller leaves out reaches the wrapper as a left-out key:
 *    no default and no placeholder value is filled in on the way, so qpdf's
 *    own default applies.
 * 4. Deprecated methods are frozen: exactly the listed ones, signatures and
 *    bodies unchanged, no raw wrapper method of their own, each one
 *    delegating to its replacement with the same result.
 * 5. Options are named as in qpdf: the option keys are a frozen list, and
 *    each writePdf key is set through the QPDFWriter setter it names.
 *
 * The C++ side is read as text (it is not compiled for tests); the
 * TypeScript sides are read with the TypeScript compiler API. The real
 * binary is checked in test/integration/wrapper-boundary.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as fc from 'fast-check';
import { createQpdfImageStreams, type PdfDocument, type QpdfImageStreams } from '../../src/index.js';
import { DOCUMENT_PARTS, OPTION_KEYS, OPTION_VALUES } from '../../src/options.js';
import { RAW_ERROR_KINDS } from '../../src/errors.js';
import { mockWasm, resetMockWasm } from '../__mocks__/qpdf-image-stream.js';
import { DEPRECATED_OPERATIONS } from '../support/api-invariants.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (name: string) => readFileSync(resolve(SRC, name), 'utf8');

// ---------------------------------------------------------------------------
// Reading the sources
// ---------------------------------------------------------------------------

interface Param {
    name: string;
    type: string;
    optional: boolean;
}

interface Method {
    name: string;
    params: Param[];
    deprecated: boolean;
    signature: string;
}

/** The methods of an interface in a TypeScript source file. */
function interfaceMethods(file: string, interfaceName: string): Method[] {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    let found: ts.InterfaceDeclaration | undefined;
    source.forEachChild((node) => {
        if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) found = node;
    });
    if (!found) throw new Error(`interface ${interfaceName} not found in ${file}`);
    return found.members.filter(ts.isMethodSignature).map((member) => ({
        name: member.name.getText(source),
        params: member.parameters.map((p) => ({
            name: p.name.getText(source),
            type: p.type?.getText(source) ?? 'any',
            optional: p.questionToken !== undefined,
        })),
        deprecated: ts.getJSDocTags(member).some((tag) => tag.tagName.text === 'deprecated'),
        signature: member.getText(source).replace(/\s+/g, ' '),
    }));
}

/** raw method -> public option type, from the allKeysOf<T>() calls in src/options.ts. */
function optionTypeByRawMethod(): Record<string, string> {
    const text = read('options.ts');
    return Object.fromEntries([...text.matchAll(/^\s+(\w+): allKeysOf<(\w+)>\(\)/gm)].map((m) => [m[1], m[2]]));
}

const CPP = read('wrapper.cpp');

/** A `static std::vector<std::string> const NAME = {...};` list of wrapper.cpp. */
function cppStringList(name: string): string[] {
    const match = new RegExp(`static std::vector<std::string> const ${name} = \\{([^}]*)\\};`).exec(CPP);
    if (!match) throw new Error(`${name} not found in wrapper.cpp`);
    return [...match[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
}

/** A `static Choices<T> const NAME = {{"name", value}, ...};` table of wrapper.cpp: name -> qpdf value. */
function cppChoices(name: string): Record<string, string> {
    const match = new RegExp(`static Choices<\\w+> const ${name} = \\{([\\s\\S]*?)\\};`).exec(CPP);
    if (!match) throw new Error(`${name} not found in wrapper.cpp`);
    return Object.fromEntries([...match[1].matchAll(/\{"(\w+)", (\w+)\}/g)].map((m) => [m[1], m[2]]));
}

/** The methods bound in EMSCRIPTEN_BINDINGS: JS name -> C++ member name. */
function cppBindings(): Map<string, string> {
    const block = CPP.slice(CPP.indexOf('EMSCRIPTEN_BINDINGS'));
    return new Map([...block.matchAll(/\.function\("(\w+)", &QpdfWasmWrapper::(\w+)\)/g)].map((m) => [m[1], m[2]]));
}

interface CppMethod {
    params: Array<{ type: string; name: string }>;
    body: string;
}

/** Signature and body text of a member of QpdfWasmWrapper. */
function cppMethod(name: string): CppMethod {
    const signature = new RegExp(`^    (?:val|void|int|bool) ${name}\\(([^)]*)\\)`, 'm').exec(CPP);
    if (!signature) throw new Error(`member ${name} not found in wrapper.cpp`);
    const rest = CPP.slice(signature.index + signature[0].length);
    const next = /^    (?:\/\*\*|\/\/|(?:val|void|int|bool|template)\b)/m.exec(rest);
    const params = signature[1]
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p !== '')
        .map((p) => {
            const words = p.split(/\s+/);
            return { type: words.slice(0, -1).join(' '), name: words[words.length - 1] };
        });
    return { params, body: next ? rest.slice(0, next.index) : rest };
}

/** The keys a C++ method reads from one of its val parameters. */
function keysRead(body: string, param: string): string[] {
    const reader = /(?:boolOption|stringOption|positiveIntOption|choiceOption|nameOption|optionValue)\(\s*(\w+),\s*"(\w+)"/g;
    return [...body.matchAll(reader)].filter((m) => m[1] === param).map((m) => m[2]);
}

/** The *_KEYS list a C++ method checks one of its val parameters against. */
function keyListChecked(body: string, param: string): string | undefined {
    return new RegExp(`checkOptionKeys\\(\\s*${param},\\s*(\\w+_KEYS),`).exec(body)?.[1];
}

const sorted = (values: readonly string[]) => [...values].sort();

// ---------------------------------------------------------------------------
// The lists the rules are checked against
// ---------------------------------------------------------------------------

/**
 * Parameter types allowed in RawWrapper: object references and indices
 * (number), data (Uint8Array) and the options object (WireOptions). A boolean
 * or a single string is a flag: not allowed.
 */
const RAW_PARAM_TYPES = ['number', 'Uint8Array', 'WireOptions'];

/** Parameter types allowed in the public API besides an options type. */
const PUBLIC_PARAM_TYPES = ['number', 'Uint8Array'];

/**
 * The one method that takes a list of names instead of options: the parameter
 * and its raw and public types. Each further exception is a decision.
 */
const NAME_LIST_PARAMS: Record<string, { param: string; raw: string; public: string }> = {
    removeDocumentParts: { param: 'parts', raw: 'string[]', public: 'DocumentPart[]' },
};

/** Whether a parameter is the list of names `method` is allowed to take. */
const isNameList = (method: string, param: Param, side: 'raw' | 'public') =>
    NAME_LIST_PARAMS[method]?.param === param.name && NAME_LIST_PARAMS[method][side] === param.type;

/**
 * The deprecated methods and their signatures, frozen. Changing this list is a
 * decision about the public API, not a code change.
 */
const FROZEN_DEPRECATED: Record<string, string> = {
    loadPdfWithPassword: 'loadPdfWithPassword(data: Uint8Array, password: string): Result<PdfDocument>;',
    getImageStreamData: 'getImageStreamData(objId: number, generation: number): Result<Uint8Array>;',
    getRawImageStreamData: 'getRawImageStreamData(objId: number, generation: number): Result<Uint8Array>;',
};

/**
 * Their bodies in src/index.ts, frozen: one return of the replacement's
 * result. loadPdfWithPassword keeps its own password check for the error
 * message it has given since 0.1.0.
 */
const FROZEN_DEPRECATED_BODIES: Record<string, string> = {
    loadPdfWithPassword: '{ return guarded(() => validatePassword(password) ?? api.loadPdf(data, { password })); }',
    getImageStreamData: "{ return pdfDocument.getStreamData(objId, generation, { decodeLevel: 'all' }); }",
    getRawImageStreamData: '{ return pdfDocument.getRawStreamData(objId, generation); }',
};

/**
 * Every option key, frozen: a new key, or a renamed one, is a decision about
 * the public API, named as qpdf names the setting (rule 5).
 */
const FROZEN_OPTION_KEYS: Record<string, readonly string[]> = {
    loadPdf: ['password'],
    getImages: ['recursive'],
    getStreamData: ['decodeLevel'],
    replaceImageStream: ['width', 'height', 'bitsPerComponent', 'colorSpace', 'filter'],
    writePdf: ['preserveEncryption', 'compressStreams', 'objectStreams'],
    filterContent: ['preset'],
};

/**
 * The QPDFWriter setter behind each writePdf key, and the qpdf name the key
 * follows: the setter's, or the qpdf command-line option's where they differ.
 */
const WRITER_SETTINGS: Record<string, { setter: string; qpdfName: string }> = {
    preserveEncryption: { setter: 'setPreserveEncryption', qpdfName: 'setPreserveEncryption' },
    compressStreams: { setter: 'setCompressStreams', qpdfName: 'setCompressStreams' },
    objectStreams: { setter: 'setObjectStreamMode', qpdfName: '--object-streams' },
};

/** The option key a qpdf name gives: setFooBar and --foo-bar both give fooBar. */
const keyOf = (qpdfName: string) =>
    qpdfName.startsWith('--')
        ? qpdfName.slice(2).replace(/-(\w)/g, (_, c: string) => c.toUpperCase())
        : qpdfName.replace(/^set(\w)/, (_, c: string) => c.toLowerCase());

const RAW_METHODS = interfaceMethods('raw.ts', 'RawWrapper').filter((m) => m.name !== 'delete'); // delete: Embind
const PUBLIC_METHODS = [
    ...interfaceMethods('types.ts', 'PdfDocument'),
    ...interfaceMethods('types.ts', 'QpdfImageStreams'),
];
const OPTION_TYPES = optionTypeByRawMethod();
const BINDINGS = cppBindings();

/** The C++ val parameters of a bound method that RawWrapper declares as the options object. */
function settingsParams(js: string) {
    const raw = RAW_METHODS.find((m) => m.name === js)!;
    return cppMethod(BINDINGS.get(js)!).params.filter((_, i) => raw.params[i]?.type === 'WireOptions');
}

// ---------------------------------------------------------------------------
// 1. No positional flags
// ---------------------------------------------------------------------------

describe('Rule 1: settings cross as one options object, never as positional flags', () => {
    it('reads the sources it checks', () => {
        expect(RAW_METHODS.length).toBeGreaterThan(10);
        expect(PUBLIC_METHODS.length).toBeGreaterThan(10);
        expect(BINDINGS.size).toBe(RAW_METHODS.length);
        expect(Object.keys(OPTION_TYPES)).toEqual(Object.keys(OPTION_KEYS));
    });

    it('RawWrapper (src/raw.ts) declares exactly the methods bound in C++', () => {
        expect(sorted(RAW_METHODS.map((m) => m.name))).toEqual(sorted([...BINDINGS.keys()]));
    });

    it.each(RAW_METHODS.map((m) => [m.name, m] as const))(
        'RawWrapper.%s takes only references, data, names and one options object',
        (_name, method) => {
            for (const param of method.params) {
                const allowed = RAW_PARAM_TYPES.includes(param.type) || isNameList(method.name, param, 'raw');
                expect(allowed, `${method.name}(${param.name}: ${param.type})`).toBe(true);
            }
            const options = method.params.filter((p) => p.type === 'WireOptions');
            expect(options.length, `${method.name}: at most one options object`).toBeLessThanOrEqual(1);
            expect(options.length === 1, `${method.name}: takes options exactly if OPTION_KEYS lists it`).toBe(
                method.name in OPTION_KEYS
            );
            if (options.length === 1) expect(method.params[method.params.length - 1]).toBe(options[0]);
        }
    );

    it.each([...BINDINGS].map(([js, member]) => [js, member] as const))(
        'C++ %s takes only int and val, and checks every settings object against its key list',
        (js, member) => {
            const method = cppMethod(member);
            const raw = RAW_METHODS.find((m) => m.name === js)!;
            expect(method.params.map((p) => p.type), js).toEqual(
                raw.params.map((p) => (p.type === 'number' ? 'int' : 'val'))
            );
            for (const param of settingsParams(js)) {
                expect(keyListChecked(method.body, param.name), `${js}: checkOptionKeys(${param.name}, ...)`).toBeDefined();
            }
        }
    );

    it.each(PUBLIC_METHODS.filter((m) => !m.deprecated).map((m) => [m.name, m] as const))(
        'public %s takes no flags: references, data, part names, and settings in one options object',
        (_name, method) => {
            const optionTypes = Object.values(OPTION_TYPES);
            // Partial<T> of an option type is that option type (replaceImageStream since 0.1.0)
            const params = method.params.map((p) => ({ ...p, type: p.type.replace(/^Partial<(\w+)>$/, '$1') }));
            for (const param of params) {
                const allowed =
                    PUBLIC_PARAM_TYPES.includes(param.type) ||
                    optionTypes.includes(param.type) ||
                    isNameList(method.name, param, 'public');
                expect(allowed, `${method.name}(${param.name}: ${param.type})`).toBe(true);
            }
            const options = params.filter((p) => optionTypes.includes(p.type));
            expect(options.length, method.name).toBeLessThanOrEqual(1);
            if (options.length === 1) {
                expect(params[params.length - 1], `${method.name}: options come last`).toBe(options[0]);
                expect(OPTION_TYPES[method.name], `${method.name}: its options type is the one in OPTION_KEYS`).toBe(
                    options[0].type
                );
            }
        }
    );
});

// ---------------------------------------------------------------------------
// 2. Same keys and values in TypeScript and C++
// ---------------------------------------------------------------------------

describe('Rule 2: TypeScript and C++ know the same keys and values', () => {
    it.each(Object.entries(OPTION_KEYS))('%s: C++ checks and reads exactly the keys of OPTION_KEYS', (raw, keys) => {
        const method = cppMethod(BINDINGS.get(raw)!);
        const settings = settingsParams(raw);
        expect(settings).toHaveLength(1);
        const listName = keyListChecked(method.body, settings[0].name)!;
        expect(sorted(cppStringList(listName)), listName).toEqual(sorted(keys));
        expect(sorted(keysRead(method.body, settings[0].name)), `keys read in ${raw}`).toEqual(sorted(keys));
    });

    it('every *_KEYS list of the C++ wrapper belongs to an operation', () => {
        const declared = [...CPP.matchAll(/static std::vector<std::string> const (\w+_KEYS) =/g)].map((m) => m[1]);
        const used = Object.keys(OPTION_KEYS).map((raw) => {
            const method = cppMethod(BINDINGS.get(raw)!);
            return keyListChecked(method.body, settingsParams(raw)[0].name)!;
        });
        expect(sorted(declared)).toEqual(sorted(used));
    });

    it('decodeLevel: the qpdf decode levels, each name with the qpdf value of that name', () => {
        const choices = cppChoices('DECODE_LEVELS');
        expect(Object.keys(choices)).toEqual([...OPTION_VALUES.decodeLevel]);
        for (const [name, value] of Object.entries(choices)) expect(value, name).toBe(`qpdf_dl_${name}`);
    });

    it('objectStreams: the qpdf object stream modes, each name with the qpdf value of that name', () => {
        const choices = cppChoices('OBJECT_STREAM_MODES');
        expect(Object.keys(choices)).toEqual([...OPTION_VALUES.objectStreams]);
        for (const [name, value] of Object.entries(choices)) expect(value, name).toBe(`qpdf_o_${name}`);
    });

    it('preset: the presets contentFilterPreset defines', () => {
        const body = CPP.slice(CPP.indexOf('contentFilterPreset(std::string const& name)'));
        const presets = [...body.slice(0, body.indexOf('\n}\n')).matchAll(/name == "(\w+)"/g)].map((m) => m[1]);
        expect(sorted(presets)).toEqual(sorted(OPTION_VALUES.preset));
    });

    it('document parts: the parts the wrapper can remove', () => {
        expect(sorted(cppStringList('DOCUMENT_PARTS'))).toEqual(sorted(DOCUMENT_PARTS));
    });
});

// ---------------------------------------------------------------------------
// 3. Pass-through: what the caller sets arrives, nothing else
// ---------------------------------------------------------------------------

type OptionKey = (typeof OPTION_KEYS)[keyof typeof OPTION_KEYS][number];

/** A valid value for every option key (the type makes a new key fail to compile here). */
const VALID_VALUE: Record<OptionKey, fc.Arbitrary<unknown>> = {
    password: fc.string(),
    recursive: fc.boolean(),
    decodeLevel: fc.constantFrom(...OPTION_VALUES.decodeLevel),
    width: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
    height: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
    bitsPerComponent: fc.integer({ min: 1, max: 16 }),
    colorSpace: fc.constantFrom('/DeviceRGB', 'DeviceGray', '/Indexed', 'CalRGB'),
    filter: fc.constantFrom('/DCTDecode', 'FlateDecode', '/JPXDecode'),
    preserveEncryption: fc.boolean(),
    compressStreams: fc.boolean(),
    objectStreams: fc.constantFrom(...OPTION_VALUES.objectStreams),
    preset: fc.constantFrom(...OPTION_VALUES.preset),
};

/** Options with any subset of the keys of an operation (keys may also be explicitly undefined). */
function optionsOf(keys: readonly OptionKey[], required: readonly OptionKey[] = []) {
    return fc.record(
        Object.fromEntries(
            keys.map((key) => [
                key,
                required.includes(key) ? VALID_VALUE[key] : fc.option(VALID_VALUE[key], { nil: undefined }),
            ])
        ),
        { requiredKeys: required as never }
    ) as fc.Arbitrary<Record<string, unknown>>;
}

/** The public call behind each options-taking raw method. */
const CALLS: Record<keyof typeof OPTION_KEYS, (api: QpdfImageStreams, doc: PdfDocument, options: never) => unknown> = {
    loadPdf: (api, _doc, options) => api.loadPdf(new Uint8Array([1]), options),
    getImages: (_api, doc, options) => doc.getImages(options),
    getStreamData: (_api, doc, options) => doc.getStreamData(1, 0, options),
    replaceImageStream: (_api, doc, options) => doc.replaceImageStream(1, 0, new Uint8Array([1]), options),
    writePdf: (_api, doc, options) => doc.writePdf(options),
    filterContent: (_api, doc, options) => doc.filterContent(options),
};

/** What the wrapper must receive: the keys set to a value, with that value. */
const expectedWire = (options: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));

describe('Rule 3: the options a caller sets reach the wrapper unchanged, nothing else does', () => {
    let api: QpdfImageStreams;
    let doc: PdfDocument;

    beforeEach(async () => {
        resetMockWasm();
        api = await createQpdfImageStreams();
        const loaded = api.loadPdf(new Uint8Array([1]));
        if (!loaded.ok) throw new Error(loaded.error);
        doc = loaded.value;
    });

    it.each(Object.keys(OPTION_KEYS) as (keyof typeof OPTION_KEYS)[])(
        '%s: the wrapper receives exactly the keys set, with the values given',
        (raw) => {
            const required = raw === 'filterContent' ? (['preset'] as const) : [];
            fc.assert(
                fc.property(optionsOf(OPTION_KEYS[raw], required), (options) => {
                    let received: unknown = 'not called';
                    (mockWasm as Record<string, unknown>)[raw] = (...args: unknown[]) => {
                        received = args[args.length - 1];
                        return raw === 'writePdf' || raw === 'getStreamData' ? new Uint8Array(1) : { success: true };
                    };
                    CALLS[raw](api, doc, options as never);
                    expect(received).toStrictEqual(expectedWire(options));
                }),
                { numRuns: 200 }
            );
        }
    );

    it.each((Object.keys(OPTION_KEYS) as (keyof typeof OPTION_KEYS)[]).filter((raw) => raw !== 'filterContent'))(
        '%s without options: the wrapper receives an empty object (qpdf defaults)',
        (raw) => {
            let received: unknown = 'not called';
            (mockWasm as Record<string, unknown>)[raw] = (...args: unknown[]) => {
                received = args[args.length - 1];
                return raw === 'writePdf' || raw === 'getStreamData' ? new Uint8Array(1) : { success: true };
            };
            CALLS[raw](api, doc, undefined as never);
            expect(received).toStrictEqual({});
        }
    );

    it('keys outside the option type are not passed on', () => {
        let received: unknown;
        mockWasm.writePdf = (options: unknown) => {
            received = options;
            return new Uint8Array(1);
        };
        doc.writePdf({ compressStreams: false, linearize: true } as never);
        expect(received).toStrictEqual({ compressStreams: false });
    });
});

// ---------------------------------------------------------------------------
// 4. Deprecated methods are frozen
// ---------------------------------------------------------------------------

describe('Rule 4: deprecated methods are frozen and only delegate', () => {
    it('exactly the frozen methods are @deprecated, with unchanged signatures', () => {
        const deprecated = PUBLIC_METHODS.filter((m) => m.deprecated);
        expect(sorted(deprecated.map((m) => m.name))).toEqual(sorted(Object.keys(FROZEN_DEPRECATED)));
        for (const method of deprecated) expect(method.signature).toBe(FROZEN_DEPRECATED[method.name]);
        expect(sorted(Object.keys(DEPRECATED_OPERATIONS))).toEqual(sorted(Object.keys(FROZEN_DEPRECATED)));
    });

    it('no deprecated method has a wrapper method of its own', () => {
        for (const name of Object.keys(FROZEN_DEPRECATED)) {
            expect(BINDINGS.has(name), name).toBe(false);
            expect(RAW_METHODS.map((m) => m.name)).not.toContain(name);
        }
    });

    it('each deprecated method calls its replacement and never the wrapper, in its frozen body (src/index.ts)', () => {
        const source = ts.createSourceFile('index.ts', read('index.ts'), ts.ScriptTarget.Latest, true);
        const bodies = new Map<string, string>();
        const visit = (node: ts.Node) => {
            if (ts.isMethodDeclaration(node) && node.body) {
                bodies.set(node.name.getText(source), node.body.getText(source).replace(/\s+/g, ' '));
            }
            node.forEachChild(visit);
        };
        visit(source);
        expect(sorted(Object.keys(FROZEN_DEPRECATED_BODIES))).toEqual(sorted(Object.keys(FROZEN_DEPRECATED)));
        for (const [name, replacement] of Object.entries(DEPRECATED_OPERATIONS)) {
            const body = bodies.get(name);
            expect(body, name).toBe(FROZEN_DEPRECATED_BODIES[name]);
            expect(body, name).toMatch(new RegExp(`\\b(api|pdfDocument)\\.${replacement}\\(`));
            expect(body, name).not.toMatch(/\bwrapper\./);
        }
    });

    /** Any wrapper behavior: a value, an error object of any kind, an exception. */
    const wrapperBehavior = fc.oneof(
        fc.record({ throws: fc.constant(true), message: fc.string() }),
        fc.record({ throws: fc.constant(false), value: fc.constant(new Uint8Array([1, 2, 3])) }),
        fc.record({ throws: fc.constant(false), value: fc.anything() }),
        fc.record({
            throws: fc.constant(false),
            value: fc.record({ success: fc.constant(false), kind: fc.constantFrom(...RAW_ERROR_KINDS), error: fc.string() }),
        })
    );
    type Behavior = typeof wrapperBehavior extends fc.Arbitrary<infer T> ? T : never;

    /** Install `behavior` on raw method `raw` and record its calls. */
    function record(raw: string, behavior: Behavior): unknown[][] {
        const calls: unknown[][] = [];
        (mockWasm as Record<string, unknown>)[raw] = (...args: unknown[]) => {
            calls.push(args);
            if (behavior.throws) throw new Error(behavior.message);
            return behavior.value;
        };
        return calls;
    }

    /** Results compared by what a caller sees (a loaded document is compared by ok only). */
    const observed = (result: unknown) => {
        const r = result as { ok: boolean; value?: unknown };
        return r.ok && typeof r.value === 'object' && r.value !== null && 'close' in r.value ? { ok: true } : result;
    };

    const objRef = fc.oneof(fc.integer({ min: -2, max: 2 ** 31 + 1 }), fc.double(), fc.anything());

    it.each([
        [
            'getImageStreamData',
            (doc: PdfDocument, [objId, gen]: unknown[]) => doc.getImageStreamData(objId as never, gen as never),
            (doc: PdfDocument, [objId, gen]: unknown[]) =>
                doc.getStreamData(objId as never, gen as never, { decodeLevel: 'all' }),
        ],
        [
            'getRawImageStreamData',
            (doc: PdfDocument, [objId, gen]: unknown[]) => doc.getRawImageStreamData(objId as never, gen as never),
            (doc: PdfDocument, [objId, gen]: unknown[]) => doc.getRawStreamData(objId as never, gen as never),
        ],
    ] as const)('%s behaves exactly like its replacement', async (name, deprecated, replacement) => {
        const api = await createQpdfImageStreams();
        const raw = DEPRECATED_OPERATIONS[name];
        fc.assert(
            fc.property(fc.tuple(objRef, objRef), wrapperBehavior, fc.boolean(), (args, behavior, closed) => {
                resetMockWasm();
                const loaded = api.loadPdf(new Uint8Array([1]));
                if (!loaded.ok) throw new Error(loaded.error);
                if (closed) loaded.value.close();
                const oldCalls = record(raw, behavior);
                const oldResult = deprecated(loaded.value, args);
                const newCalls = record(raw, behavior);
                const newResult = replacement(loaded.value, args);
                expect(oldResult).toStrictEqual(newResult);
                expect(oldCalls).toStrictEqual(newCalls);
                loaded.value.close();
            }),
            { numRuns: 300 }
        );
    });

    it('loadPdfWithPassword behaves exactly like loadPdf(data, { password })', async () => {
        const api = await createQpdfImageStreams();
        const data = fc.oneof(fc.uint8Array({ maxLength: 4 }), fc.anything());
        fc.assert(
            fc.property(data, fc.string(), wrapperBehavior, (bytes, password, behavior) => {
                resetMockWasm();
                const oldCalls = record('loadPdf', behavior);
                const oldResult = api.loadPdfWithPassword(bytes as never, password);
                const newCalls = record('loadPdf', behavior);
                const newResult = api.loadPdf(bytes as never, { password });
                expect(observed(oldResult)).toStrictEqual(observed(newResult));
                expect(oldCalls).toStrictEqual(newCalls);
                for (const result of [oldResult, newResult]) if (result.ok) result.value.close();
            }),
            { numRuns: 300 }
        );
    });
});

// ---------------------------------------------------------------------------
// 5. Named as in qpdf
// ---------------------------------------------------------------------------

describe('Rule 5: options are named as in qpdf', () => {
    it('the option keys are exactly the frozen list', () => {
        expect(OPTION_KEYS).toStrictEqual(FROZEN_OPTION_KEYS);
    });

    it('each writePdf key is the name of its QPDFWriter setter or qpdf option', () => {
        expect(sorted(Object.keys(WRITER_SETTINGS))).toEqual(sorted(OPTION_KEYS.writePdf));
        for (const [key, { qpdfName }] of Object.entries(WRITER_SETTINGS)) expect(keyOf(qpdfName), key).toBe(key);
    });

    it('writePdf hands each key to the QPDFWriter setter it names, and sets nothing else', () => {
        const body = cppMethod(BINDINGS.get('writePdf')!).body;
        const setters = [...body.matchAll(/\bwriter\.(set\w+)\(([^;]*)\);/g)]
            .map((m) => ({ setter: m[1], argument: m[2] }))
            .filter((call) => call.setter !== 'setOutputMemory'); // where the output goes, not a setting
        expect(sorted(setters.map((c) => c.setter))).toEqual(sorted(Object.values(WRITER_SETTINGS).map((w) => w.setter)));
        for (const [key, { setter }] of Object.entries(WRITER_SETTINGS)) {
            const call = setters.find((c) => c.setter === setter)!;
            expect(call.argument, `${setter} gets ${key}`).toMatch(new RegExp(`\\b${key}\\b`));
        }
    });
});
