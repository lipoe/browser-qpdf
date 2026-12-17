/**
 * qpdf WASM Wrapper for Image Stream Manipulation
 *
 * Thin C++ wrapper using Emscripten Embind to expose qpdf's library API
 * to JavaScript/TypeScript. Uses emscripten::val for input (Uint8Array from JS)
 * and typed_memory_view for zero-copy binary output.
 *
 * Operations:
 * 1. Load a PDF from a Uint8Array (with optional password)
 * 2. Enumerate image XObjects (with metadata)
 * 3. Read decoded or raw image stream data
 * 4. Replace image stream data with new content and metadata
 * 5. Write the modified PDF to a Uint8Array
 * 6. Explicit close() for memory management
 * 7. Report page facts and where each page paints its image XObjects
 * 8. Filter content streams by operator category (presets), remove
 *    unreferenced resources and parts the display does not need
 *
 * The wrapper catches all C++ exceptions at the boundary and returns
 * structured result objects {success, kind, error} to JavaScript.
 */

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <qpdf/QPDF.hh>
#include <qpdf/QPDFExc.hh>
#include <qpdf/QPDFMatrix.hh>
#include <qpdf/QPDFObjGen.hh>
#include <qpdf/QPDFPageDocumentHelper.hh>
#include <qpdf/QPDFPageObjectHelper.hh>
#include <qpdf/QPDFWriter.hh>
#include <qpdf/QPDFTokenizer.hh>
#include <qpdf/Pl_Buffer.hh>
#include <qpdf/Buffer.hh>
#include <qpdf/QIntC.hh>
#include <qpdf/QUtil.hh>
#include <qpdf/RandomDataProvider.hh>

#include <emscripten/em_js.h>

#include <algorithm>
#include <cmath>
#include <map>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>
#include <cstring>
#include <set>

using namespace emscripten;

// --- Random data source ---
//
// qpdf needs cryptographically secure random bytes for AES (IVs) and AES-256
// (key derivation). Its default source reads /dev/urandom, which does not exist
// in this filesystem-free WASM build. The Web Crypto API is available in
// browsers, Web Workers and Node >= 18 via globalThis.crypto.

// Fills `len` bytes at `data` from crypto.getRandomValues (max 65536 bytes per
// call). Returns 0 if no Web Crypto implementation is available.
EM_JS(int, fill_with_web_crypto_random, (unsigned char* data, size_t len), {
    var webCrypto = globalThis['crypto'];
    if (!webCrypto || typeof webCrypto['getRandomValues'] !== 'function') {
        return 0;
    }
    for (var offset = 0; offset < len; offset += 65536) {
        var end = Math.min(offset + 65536, len);
        webCrypto['getRandomValues'](HEAPU8.subarray(data + offset, data + end));
    }
    return 1;
});

class WebCryptoRandomDataProvider : public RandomDataProvider {
public:
    void provideRandomData(unsigned char* data, size_t len) override {
        if (!fill_with_web_crypto_random(data, len)) {
            throw std::runtime_error(
                "no secure random source available: globalThis.crypto.getRandomValues is missing");
        }
    }
};

// Registered once at module initialization, before any QPDF instance exists.
static WebCryptoRandomDataProvider webCryptoRandomDataProvider;
[[maybe_unused]] static bool const webCryptoRandomDataProviderRegistered =
    (QUtil::setRandomDataProvider(&webCryptoRandomDataProvider), true);

// --- Helper: create a success result ---
static val makeSuccess() {
    val result = val::object();
    result.set("success", true);
    return result;
}

// --- Error results ---
//
// Every error carries a technical `kind` derived from the exception type, so
// the TypeScript layer can map errors to stable codes without parsing texts:
//   password          QPDFExc with qpdf_e_password
//   damaged_pdf       QPDFExc with qpdf_e_damaged_pdf (input is not a readable PDF)
//   invalid_argument  caller passed an object reference that is not a stream
//   disposed          close() was already called
//   unknown           anything else

static val makeError(std::string const& message, char const* kind) {
    val result = val::object();
    result.set("success", false);
    result.set("kind", val(kind));
    result.set("error", val(message));
    return result;
}

static char const* errorKindOf(QPDFExc const& e) {
    switch (e.getErrorCode()) {
    case qpdf_e_password:
        return "password";
    case qpdf_e_damaged_pdf:
        return "damaged_pdf";
    default:
        return "unknown";
    }
}

static val makeDisposedError() {
    return makeError("Instance has been disposed", "disposed");
}

static val makeNoPdfError() {
    return makeError("No PDF loaded", "unknown");
}

// --- Options at the boundary ---
//
// Settings cross from JavaScript into the wrapper as one object per call,
// never as positional flags or placeholder values. Each operation names the
// keys it knows in a *_KEYS list (test/unit/wrapper-boundary.test.ts compares
// these lists with the TypeScript option types). A key that is absent means:
// qpdf's default, the setter is not called. An unknown key or a value of the
// wrong type is invalid_argument.

// Thrown for an argument the wrapper rejects; reported as invalid_argument.
struct InvalidArgument : std::runtime_error {
    using std::runtime_error::runtime_error;
};

// Rejects keys of `options` that are not in `known`. `options` may be
// undefined (no settings).
static void checkOptionKeys(val const& options, std::vector<std::string> const& known, char const* what) {
    if (options.isUndefined()) {
        return;
    }
    if (options.typeOf().as<std::string>() != "object" || options.isNull() || options.isArray()) {
        throw InvalidArgument(std::string(what) + " must be an object");
    }
    val keys = val::global("Object").call<val>("keys", options);
    unsigned int const length = keys["length"].as<unsigned int>();
    for (unsigned int i = 0; i < length; ++i) {
        std::string key = keys[i].as<std::string>();
        if (std::find(known.begin(), known.end(), key) == known.end()) {
            throw InvalidArgument(std::string(what) + ": unknown key " + key);
        }
    }
}

// The value of a key that is present (and not undefined).
static std::optional<val> optionValue(val const& options, char const* key) {
    if (options.isUndefined() || !options.hasOwnProperty(key) || options[key].isUndefined()) {
        return std::nullopt;
    }
    return options[key];
}

static std::optional<bool> boolOption(val const& options, char const* key) {
    auto value = optionValue(options, key);
    if (!value) {
        return std::nullopt;
    }
    if (value->typeOf().as<std::string>() != "boolean") {
        throw InvalidArgument(std::string(key) + " must be a boolean");
    }
    return value->as<bool>();
}

static std::optional<std::string> stringOption(val const& options, char const* key) {
    auto value = optionValue(options, key);
    if (!value) {
        return std::nullopt;
    }
    if (!value->isString()) {
        throw InvalidArgument(std::string(key) + " must be a string");
    }
    return value->as<std::string>();
}

static std::optional<int> positiveIntOption(val const& options, char const* key) {
    auto value = optionValue(options, key);
    if (!value) {
        return std::nullopt;
    }
    if (value->typeOf().as<std::string>() != "number") {
        throw InvalidArgument(std::string(key) + " must be a number");
    }
    double const number = value->as<double>();
    if (number < 1 || number > 2147483647.0 || number != std::floor(number)) {
        throw InvalidArgument(std::string(key) + " must be an integer from 1 to 2^31-1");
    }
    return static_cast<int>(number);
}

// A string option whose value must be one of `names`; returns its index.
// The allowed values of an option, each name with the qpdf value it stands for.
template <typename T>
using Choices = std::vector<std::pair<std::string, T>>;

template <typename T>
static std::optional<T> choiceOption(val const& options, char const* key, Choices<T> const& choices) {
    auto value = stringOption(options, key);
    if (!value) {
        return std::nullopt;
    }
    for (auto const& [name, choice] : choices) {
        if (name == *value) {
            return choice;
        }
    }
    throw InvalidArgument(std::string(key) + ": unknown value " + *value);
}

// A PDF name, with or without leading slash; returned with the slash.
static std::optional<std::string> nameOption(val const& options, char const* key) {
    auto value = stringOption(options, key);
    if (!value) {
        return std::nullopt;
    }
    std::string name = (!value->empty() && (*value)[0] == '/') ? *value : "/" + *value;
    if (name == "/") {
        throw InvalidArgument(std::string(key) + " must not be empty");
    }
    return name;
}

// The keys each operation accepts.
static std::vector<std::string> const LOAD_OPTION_KEYS = {"password"};
static std::vector<std::string> const GET_IMAGES_OPTION_KEYS = {"recursive"};
static std::vector<std::string> const GET_STREAM_DATA_OPTION_KEYS = {"decodeLevel"};
static std::vector<std::string> const IMAGE_METADATA_KEYS = {"width", "height", "bitsPerComponent", "colorSpace", "filter"};
static std::vector<std::string> const WRITE_OPTION_KEYS = {"preserveEncryption", "compressStreams", "objectStreams"};
static std::vector<std::string> const CONTENT_FILTER_OPTION_KEYS = {"preset"};

// qpdf_stream_decode_level_e and qpdf_object_stream_e, by the names of
// qpdf's command line (--decode-level, --object-streams).
static Choices<qpdf_stream_decode_level_e> const DECODE_LEVELS = {
    {"none", qpdf_dl_none}, {"generalized", qpdf_dl_generalized}, {"specialized", qpdf_dl_specialized}, {"all", qpdf_dl_all}};
static Choices<qpdf_object_stream_e> const OBJECT_STREAM_MODES = {
    {"preserve", qpdf_o_preserve}, {"disable", qpdf_o_disable}, {"generate", qpdf_o_generate}};

// --- Exception boundary ---

// Runs `body` and converts every C++ exception into an error result. This is
// the only place where exceptions are classified into error kinds
// (InvalidArgument: invalid_argument). (getImages
// additionally degrades to partial facts on traversal errors by design, and
// getImagePaints reports every failure to read content as damaged_pdf; see there.)
template <typename Body>
static val guarded(Body&& body) {
    try {
        return body();
    } catch (InvalidArgument const& e) {
        return makeError(e.what(), "invalid_argument");
    } catch (QPDFExc const& e) {
        return makeError(e.what(), errorKindOf(e));
    } catch (std::exception const& e) {
        return makeError(e.what(), "unknown");
    }
}

// Copies a JS Uint8Array into `target` (WASM memory).
static void copyFromJs(val const& uint8Array, std::vector<uint8_t>& target) {
    unsigned int length = uint8Array["length"].as<unsigned int>();
    target.resize(length);
    val memoryView = val::global("Uint8Array").new_(
        val::module_property("HEAPU8")["buffer"],
        reinterpret_cast<uintptr_t>(target.data()),
        length
    );
    memoryView.call<void>("set", uint8Array);
}

// Creates a JS-owned Uint8Array holding a copy of `bytes` (for small values
// that are part of a result object, where a typed_memory_view would require
// the caller to copy before the next call).
static val ownedUint8Array(std::string const& bytes) {
    val array = val::global("Uint8Array").new_(bytes.size());
    if (!bytes.empty()) {
        array.call<void>("set", val(typed_memory_view(bytes.size(),
            reinterpret_cast<unsigned char const*>(bytes.data()))));
    }
    return array;
}

// --- Dictionary facts as JS values ---
//
// Each helper turns one PDF object into the JS value the catalog reports for
// it. They are the only place that decides how a missing or unexpected value
// is represented, so every fact of the same shape is reported the same way.
// Rule for absent keys: a spec-defined default is reported as the fact; an
// absent key without a spec default is JS null. Values are read as written,
// never derived from stream data.

// Integer value; 0 when missing or not an integer (0.1.0 contract for
// /Width, /Height and /Length).
static int intOrZero(QPDFObjectHandle const& obj) {
    return obj.isInteger() ? static_cast<int>(obj.getIntValue()) : 0;
}

// Integer value, or JS null when missing or not an integer.
static val integerOrNull(QPDFObjectHandle const& obj) {
    return obj.isInteger() ? val(static_cast<int>(obj.getIntValue())) : val::null();
}

// 0.1.0 contract for /BitsPerComponent only: JS null when the key is
// missing, but 0 when it is present and not an integer (where integerOrNull
// would report null). Kept as is because it is a published value; a
// candidate for 1.0.
static val legacyIntOrNull(QPDFObjectHandle const& obj) {
    if (obj.isNull()) {
        return val::null();
    }
    return val(intOrZero(obj));
}

// Integer value, or `fallback` when the key is missing. For keys whose
// default the spec defines (that default is a fact about the PDF).
static int integerOr(QPDFObjectHandle const& obj, int fallback) {
    return obj.isInteger() ? static_cast<int>(obj.getIntValue()) : fallback;
}

// Boolean value, or `fallback` when the key is missing (spec default).
static bool boolOr(QPDFObjectHandle const& obj, bool fallback) {
    return obj.isBool() ? obj.getBoolValue() : fallback;
}

// Name with its leading slash; any other value as qpdf serialises it (PDF
// syntax, indirect references unresolved); JS null when the key is missing
// (0.1.0 contract for /ColorSpace and /Filter).
static val nameOrUnparse(QPDFObjectHandle const& obj) {
    if (obj.isNull()) {
        return val::null();
    }
    if (obj.isName()) {
        return val(obj.getName());
    }
    return val(obj.unparse());
}

// Array of numbers as a JS array; JS null when missing, not an array, or
// containing a non-numeric element (e.g. /Decode).
static val numberArrayOrNull(QPDFObjectHandle const& obj) {
    if (!obj.isArray()) {
        return val::null();
    }
    val array = val::array();
    for (int i = 0; i < obj.getArrayNItems(); ++i) {
        QPDFObjectHandle item = obj.getArrayItem(i);
        if (!item.isNumber()) {
            return val::null();
        }
        array.call<void>("push", item.getNumericValue());
    }
    return array;
}

// {objId, generation} of an object.
static val objRef(QPDFObjGen og) {
    val ref = val::object();
    ref.set("objId", og.getObj());
    ref.set("generation", og.getGen());
    return ref;
}

// {objId, generation} when `obj` is a stream (streams are always indirect
// objects); JS null otherwise.
static val streamRefOrNull(QPDFObjectHandle const& obj) {
    return obj.isStream() ? objRef(obj.getObjGen()) : val::null();
}

// PDF name without its leading slash.
static std::string bareName(std::string const& name) {
    return (!name.empty() && name[0] == '/') ? name.substr(1) : name;
}

// JS array of `convert(item)` for every item of a C++ sequence.
template <typename Items, typename Convert>
static val toJsArray(Items const& items, Convert&& convert) {
    val array = val::array();
    for (auto const& item : items) {
        array.call<void>("push", convert(item));
    }
    return array;
}

static val stringArray(std::vector<std::string> const& items) {
    return toJsArray(items, [](std::string const& s) { return val(s); });
}

static val intArray(std::set<int> const& items) {
    return toJsArray(items, [](int i) { return val(i); });
}

static val refArray(std::vector<QPDFObjGen> const& items) {
    return toJsArray(items, [](QPDFObjGen og) { return objRef(og); });
}

// --- Filters ---

// The inline-image filter abbreviations of ISO 32000-1 table 94. qpdf accepts
// them for stream filters too (QPDF_Stream.cc, expand_filter_name); the
// catalog reports the full names so one filter has one spelling.
static std::string expandFilterAbbreviation(std::string const& name) {
    static std::map<std::string, std::string> const abbreviations = {
        {"/AHx", "/ASCIIHexDecode"}, {"/A85", "/ASCII85Decode"}, {"/LZW", "/LZWDecode"},
        {"/Fl", "/FlateDecode"},     {"/RL", "/RunLengthDecode"}, {"/CCF", "/CCITTFaxDecode"},
        {"/DCT", "/DCTDecode"},
    };
    auto it = abbreviations.find(name);
    return it == abbreviations.end() ? name : it->second;
}

// Filter chain of a stream in application order, full names without leading
// slash; empty when the stream is unfiltered. Elements that are not names
// are skipped (the raw syntax remains visible in the `filter` string).
static std::vector<std::string> filterNames(QPDFObjectHandle const& dict) {
    std::vector<std::string> names;
    QPDFObjectHandle filter = dict.getKey("/Filter");
    auto add = [&names](QPDFObjectHandle const& item) {
        if (item.isName()) {
            names.push_back(bareName(expandFilterAbbreviation(item.getName())));
        }
    };
    if (filter.isArray()) {
        for (int i = 0; i < filter.getArrayNItems(); ++i) {
            add(filter.getArrayItem(i));
        }
    } else {
        add(filter);
    }
    return names;
}

// --- Colour spaces ---

// Structured colour space facts (ISO 32000-1 §8.6) as a discriminated union
// on `family`. Indirect references are resolved; `raw` is the PDF syntax
// resolved one level. Forms the spec does not allow (e.g. a bare /CalRGB
// name) are reported as 'Unknown' with their raw syntax.
static val colorSpaceInfo(QPDFObjectHandle cs, int depth = 0);

static val colorSpaceFamily(char const* family, val components, std::string const& raw) {
    val info = val::object();
    info.set("family", val(family));
    info.set("components", components);
    info.set("raw", val(raw));
    return info;
}

static val unknownColorSpace(std::string const& raw) {
    return colorSpaceFamily("Unknown", val::null(), raw);
}

static val colorSpaceInfo(QPDFObjectHandle cs, int depth) {
    std::string raw = cs.unparseResolved();
    // Valid nesting is at most three levels (Indexed over Separation over its
    // alternate); the bound only stops reference cycles in damaged files.
    if (depth > 8) {
        return unknownColorSpace(raw);
    }

    if (cs.isName()) {
        std::string name = cs.getName();
        if (name == "/DeviceGray") return colorSpaceFamily("DeviceGray", val(1), raw);
        if (name == "/DeviceRGB") return colorSpaceFamily("DeviceRGB", val(3), raw);
        if (name == "/DeviceCMYK") return colorSpaceFamily("DeviceCMYK", val(4), raw);
        if (name == "/Pattern") return colorSpaceFamily("Pattern", val::null(), raw);
        return unknownColorSpace(raw);
    }

    if (!cs.isArray() || cs.getArrayNItems() < 1 || !cs.getArrayItem(0).isName()) {
        return unknownColorSpace(raw);
    }
    std::string family = cs.getArrayItem(0).getName();
    int n = cs.getArrayNItems();

    if (family == "/CalGray") return colorSpaceFamily("CalGray", val(1), raw);
    if (family == "/CalRGB") return colorSpaceFamily("CalRGB", val(3), raw);
    if (family == "/Lab") return colorSpaceFamily("Lab", val(3), raw);
    if (family == "/Pattern") return colorSpaceFamily("Pattern", val::null(), raw);

    // Rule for every array family below: the family is reported only when
    // the array has the shape the spec requires; otherwise 'Unknown' with raw.

    if (family == "/ICCBased") {
        // [ /ICCBased stream ]; /N of the profile stream is the component count
        if (n < 2 || !cs.getArrayItem(1).isStream()) {
            return unknownColorSpace(raw);
        }
        QPDFObjectHandle profile = cs.getArrayItem(1);
        val info = colorSpaceFamily("ICCBased", integerOrNull(profile.getDict().getKey("/N")), raw);
        info.set("iccProfile", objRef(profile.getObjGen()));
        return info;
    }

    if (family == "/Indexed") {
        // [ /Indexed base hival lookup ]; lookup is a string or a stream
        if (n != 4 || !cs.getArrayItem(2).isInteger()) {
            return unknownColorSpace(raw);
        }
        QPDFObjectHandle lookup = cs.getArrayItem(3);
        std::string table;
        if (lookup.isString()) {
            table = lookup.getStringValue();
        } else if (lookup.isStream()) {
            // The only decode inside the catalog; a damaged lookup stream
            // degrades this colour space to Unknown instead of failing getImages.
            try {
                auto buf = lookup.getStreamData(qpdf_dl_all);
                table.assign(reinterpret_cast<char const*>(buf->getBuffer()), buf->getSize());
            } catch (std::exception const&) {
                return unknownColorSpace(raw);
            }
        } else {
            return unknownColorSpace(raw);
        }
        val info = colorSpaceFamily("Indexed", val(1), raw);
        info.set("base", colorSpaceInfo(cs.getArrayItem(1), depth + 1));
        info.set("hival", static_cast<int>(cs.getArrayItem(2).getIntValue()));
        info.set("lookup", ownedUint8Array(table));
        return info;
    }

    if (family == "/Separation" || family == "/DeviceN") {
        // [ /Separation name alternate tint ] or [ /DeviceN names alternate tint attrs? ]
        if (n < 3) {
            return unknownColorSpace(raw);
        }
        std::vector<std::string> names;
        QPDFObjectHandle colorants = cs.getArrayItem(1);
        if (family == "/Separation" && colorants.isName()) {
            names.push_back(bareName(colorants.getName()));
        } else if (family == "/DeviceN" && colorants.isArray()) {
            for (int i = 0; i < colorants.getArrayNItems(); ++i) {
                QPDFObjectHandle item = colorants.getArrayItem(i);
                if (!item.isName()) return unknownColorSpace(raw);
                names.push_back(bareName(item.getName()));
            }
        } else {
            return unknownColorSpace(raw);
        }
        QPDFObjectHandle alternate = cs.getArrayItem(2);
        val info = colorSpaceFamily(family == "/Separation" ? "Separation" : "DeviceN",
                                    val(static_cast<int>(names.size())), raw);
        info.set("names", stringArray(names));
        info.set("alternate", alternate.isNull() ? val::null() : colorSpaceInfo(alternate, depth + 1));
        return info;
    }

    return unknownColorSpace(raw);
}

// --- Image catalog ---

// What the traversal collects per image XObject before the catalog entries
// are built: the stream and its relations to pages and to other images.
struct CatalogEntry {
    QPDFObjectHandle image;
    std::set<int> pages;        // reachable from these pages (within the requested scope)
    std::set<int> directPages;  // named in these pages' own /Resources /XObject
    std::optional<QPDFObjGen> softMask;           // /SMask stream
    enum class MaskKind { None, Stencil, ColorKey } maskKind = MaskKind::None;
    std::optional<QPDFObjGen> stencilMask;        // /Mask stream (maskKind == Stencil)
    std::vector<QPDFObjGen> softMaskOf;           // images whose /SMask is this stream
    std::vector<QPDFObjGen> maskOf;               // images whose /Mask is this stream
};

// std::map keeps the catalog in ascending (objId, generation) order: the
// result order is a property of the catalog, not of the traversal.
using Catalog = std::map<QPDFObjGen, CatalogEntry>;

// Forward declarations: the encoding facts are shared by the catalog and readImage.
static size_t codecCut(std::vector<std::string> const& names);
static QPDFObjectHandle decodeParmsAt(QPDFObjectHandle const& parms, size_t index, size_t chainLength);
static val encodingOf(std::string const& residual, QPDFObjectHandle const& parms);

// ImageEncoding declared by a stream's filter chain, read from the
// dictionary alone: the kind after the container filters and the codec's
// parameters. JS null when the chain has more than one filter after the
// codec (readImage refuses such a chain). Whether the container filters can
// actually be applied (unknown names, damaged data) is only known when
// readImage runs.
static val declaredEncoding(QPDFObjectHandle const& dict) {
    std::vector<std::string> names = filterNames(dict);
    size_t cut = codecCut(names);
    if (names.size() - cut > 1) {
        return val::null();
    }
    std::string residual = cut < names.size() ? names[cut] : "";
    return encodingOf(residual, decodeParmsAt(dict.getKey("/DecodeParms"), cut, names.size()));
}

// Facts read from the image's own stream dictionary (no relations):
// objId, generation, width, height, bitsPerComponent, colorSpace, filter,
// streamLength (0.1.0 fields, unchanged) plus colorSpaceInfo, filters,
// decode, encoding.
static val readImageDictionaryFacts(QPDFObjectHandle& image) {
    QPDFObjectHandle dict = image.getDict();
    val info = val::object();
    info.set("objId", image.getObjectID());
    info.set("generation", image.getGeneration());
    info.set("width", intOrZero(dict.getKey("/Width")));
    info.set("height", intOrZero(dict.getKey("/Height")));
    info.set("bitsPerComponent", legacyIntOrNull(dict.getKey("/BitsPerComponent")));
    info.set("colorSpace", nameOrUnparse(dict.getKey("/ColorSpace")));
    info.set("filter", nameOrUnparse(dict.getKey("/Filter")));
    // Encoded (raw) byte length as declared in the dictionary
    info.set("streamLength", intOrZero(dict.getKey("/Length")));

    QPDFObjectHandle colorSpace = dict.getKey("/ColorSpace");
    info.set("colorSpaceInfo", colorSpace.isNull() ? val::null() : colorSpaceInfo(colorSpace));
    info.set("filters", stringArray(filterNames(dict)));
    info.set("decode", numberArrayOrNull(dict.getKey("/Decode")));
    info.set("encoding", declaredEncoding(dict));
    return info;
}

// ImageMaskInfo: the image's own mask facts plus the relations collected in
// the mask pass.
static val readMaskInfo(CatalogEntry const& entry) {
    QPDFObjectHandle dict = entry.image.getDict();
    QPDFObjectHandle imageMask = dict.getKey("/ImageMask");

    val masks = val::object();
    masks.set("isStencilMask", imageMask.isBool() && imageMask.getBoolValue());
    masks.set("softMaskInData", integerOrNull(dict.getKey("/SMaskInData")));
    masks.set("softMask", entry.softMask ? objRef(*entry.softMask) : val::null());

    val mask = val::null();
    if (entry.maskKind == CatalogEntry::MaskKind::Stencil && entry.stencilMask) {
        mask = val::object();
        mask.set("kind", val("stencil"));
        mask.set("ref", objRef(*entry.stencilMask));
    } else if (entry.maskKind == CatalogEntry::MaskKind::ColorKey) {
        mask = val::object();
        mask.set("kind", val("colorKey"));
    }
    masks.set("mask", mask);

    masks.set("softMaskOf", refArray(entry.softMaskOf));
    masks.set("maskOf", refArray(entry.maskOf));
    return masks;
}

// Closes the catalog under mask references: every image XObject that a
// catalog entry names in /SMask or in a stream-valued /Mask becomes an entry
// itself (with empty page sets, since no page resources reach it). Masks are
// found through the image dictionary, never through resources, so without
// this step most soft masks of real PDFs have no facts. Streams that are not
// image XObjects are not added (the forward reference is still reported).
// Repeats until nothing new is added; one malformed dictionary degrades to
// "no masks added for that image" only.
static void closeOverMasks(Catalog& catalog) {
    std::vector<QPDFObjectHandle> pending;
    for (auto& [og, entry] : catalog) pending.push_back(entry.image);
    while (!pending.empty()) {
        QPDFObjectHandle image = pending.back();
        pending.pop_back();
        try {
            QPDFObjectHandle dict = image.getDict();
            for (char const* key : {"/SMask", "/Mask"}) {
                QPDFObjectHandle mask = dict.getKey(key);
                if (!mask.isStream() || !mask.isImage(false)) continue;
                QPDFObjGen og = mask.getObjGen();
                if (catalog.count(og) > 0) continue;
                catalog[og].image = mask;  // pages and directPages stay empty
                pending.push_back(mask);
            }
        } catch (std::exception const&) {
            // this image's mask references are left out of the closure
        }
    }
}

// Fills the mask relations of every catalog entry from /SMask and /Mask.
// Back-references are only recorded for targets that are in the catalog;
// the forward reference is reported either way. One malformed dictionary
// degrades to "no mask facts" for that image only.
static void collectMaskRelations(Catalog& catalog) {
    for (auto& [og, entry] : catalog) {
        try {
            QPDFObjectHandle dict = entry.image.getDict();

            QPDFObjectHandle softMask = dict.getKey("/SMask");
            if (softMask.isStream()) {
                entry.softMask = softMask.getObjGen();
                auto target = catalog.find(*entry.softMask);
                if (target != catalog.end()) target->second.softMaskOf.push_back(og);
            }

            QPDFObjectHandle mask = dict.getKey("/Mask");
            if (mask.isStream()) {
                entry.maskKind = CatalogEntry::MaskKind::Stencil;
                entry.stencilMask = mask.getObjGen();
                auto target = catalog.find(*entry.stencilMask);
                if (target != catalog.end()) target->second.maskOf.push_back(og);
            } else if (mask.isArray()) {
                entry.maskKind = CatalogEntry::MaskKind::ColorKey;
            }
        } catch (std::exception const&) {
            entry.softMask.reset();
            entry.maskKind = CatalogEntry::MaskKind::None;
            entry.stencilMask.reset();
        }
    }
}

// One ImageInfo from a catalog entry.
static val buildImageInfo(CatalogEntry& entry) {
    val info = readImageDictionaryFacts(entry.image);
    info.set("masks", readMaskInfo(entry));
    info.set("pages", intArray(entry.pages));
    info.set("directPages", intArray(entry.directPages));
    return info;
}

// Image XObjects including stencil masks (/ImageMask true), which qpdf's
// forEachImage excludes by default.
static bool isImageOrStencilMask(QPDFObjectHandle obj) {
    return obj.isImage(false);
}

// --- Encoded image: container filters removed, codec reported ---

// The image codecs of ISO 32000-1 table 6. Everything before the first of
// them in a filter chain is container compression that qpdf removes; the
// codec itself is reported, never decoded here. This is the only codec
// knowledge in the wrapper and it is spec content, not qpdf's ability.
static bool isSpecImageCodec(std::string const& name) {
    return name == "DCTDecode" || name == "JPXDecode" || name == "CCITTFaxDecode" || name == "JBIG2Decode";
}

// Index of the first image codec in `names`, or names.size() if none.
static size_t codecCut(std::vector<std::string> const& names) {
    for (size_t i = 0; i < names.size(); ++i) {
        if (isSpecImageCodec(names[i])) return i;
    }
    return names.size();
}

// Copy of `obj` that belongs to `target`: direct values are rebuilt
// recursively, indirect objects are copied with QPDF::copyForeignObject.
// qpdf refuses to attach a handle owned by one document to another, so
// anything that goes into the scratch document passes through here.
static QPDFObjectHandle copyInto(QPDF& target, QPDFObjectHandle const& obj) {
    if (obj.isIndirect()) return target.copyForeignObject(obj);
    if (obj.isArray()) {
        QPDFObjectHandle copy = QPDFObjectHandle::newArray();
        for (int i = 0; i < obj.getArrayNItems(); ++i) copy.appendItem(copyInto(target, obj.getArrayItem(i)));
        return copy;
    }
    if (obj.isDictionary()) {
        QPDFObjectHandle copy = QPDFObjectHandle::newDictionary();
        for (auto const& key : obj.getKeys()) copy.replaceKey(key, copyInto(target, obj.getKey(key)));
        return copy;
    }
    if (obj.isName()) return QPDFObjectHandle::newName(obj.getName());
    if (obj.isInteger()) return QPDFObjectHandle::newInteger(obj.getIntValue());
    if (obj.isReal()) return QPDFObjectHandle::newReal(obj.getRealValue());
    if (obj.isBool()) return QPDFObjectHandle::newBool(obj.getBoolValue());
    if (obj.isString()) return QPDFObjectHandle::newString(obj.getStringValue());
    return QPDFObjectHandle::newNull();
}

// The first `count` entries of /Filter as written (abbreviations intact, qpdf
// expands them itself), owned by `target`: a name for a single filter, an
// array otherwise, null for none.
static QPDFObjectHandle filterPrefix(QPDF& target, QPDFObjectHandle const& filter, size_t count) {
    if (count == 0) return QPDFObjectHandle::newNull();
    if (filter.isName()) return copyInto(target, filter);
    QPDFObjectHandle prefix = QPDFObjectHandle::newArray();
    for (size_t i = 0; i < count && static_cast<int>(i) < filter.getArrayNItems(); ++i) {
        prefix.appendItem(copyInto(target, filter.getArrayItem(static_cast<int>(i))));
    }
    return prefix;
}

// /DecodeParms for the first `count` filters, owned by `target`: sliced when
// it is an array, kept when it is one dictionary for one filter, otherwise
// passed through for qpdf to judge.
static QPDFObjectHandle decodeParmsPrefix(QPDF& target, QPDFObjectHandle const& parms, size_t count) {
    if (count == 0 || parms.isNull()) return QPDFObjectHandle::newNull();
    if (!parms.isArray()) return copyInto(target, parms);
    QPDFObjectHandle prefix = QPDFObjectHandle::newArray();
    for (size_t i = 0; i < count && static_cast<int>(i) < parms.getArrayNItems(); ++i) {
        prefix.appendItem(copyInto(target, parms.getArrayItem(static_cast<int>(i))));
    }
    return prefix;
}

// /DecodeParms entry belonging to the filter at `index` (array: that item;
// single dictionary: only for a single-filter chain), or null.
static QPDFObjectHandle decodeParmsAt(QPDFObjectHandle const& parms, size_t index, size_t chainLength) {
    if (parms.isArray()) {
        return static_cast<int>(index) < parms.getArrayNItems()
            ? parms.getArrayItem(static_cast<int>(index)) : QPDFObjectHandle::newNull();
    }
    if (parms.isDictionary() && chainLength == 1) return parms;
    return QPDFObjectHandle::newNull();
}

// ImageEncoding: what the bytes are after the container filters are gone.
// Codec parameters are typed per codec (ISO 32000-1 §7.4.6, §7.4.7); keys
// the spec gives a default are reported with that default.
static val encodingOf(std::string const& residual, QPDFObjectHandle const& parms) {
    val encoding = val::object();
    if (residual.empty()) {
        encoding.set("kind", val("samples"));
    } else if (residual == "DCTDecode") {
        encoding.set("kind", val("jpeg"));
    } else if (residual == "JPXDecode") {
        encoding.set("kind", val("jpeg2000"));
    } else if (residual == "CCITTFaxDecode") {
        QPDFObjectHandle p = parms.isDictionary() ? parms : QPDFObjectHandle::newDictionary();
        encoding.set("kind", val("ccitt"));
        encoding.set("k", integerOr(p.getKey("/K"), 0));
        encoding.set("columns", integerOr(p.getKey("/Columns"), 1728));
        encoding.set("rows", integerOr(p.getKey("/Rows"), 0));  // 0: height not predetermined (spec)
        encoding.set("blackIs1", boolOr(p.getKey("/BlackIs1"), false));
        encoding.set("byteAlign", boolOr(p.getKey("/EncodedByteAlign"), false));
        encoding.set("endOfLine", boolOr(p.getKey("/EndOfLine"), false));
        encoding.set("endOfBlock", boolOr(p.getKey("/EndOfBlock"), true));
    } else if (residual == "JBIG2Decode") {
        QPDFObjectHandle p = parms.isDictionary() ? parms : QPDFObjectHandle::newDictionary();
        encoding.set("kind", val("jbig2"));
        encoding.set("globals", streamRefOrNull(p.getKey("/JBIG2Globals")));
    } else {
        // codecCut only stops at the names isSpecImageCodec accepts
        throw std::logic_error("encodingOf: not an image codec: " + residual);
    }
    return encoding;
}

// --- Page facts ---

// /Rotate normalised to 0 | 90 | 180 | 270; missing -> 0 (spec default);
// not an integer multiple of 90 -> JS null (invalid, not mapped to 0).
static val rotateFact(QPDFObjectHandle const& rotate) {
    if (rotate.isNull()) return val(0);
    if (!rotate.isInteger()) return val::null();
    long long n = ((rotate.getIntValue() % 360) + 360) % 360;
    return n % 90 == 0 ? val(static_cast<int>(n)) : val::null();
}

// {x, y, width, height} of a rectangle array given in any corner order.
static val rectangleFact(QPDFObjectHandle const& box) {
    double x0 = box.getArrayItem(0).getNumericValue(), y0 = box.getArrayItem(1).getNumericValue();
    double x1 = box.getArrayItem(2).getNumericValue(), y1 = box.getArrayItem(3).getNumericValue();
    val rect = val::object();
    rect.set("x", std::min(x0, x1));
    rect.set("y", std::min(y0, y1));
    rect.set("width", std::abs(x1 - x0));
    rect.set("height", std::abs(y1 - y0));
    return rect;
}

// /UserUnit (ISO 32000-1 table 30, not inheritable): missing -> 1 (spec
// default); not a positive number -> JS null (invalid, not mapped to 1).
static val userUnitFact(QPDFObjectHandle const& userUnit) {
    if (userUnit.isNull()) return val(1);
    if (!userUnit.isNumber() || userUnit.getNumericValue() <= 0) return val::null();
    return val(userUnit.getNumericValue());
}

// --- Image paints ---
//
// Where a page paints image XObjects: the current transformation matrix at
// every `Do` of an image, through nested form XObjects. Only four operators
// matter (q, Q, cm, Do), so each content stream is first reduced to those
// (PaintOpCollector) and then interpreted with an explicit stack of frames,
// one per content stream being drawn (ImagePaintReader). That keeps form
// nesting off the small WASM call stack and parses a form once however often
// it is drawn.
//
// The result is facts or an error, never a guess: content that viewers do
// not treat alike (a `cm` without exactly six numbers, a form that draws
// itself, anything qpdf's parser complains about) fails the page.

// Thrown for content whose paints cannot be told.
struct UnreadableContent : std::runtime_error {
    using std::runtime_error::runtime_error;
};

struct PaintOp {
    enum class Kind { Save, Restore, Concat, Draw };
    Kind kind;
    QPDFMatrix matrix;  // Concat
    std::string name;   // Draw: resource name with its leading slash
};

// Reduces one content stream to its PaintOps.
class PaintOpCollector : public QPDFObjectHandle::ParserCallbacks {
public:
    explicit PaintOpCollector(std::vector<PaintOp>& ops) : ops_(ops) {}

    void handleObject(QPDFObjectHandle obj, size_t, size_t) override {
        if (!obj.isOperator()) {
            operands_.push_back(obj);
            return;
        }
        std::string const op = obj.getOperatorValue();
        if (op == "q") {
            ops_.push_back({PaintOp::Kind::Save, {}, {}});
        } else if (op == "Q") {
            ops_.push_back({PaintOp::Kind::Restore, {}, {}});
        } else if (op == "cm") {
            ops_.push_back({PaintOp::Kind::Concat, concatOperand(), {}});
        } else if (op == "Do" && operands_.size() == 1 && operands_[0].isName()) {
            // Any other operand names no XObject: nothing is painted.
            ops_.push_back({PaintOp::Kind::Draw, {}, operands_[0].getName()});
        }
        operands_.clear();
    }

    void handleEOF() override {}

private:
    QPDFMatrix concatOperand() const {
        bool sixNumbers = operands_.size() == 6 &&
            std::all_of(operands_.begin(), operands_.end(), [](QPDFObjectHandle const& o) { return o.isNumber(); });
        if (!sixNumbers) {
            throw UnreadableContent("cm operator without exactly six numeric operands");
        }
        return QPDFMatrix(
            operands_[0].getNumericValue(), operands_[1].getNumericValue(), operands_[2].getNumericValue(),
            operands_[3].getNumericValue(), operands_[4].getNumericValue(), operands_[5].getNumericValue());
    }

    std::vector<PaintOp>& ops_;
    std::vector<QPDFObjectHandle> operands_;
};

struct ImagePaint {
    QPDFObjGen image;
    QPDFMatrix matrix;
};

// Collects the image paints of one page.
class ImagePaintReader {
public:
    // More XObject draws than this on one page fail the page: forms that
    // draw forms multiply, and the answer would not fit in memory.
    static constexpr size_t maxDraws = 100000;

    explicit ImagePaintReader(QPDFPageObjectHelper page) : page_(page) {}

    std::vector<ImagePaint> read() {
        QPDFObjectHandle pageXObjects = xobjectsOf(page_.getAttribute("/Resources", false));
        std::vector<PaintOp> pageOps;
        parse(page_, pageOps);

        std::vector<ImagePaint> paints;
        std::vector<Frame> frames;
        frames.push_back({&pageOps, 0, pageXObjects, QPDFMatrix(), {}, QPDFObjGen()});
        size_t draws = 0;
        while (!frames.empty()) {
            // Indexed access: drawing a form appends to `frames`.
            size_t const current = frames.size() - 1;
            if (frames[current].next == frames[current].ops->size()) {
                frames.pop_back();  // the graphics state of a form ends with it
                continue;
            }
            PaintOp const& op = (*frames[current].ops)[frames[current].next++];
            switch (op.kind) {
            case PaintOp::Kind::Save:
                frames[current].saved.push_back(frames[current].ctm);
                break;
            case PaintOp::Kind::Restore:
                // A Q without q restores nothing (as in every viewer).
                if (!frames[current].saved.empty()) {
                    frames[current].ctm = frames[current].saved.back();
                    frames[current].saved.pop_back();
                }
                break;
            case PaintOp::Kind::Concat:
                frames[current].ctm.concat(op.matrix);
                break;
            case PaintOp::Kind::Draw: {
                QPDFObjectHandle xobject = frames[current].xobjects.getKeyIfDict(op.name);
                bool isForm = xobject.isFormXObject();
                if (!isForm && !xobject.isImage(false)) {
                    break;  // not a resource, or an XObject that is neither: nothing is painted
                }
                if (++draws > maxDraws) {
                    throw UnreadableContent("more than " + std::to_string(maxDraws) + " XObjects are drawn");
                }
                if (isForm) {
                    frames.push_back(enter(xobject, frames[current].ctm, pageXObjects, frames));
                } else {
                    paints.push_back({xobject.getObjGen(), frames[current].ctm});
                }
                break;
            }
            }
        }
        return paints;
    }

private:
    // One content stream being interpreted, with its own graphics state.
    struct Frame {
        std::vector<PaintOp> const* ops;
        size_t next;
        QPDFObjectHandle xobjects;  // the /XObject resources its names refer to
        QPDFMatrix ctm;
        std::vector<QPDFMatrix> saved;
        QPDFObjGen form;  // null for the page
    };

    // The /XObject dictionary of a resource dictionary (null when either is missing).
    static QPDFObjectHandle xobjectsOf(QPDFObjectHandle const& resources) {
        return resources.getKeyIfDict("/XObject");
    }

    void parse(QPDFPageObjectHelper content, std::vector<PaintOp>& ops) {
        PaintOpCollector collector(ops);
        content.parseContents(&collector);
    }

    // The frame for drawing `form` under `ctm`. A form without
    // /Resources uses the page's (ISO 32000-1 §7.8.3).
    Frame enter(QPDFObjectHandle form, QPDFMatrix const& ctm, QPDFObjectHandle const& pageXObjects,
                std::vector<Frame> const& frames) {
        QPDFObjGen og = form.getObjGen();
        std::string const name = "form XObject " + og.unparse(' ');
        for (Frame const& open : frames) {
            if (open.form == og) {
                throw UnreadableContent(name + " draws itself");
            }
        }
        QPDFObjectHandle dict = form.getDict();
        QPDFMatrix formCtm = ctm;
        QPDFObjectHandle matrix = dict.getKey("/Matrix");
        if (matrix.isMatrix()) {
            formCtm.concat(QPDFMatrix(matrix.getArrayAsMatrix()));
        } else if (!matrix.isNull()) {
            throw UnreadableContent(name + ": /Matrix is not an array of six numbers");
        }
        auto parsed = formOps_.find(og);
        if (parsed == formOps_.end()) {
            parsed = formOps_.emplace(og, std::vector<PaintOp>()).first;
            parse(QPDFPageObjectHelper(form), parsed->second);
        }
        QPDFObjectHandle resources = dict.getKey("/Resources");
        return {&parsed->second, 0, resources.isDictionary() ? xobjectsOf(resources) : pageXObjects,
                formCtm, {}, og};
    }

    QPDFPageObjectHelper page_;
    std::map<QPDFObjGen, std::vector<PaintOp>> formOps_;  // node-based: pointers into it stay valid
};

// --- Content filter ---
//
// Rewrites the content streams of the pages, and of the form XObjects they
// draw, so that only the operators of chosen categories remain. The
// categories are those of ISO 32000-1, Table 51 ("Operator categories"); a
// preset names the categories it keeps and sets the few rules that are not a
// plain keep or drop (clipping, form XObjects). Presets are the public
// surface; which operator belongs to which category, and how a clipping path
// or an inline image is recognised, stays in here.
//
// Each content stream runs through qpdf's tokenizer (TokenFilter, via
// filterContents / filterAsContents); kept tokens are written unchanged
// (writeToken). A form XObject is filtered once however often it is drawn,
// unless that would change what something else shows (see ContentFilterRun).
// Fonts, Type 3 glyph procedures, tiling patterns and annotation appearances
// are not content streams of pages or drawn forms and stay untouched.
//
// All streams are filtered before any is replaced: content that cannot be
// read reliably (a bad token, anything qpdf warns about) fails the call and
// leaves the document unchanged.

enum class OpCategory {
    GeneralGraphicsState,
    SpecialGraphicsState,
    PathConstruction,
    PathPainting,
    ClippingPaths,
    TextObjects,
    TextState,
    TextPositioning,
    TextShowing,
    Type3Fonts,
    Color,
    ShadingPatterns,
    InlineImages,
    XObjects,
    MarkedContent,
    Compatibility,
    Unknown,  // not an operator of ISO 32000-1
};

static OpCategory categoryOf(std::string const& op) {
    using C = OpCategory;
    static std::map<std::string, OpCategory> const table = {
        {"w", C::GeneralGraphicsState}, {"J", C::GeneralGraphicsState}, {"j", C::GeneralGraphicsState},
        {"M", C::GeneralGraphicsState}, {"d", C::GeneralGraphicsState}, {"ri", C::GeneralGraphicsState},
        {"i", C::GeneralGraphicsState}, {"gs", C::GeneralGraphicsState},
        {"q", C::SpecialGraphicsState}, {"Q", C::SpecialGraphicsState}, {"cm", C::SpecialGraphicsState},
        {"m", C::PathConstruction}, {"l", C::PathConstruction}, {"c", C::PathConstruction},
        {"v", C::PathConstruction}, {"y", C::PathConstruction}, {"h", C::PathConstruction},
        {"re", C::PathConstruction},
        {"S", C::PathPainting}, {"s", C::PathPainting}, {"f", C::PathPainting}, {"F", C::PathPainting},
        {"f*", C::PathPainting}, {"B", C::PathPainting}, {"B*", C::PathPainting}, {"b", C::PathPainting},
        {"b*", C::PathPainting}, {"n", C::PathPainting},
        {"W", C::ClippingPaths}, {"W*", C::ClippingPaths},
        {"BT", C::TextObjects}, {"ET", C::TextObjects},
        {"Tc", C::TextState}, {"Tw", C::TextState}, {"Tz", C::TextState}, {"TL", C::TextState},
        {"Tf", C::TextState}, {"Tr", C::TextState}, {"Ts", C::TextState},
        {"Td", C::TextPositioning}, {"TD", C::TextPositioning}, {"Tm", C::TextPositioning},
        {"T*", C::TextPositioning},
        {"Tj", C::TextShowing}, {"TJ", C::TextShowing}, {"'", C::TextShowing}, {"\"", C::TextShowing},
        {"d0", C::Type3Fonts}, {"d1", C::Type3Fonts},
        {"CS", C::Color}, {"cs", C::Color}, {"SC", C::Color}, {"SCN", C::Color}, {"sc", C::Color},
        {"scn", C::Color}, {"G", C::Color}, {"g", C::Color}, {"RG", C::Color}, {"rg", C::Color},
        {"K", C::Color}, {"k", C::Color},
        {"sh", C::ShadingPatterns},
        {"BI", C::InlineImages}, {"ID", C::InlineImages}, {"EI", C::InlineImages},
        {"Do", C::XObjects},
        {"MP", C::MarkedContent}, {"DP", C::MarkedContent}, {"BMC", C::MarkedContent},
        {"BDC", C::MarkedContent}, {"EMC", C::MarkedContent},
        {"BX", C::Compatibility}, {"EX", C::Compatibility},
    };
    auto found = table.find(op);
    return found == table.end() ? C::Unknown : found->second;
}

struct ContentFilterPreset {
    std::set<OpCategory> keep;
    // Path construction (when not kept itself) is kept where the path ends
    // in a clipping operator: written as `<path> W n` (or `W* n`).
    bool keepClipping;
    // `Do` (when XObjects are not kept) is kept for form XObjects, whose
    // content is filtered in turn; `Do` of anything else is dropped.
    bool filterForms;
};

static std::optional<ContentFilterPreset> contentFilterPreset(std::string const& name) {
    using C = OpCategory;
    if (name == "text") {
        // What reading text needs: text objects and the state they depend
        // on, clipping (text outside it is hidden), form XObjects (they may
        // contain text). Painted paths, images and shadings go.
        return ContentFilterPreset{
            {C::TextObjects, C::TextState, C::TextPositioning, C::TextShowing, C::GeneralGraphicsState,
             C::SpecialGraphicsState, C::Color, C::MarkedContent, C::Compatibility},
            true,
            true,
        };
    }
    return std::nullopt;
}

struct ContentFilterCounts {
    size_t kept = 0;
    size_t removed = 0;

    ContentFilterCounts& operator+=(ContentFilterCounts const& other) {
        kept += other.kept;
        removed += other.removed;
        return *this;
    }
};

// A kept `Do` of a form XObject: where its name operand stands in the
// filtered content, so that the draw can be pointed at a copy of the form.
struct FormDraw {
    size_t offset;
    size_t length;
    std::string name;  // as a key of the /XObject dictionary, with slash
    QPDFObjectHandle form;
};

// Filters one content stream. Kept `Do`s of form XObjects are recorded in
// `draws`; names resolve in `xobjects` (the /XObject dictionary that applies
// to this stream, null if none).
class CategoryFilter : public QPDFObjectHandle::TokenFilter {
public:
    CategoryFilter(ContentFilterPreset const& preset, QPDFObjectHandle xobjects, std::vector<FormDraw>& draws,
                   ContentFilterCounts& counts)
        : preset_(preset), xobjects_(xobjects), draws_(draws), counts_(counts) {}

    void handleToken(QPDFTokenizer::Token const& token) override {
        auto const type = token.getType();
        if (type == QPDFTokenizer::tt_space || type == QPDFTokenizer::tt_comment) {
            return;
        }
        if (type == QPDFTokenizer::tt_bad) {
            throw UnreadableContent("bad token: " + token.getErrorMessage());
        }
        if (inlineImage_) {
            inlineImageTokens_.push_back(token);
            if (token.isWord("EI")) {
                endInlineImage();
            }
            return;
        }
        if (type != QPDFTokenizer::tt_word) {
            operands_.push_back(token);
            return;
        }
        handleOperator(token);
    }

    void handleEOF() override {
        // Operands without an operator, an unfinished path or inline image
        // paint nothing.
        if (!path_.empty()) {
            dropPath();
        }
        if (inlineImage_) {
            ++counts_.removed;
        }
        operands_.clear();
    }

private:
    struct Operation {
        std::vector<QPDFTokenizer::Token> operands;
        QPDFTokenizer::Token op;
    };

    bool keeps(OpCategory category) const {
        return preset_.keep.count(category) > 0;
    }

    void handleOperator(QPDFTokenizer::Token const& token) {
        std::string const& op = token.getValue();
        OpCategory const category = categoryOf(op);

        if (category == OpCategory::InlineImages && op == "BI") {
            inlineImage_ = true;
            inlineImageTokens_.assign(1, token);
            operands_.clear();
            return;
        }

        bool const pathsOnlyForClipping = preset_.keepClipping && !keeps(OpCategory::PathConstruction);
        if (pathsOnlyForClipping && (category == OpCategory::PathConstruction || category == OpCategory::ClippingPaths)) {
            if (category == OpCategory::ClippingPaths) {
                clip_ = true;
            }
            path_.push_back({std::move(operands_), token});
            operands_.clear();
            return;
        }
        if (!path_.empty()) {
            if (category == OpCategory::PathPainting && !keeps(OpCategory::PathPainting) && clip_) {
                // The painting is dropped, the clipping it ends stays in effect.
                for (Operation const& operation : path_) {
                    emit(operation.operands, operation.op);
                }
                counts_.kept += path_.size() + 1;
                put("n\n");
                path_.clear();
                clip_ = false;
                operands_.clear();
                return;
            }
            dropPath();
        }

        bool keep = keeps(category);
        QPDFObjectHandle form;
        if (category == OpCategory::XObjects && !keep && preset_.filterForms) {
            form = drawnForm();
            keep = static_cast<bool>(form);
        }
        if (keep) {
            if (form) {
                // emit writes the name operand first, at the current offset
                draws_.push_back({written_, operands_[0].getRawValue().size(), operands_[0].getValue(), form});
            }
            emit(operands_, token);
            ++counts_.kept;
        } else {
            ++counts_.removed;
        }
        operands_.clear();
    }

    // The form XObject a `Do` draws; null for anything else.
    QPDFObjectHandle drawnForm() {
        if (operands_.size() != 1 || operands_[0].getType() != QPDFTokenizer::tt_name) {
            return {};
        }
        QPDFObjectHandle xobject = xobjects_.getKeyIfDict(operands_[0].getValue());
        return xobject.isFormXObject() ? xobject : QPDFObjectHandle();
    }

    void endInlineImage() {
        inlineImage_ = false;
        if (keeps(OpCategory::InlineImages)) {
            for (size_t i = 0; i < inlineImageTokens_.size(); ++i) {
                putToken(inlineImageTokens_[i]);
                put(i + 1 < inlineImageTokens_.size() ? " " : "\n");
            }
            ++counts_.kept;
        } else {
            ++counts_.removed;
        }
        inlineImageTokens_.clear();
    }

    void dropPath() {
        counts_.removed += path_.size();
        path_.clear();
        clip_ = false;
    }

    void emit(std::vector<QPDFTokenizer::Token> const& operands, QPDFTokenizer::Token const& op) {
        for (QPDFTokenizer::Token const& operand : operands) {
            putToken(operand);
            put(" ");
        }
        putToken(op);
        put("\n");
    }

    // Every write goes through these two, so that written_ is the offset in the output.
    void put(std::string const& text) {
        write(text);
        written_ += text.size();
    }

    void putToken(QPDFTokenizer::Token const& token) {
        writeToken(token);  // writes token.getRawValue()
        written_ += token.getRawValue().size();
    }

    ContentFilterPreset const& preset_;
    QPDFObjectHandle xobjects_;
    std::vector<FormDraw>& draws_;
    ContentFilterCounts& counts_;
    size_t written_ = 0;
    std::vector<QPDFTokenizer::Token> operands_;
    std::vector<Operation> path_;  // path construction awaiting its painting operator
    bool clip_ = false;
    bool inlineImage_ = false;
    std::vector<QPDFTokenizer::Token> inlineImageTokens_;
};

// One filterContent call: findSharedForms and read look at the document,
// apply changes it.
//
// A form XObject is filtered once for all its uses, except where sharing the
// result would change what something else shows:
// - A form whose filtered content can depend on the page it is drawn on (it
//   has no /Resources and resolves names in the page's, or it draws such a
//   form) is filtered once per page context. Where the results differ, the
//   page draws its own copy.
// - A form that is also used outside the content of pages and the forms
//   they draw (an annotation appearance, a pattern, a soft mask, a Type 3
//   glyph, ...) keeps its content; the pages draw a filtered copy.
// A copy is drawn under a new name, added to the /XObject dictionary the
// drawing stream resolves names in. Identical results share one stream.
class ContentFilterRun {
public:
    ContentFilterRun(QPDF& qpdf, ContentFilterPreset const& preset)
        : qpdf_(qpdf), preset_(preset), pages_(QPDFPageDocumentHelper(qpdf).getAllPages()) {}

    // Finds the forms used outside the content of pages and drawn forms: a
    // reference to a form anywhere but in the /XObject dictionary of the
    // /Resources of a page, a page tree node or a form, and every form such a
    // form draws. Reads every object of the file.
    void findSharedForms() {
        enum class Slot { Other, Owner, Resources, XObjects };
        auto dictOf = [](QPDFObjectHandle const& object) { return object.isStream() ? object.getDict() : object; };
        auto drawsContent = [](QPDFObjectHandle const& object) {
            return object.isPageObject() || object.isPagesObject() || object.isFormXObject();
        };
        std::vector<QPDFObjectHandle> objects = qpdf_.getAllObjects();

        // /Resources and /XObject dictionaries that are objects of their own, by who uses them.
        std::set<QPDFObjGen> contentResources, otherResources, contentXObjects, otherXObjects;
        for (QPDFObjectHandle const& object : objects) {
            QPDFObjectHandle resources = dictOf(object).getKeyIfDict("/Resources");
            if (!resources.isDictionary()) {
                continue;
            }
            bool const content = drawsContent(object);
            if (resources.isIndirect()) {
                (content ? contentResources : otherResources).insert(resources.getObjGen());
            }
            QPDFObjectHandle xobjects = resources.getKeyIfDict("/XObject");
            if (xobjects.isIndirect()) {
                (content ? contentXObjects : otherXObjects).insert(xobjects.getObjGen());
            }
        }

        std::vector<QPDFObjectHandle> todo;
        for (QPDFObjectHandle const& object : objects) {
            QPDFObjGen const og = object.getObjGen();
            Slot start = drawsContent(object) ? Slot::Owner : Slot::Other;
            if (contentResources.count(og) && !otherResources.count(og)) {
                start = Slot::Resources;
            } else if (contentXObjects.count(og) && !otherXObjects.count(og)) {
                start = Slot::XObjects;
            }
            std::vector<std::pair<QPDFObjectHandle, Slot>> stack{{dictOf(object), start}};
            while (!stack.empty()) {
                QPDFObjectHandle const container = stack.back().first;
                Slot const slot = stack.back().second;
                stack.pop_back();
                auto visit = [&](QPDFObjectHandle const& value, Slot child) {
                    if (value.isIndirect()) {
                        if (value.isFormXObject() && slot != Slot::XObjects && shared_.insert(value.getObjGen()).second) {
                            todo.push_back(value);
                        }
                    } else if (value.isDictionary() || value.isArray()) {
                        stack.emplace_back(value, child);
                    }
                };
                if (container.isDictionary()) {
                    for (auto const& [key, value] : container.getDictAsMap()) {
                        Slot child = Slot::Other;
                        if (slot == Slot::Owner && key == "/Resources") {
                            child = Slot::Resources;
                        } else if (slot == Slot::Resources && key == "/XObject") {
                            child = Slot::XObjects;
                        }
                        visit(value, child);
                    }
                } else if (container.isArray()) {
                    for (QPDFObjectHandle const& item : container.getArrayAsVector()) {
                        visit(item, Slot::Other);
                    }
                }
            }
        }
        // What a shared form draws is shared too: its original content stays.
        while (!todo.empty()) {
            QPDFObjectHandle form = todo.back();
            todo.pop_back();
            for (QPDFObjectHandle const& child : formsIn(form.getDict().getKeyIfDict("/Resources"))) {
                if (shared_.insert(child.getObjGen()).second) {
                    todo.push_back(child);
                }
            }
        }
    }

    void read() {
        findPageDependentForms();
        for (size_t i = 0; i < pages_.size(); ++i) {
            readPage(i);
        }
    }

    void apply() {
        // Every stream first: a renamed draw points at a stream another variant may be.
        std::map<std::pair<QPDFObjGen, size_t>, QPDFObjectHandle> streams;
        for (auto& [og, form] : forms_) {
            for (size_t v = 0; v < form.variants.size(); ++v) {
                streams[{og, v}] = inPlace({og, v}) ? form.original : form.original.copyStream();
            }
        }
        auto streamOf = [&](Use const& use) { return streams.at({use.form, use.variant}); };
        for (auto& [og, form] : forms_) {
            for (size_t v = 0; v < form.variants.size(); ++v) {
                Variant const& variant = form.variants[v];
                QPDFObjectHandle stream = streams.at({og, v});
                stream.replaceStreamData(variant.content, QPDFObjectHandle::newNull(), QPDFObjectHandle::newNull());
                if (variant.renames.empty()) {
                    continue;
                }
                for (QPDFObjectHandle names : namesOf(form.original, stream, variant.pageXObjects)) {
                    for (Rename const& rename : variant.renames) {
                        names.replaceKey(rename.name, streamOf(rename.use));
                    }
                }
            }
        }
        for (size_t i = 0; i < pages_.size(); ++i) {
            pages_[i].getObjectHandle().replaceKey("/Contents", QPDFObjectHandle::newStream(&qpdf_, pageContents_[i]));
            for (Rename const& rename : pageRenames_[i]) {
                pageXObjects_[i].replaceKey(rename.name, streamOf(rename.use));
            }
        }
    }

    val report() const {
        size_t formStreams = 0;
        for (auto const& [og, form] : forms_) {
            formStreams += form.variants.size();
        }
        val result = val::object();
        result.set("pageStreams", static_cast<double>(pageContents_.size()));
        result.set("formStreams", static_cast<double>(formStreams));
        result.set("operatorsKept", static_cast<double>(counts_.kept));
        result.set("operatorsRemoved", static_cast<double>(counts_.removed));
        return result;
    }

private:
    // Which variant of a form one use draws.
    struct Use {
        QPDFObjGen form;
        size_t variant;
    };
    // A draw in a filtered stream that must name another variant: `name` is
    // added to the /XObject dictionary the stream resolves names in.
    struct Rename {
        std::string name;
        Use use;
    };
    struct Variant {
        std::string content;
        std::vector<Rename> renames;
        // Where names resolve if the form has no /Resources: the /XObject
        // dictionary of every page that draws this variant. Equal content
        // means its renames were checked against each of them.
        std::vector<QPDFObjectHandle> pageXObjects;
    };
    struct FilteredForm {
        QPDFObjectHandle original;
        std::vector<Variant> variants;  // variant 0 replaces the original's content unless it is shared
    };
    struct Filtered {
        std::string content;
        std::vector<FormDraw> draws;
        ContentFilterCounts counts;
    };
    struct Frame {
        QPDFObjectHandle form;  // null for the page itself
        std::string key;
        QPDFObjectHandle xobjects;
        bool filtered = false;
        Filtered result;
    };

    static std::vector<QPDFObjectHandle> formsIn(QPDFObjectHandle const& resources) {
        std::vector<QPDFObjectHandle> forms;
        QPDFObjectHandle xobjects = resources.getKeyIfDict("/XObject");
        if (xobjects.isDictionary()) {
            for (auto const& [name, xobject] : xobjects.getDictAsMap()) {
                if (xobject.isFormXObject()) {
                    forms.push_back(xobject);
                }
            }
        }
        return forms;
    }

    // Forms whose filtered content can depend on the page: those without
    // /Resources, and those that draw one through their own resources.
    void findPageDependentForms() {
        std::map<QPDFObjGen, std::vector<QPDFObjGen>> drawnBy;
        std::set<QPDFObjGen> seen;
        std::vector<QPDFObjectHandle> todo;
        for (QPDFPageObjectHelper& page : pages_) {
            for (QPDFObjectHandle const& form : formsIn(page.getAttribute("/Resources", false))) {
                todo.push_back(form);
            }
        }
        while (!todo.empty()) {
            QPDFObjectHandle form = todo.back();
            todo.pop_back();
            if (!seen.insert(form.getObjGen()).second) {
                continue;
            }
            QPDFObjectHandle resources = form.getDict().getKey("/Resources");
            if (!resources.isDictionary()) {
                pageDependent_.insert(form.getObjGen());
                continue;
            }
            for (QPDFObjectHandle const& child : formsIn(resources)) {
                drawnBy[child.getObjGen()].push_back(form.getObjGen());
                todo.push_back(child);
            }
        }
        std::vector<QPDFObjGen> queue(pageDependent_.begin(), pageDependent_.end());
        while (!queue.empty()) {
            QPDFObjGen child = queue.back();
            queue.pop_back();
            for (QPDFObjGen const& parent : drawnBy[child]) {
                if (pageDependent_.insert(parent).second) {
                    queue.push_back(parent);
                }
            }
        }
    }

    // Filters a page and, depth first, the forms it draws (an explicit stack:
    // form nesting stays off the small WASM call stack). A stream is finished
    // after every form it draws, so that it knows which variant each draw
    // needs: a form already scheduled by another draw is scheduled again on
    // top, and the later frame, finding it finished, is dropped.
    void readPage(size_t index) {
        QPDFPageObjectHelper& page = pages_[index];
        // A form without /Resources uses the page's (ISO 32000-1 §7.8.3), as in ImagePaintReader.
        QPDFObjectHandle resources = page.getAttribute("/Resources", false);
        QPDFObjectHandle pageXObjects = resources.getKeyIfDict("/XObject");
        std::string const context = resources.isIndirect() ? "r" + resources.getObjGen().unparse(' ')
                                    : pageXObjects.isIndirect() ? "x" + pageXObjects.getObjGen().unparse(' ')
                                                                : "p" + std::to_string(index);
        pageXObjects_.push_back(pageXObjects);

        std::set<std::string> entered;  // filtered, not finished: the frames on the path to the top
        std::vector<Frame> stack;
        stack.push_back({QPDFObjectHandle(), "", pageXObjects});
        while (!stack.empty()) {
            if (!stack.back().filtered) {
                Frame& frame = stack.back();
                if (frame.form && uses_.count(frame.key)) {
                    stack.pop_back();  // finished on another path
                    continue;
                }
                frame.filtered = true;
                entered.insert(frame.key);
                frame.result = filtered(frame.xobjects, [&](CategoryFilter& filter, Pipeline& out) {
                    if (frame.form) {
                        frame.form.filterAsContents(&filter, &out);
                    } else {
                        page.filterContents(&filter, &out);
                    }
                });
                std::vector<Frame> children;
                for (FormDraw const& draw : frame.result.draws) {
                    std::string key = useKey(draw.form, context);
                    if (uses_.count(key)) {
                        continue;
                    }
                    if (entered.count(key)) {
                        throw UnreadableContent("form XObject " + draw.form.getObjGen().unparse(' ') + " draws itself");
                    }
                    QPDFObjectHandle own = draw.form.getDict().getKey("/Resources");
                    children.push_back({draw.form, key, own.isDictionary() ? own.getKeyIfDict("/XObject") : pageXObjects});
                }
                for (Frame& child : children) {
                    stack.push_back(std::move(child));  // frame is invalid from here
                }
                continue;
            }
            Frame frame = std::move(stack.back());
            stack.pop_back();
            entered.erase(frame.key);
            std::vector<Rename> renames;
            std::string content = pointDrawsAtVariants(frame, context, renames);
            if (!frame.form) {
                pageContents_.push_back(std::move(content));
                pageRenames_.push_back(std::move(renames));
                counts_ += frame.result.counts;
                continue;
            }
            QPDFObjGen const og = frame.form.getObjGen();
            FilteredForm& form = forms_[og];
            form.original = frame.form;
            size_t variant = 0;
            while (variant < form.variants.size() && form.variants[variant].content != content) {
                ++variant;
            }
            if (variant == form.variants.size()) {
                form.variants.push_back({std::move(content), std::move(renames), {}});
                counts_ += frame.result.counts;  // counted per stream written
            }
            std::vector<QPDFObjectHandle>& dictionaries = form.variants[variant].pageXObjects;
            bool const known = std::any_of(dictionaries.begin(), dictionaries.end(),
                                           [&](QPDFObjectHandle const& d) { return d.isSameObjectAs(pageXObjects); });
            if (!known && pageXObjects.isDictionary()) {
                dictionaries.push_back(pageXObjects);
            }
            uses_[frame.key] = {og, variant};
        }
    }

    // The filtered content of a frame, each draw naming the variant it needs.
    // Every form it draws is finished.
    std::string pointDrawsAtVariants(Frame const& frame, std::string const& context, std::vector<Rename>& renames) {
        std::string content = frame.result.content;
        std::set<std::string> added;
        auto const& draws = frame.result.draws;
        for (auto draw = draws.rbegin(); draw != draws.rend(); ++draw) {  // from the end: offsets stay valid
            auto use = uses_.find(useKey(draw->form, context));
            if (use == uses_.end()) {
                throw std::logic_error("filterContent: a stream was finished before a form it draws");
            }
            if (inPlace(use->second)) {
                continue;
            }
            std::string const name = nameFor(draw->name, use->second, frame.xobjects);
            if (added.insert(name).second) {
                renames.push_back({name, use->second});
            }
            content.replace(draw->offset, draw->length, QPDFObjectHandle::newName(name).unparse());
        }
        return content;
    }

    // The name a stream draws a variant by: the same for the same variant, so
    // that streams differing only in where they are used stay one variant,
    // and none the source /XObject dictionary already has.
    std::string nameFor(std::string const& base, Use const& use, QPDFObjectHandle const& xobjects) {
        auto id = variantIds_.emplace(std::make_pair(use.form, use.variant), variantIds_.size() + 1).first->second;
        std::string name = base + "_tf" + std::to_string(id);
        while (xobjects.isDictionary() && xobjects.hasKey(name)) {
            name += "_";
        }
        return name;
    }

    // Uses of a page-dependent form are told apart by page context.
    std::string useKey(QPDFObjectHandle const& form, std::string const& context) const {
        QPDFObjGen const og = form.getObjGen();
        return og.unparse(' ') + (pageDependent_.count(og) ? "|" + context : "");
    }

    bool inPlace(Use const& use) const {
        return use.variant == 0 && !shared_.count(use.form);
    }

    // The /XObject dictionaries a written form variant resolves names in: its
    // own, or for a form without /Resources those of the pages that draw it.
    // A copy with renames gets dictionaries of its own, so the original keeps its.
    static std::vector<QPDFObjectHandle> namesOf(QPDFObjectHandle const& original, QPDFObjectHandle& stream,
                                                 std::vector<QPDFObjectHandle> const& pageXObjects) {
        QPDFObjectHandle resources = original.getDict().getKey("/Resources");
        if (!resources.isDictionary()) {
            return pageXObjects;
        }
        if (stream.isSameObjectAs(original)) {
            return {resources.getKey("/XObject")};
        }
        QPDFObjectHandle ownResources = resources.shallowCopy();
        QPDFObjectHandle ownXObjects = resources.getKey("/XObject").shallowCopy();
        ownResources.replaceKey("/XObject", ownXObjects);
        stream.getDict().replaceKey("/Resources", ownResources);
        return {ownXObjects};
    }

    template <typename Run>
    Filtered filtered(QPDFObjectHandle const& xobjects, Run&& run) {
        Filtered result;
        CategoryFilter filter(preset_, xobjects, result.draws, result.counts);
        Pl_Buffer out("filtered content");
        run(filter, out);
        result.content = out.getString();
        return result;
    }

    QPDF& qpdf_;
    ContentFilterPreset const& preset_;
    std::vector<QPDFPageObjectHelper> pages_;
    std::vector<std::string> pageContents_;
    std::vector<std::vector<Rename>> pageRenames_;
    std::vector<QPDFObjectHandle> pageXObjects_;
    std::map<QPDFObjGen, FilteredForm> forms_;
    std::map<std::string, Use> uses_;
    std::set<QPDFObjGen> shared_;
    std::set<QPDFObjGen> pageDependent_;
    std::map<std::pair<QPDFObjGen, size_t>, size_t> variantIds_;
    ContentFilterCounts counts_;
};

// --- Document parts ---
//
// Parts of a document that its display does not need, by the names the
// public API uses. Which keys belong to a part is decided here only.

static std::vector<std::string> const DOCUMENT_PARTS = {
    "editorData", "thumbnails", "metadata", "structure", "embeddedFiles"};

// The dictionaries a document part can occur in, collected once per call.
struct PartHolders {
    explicit PartHolders(QPDF& qpdf) : root(qpdf.getRoot()) {
        for (QPDFPageObjectHelper& page : QPDFPageDocumentHelper(qpdf).getAllPages()) {
            pages.push_back(page.getObjectHandle());
        }
        for (QPDFObjectHandle& obj : qpdf.getAllObjects()) {
            if (obj.isFormXObject()) {
                forms.push_back(obj.getDict());
            }
        }
    }

    QPDFObjectHandle root;
    std::vector<QPDFObjectHandle> pages;
    std::vector<QPDFObjectHandle> forms;  // stream dictionaries
};

static void removeKeyFrom(std::vector<QPDFObjectHandle>& dicts, char const* key) {
    for (QPDFObjectHandle& dict : dicts) {
        dict.removeKey(key);
    }
}

static void removeDocumentPart(PartHolders& holders, std::string const& part) {
    if (part == "editorData") {
        // Page-piece dictionaries (ISO 32000-1 §14.5): private data of the
        // application that wrote the file, e.g. Illustrator's whole .ai.
        holders.root.removeKey("/PieceInfo");
        removeKeyFrom(holders.pages, "/PieceInfo");
        removeKeyFrom(holders.forms, "/PieceInfo");
    } else if (part == "thumbnails") {
        removeKeyFrom(holders.pages, "/Thumb");
    } else if (part == "metadata") {
        holders.root.removeKey("/Metadata");
        removeKeyFrom(holders.pages, "/Metadata");
        removeKeyFrom(holders.forms, "/Metadata");
    } else if (part == "structure") {
        holders.root.removeKey("/StructTreeRoot");
        holders.root.removeKey("/MarkInfo");
        removeKeyFrom(holders.pages, "/StructParents");
    } else if (part == "embeddedFiles") {
        QPDFObjectHandle names = holders.root.getKey("/Names");
        if (names.isDictionary()) {
            names.removeKey("/EmbeddedFiles");
        }
    }
}

// --- Main wrapper class ---

class QpdfWasmWrapper {
public:
    QpdfWasmWrapper() : qpdf_(nullptr), closed_(false) {}

    /**
     * Load a PDF from a Uint8Array (JS). Options (LOAD_OPTION_KEYS):
     * password, the password qpdf opens the file with (processMemoryFile).
     * Returns {success: true} or {success: false, kind, error}.
     */
    val loadPdf(val uint8Array, val options) {
        if (closed_) {
            return makeDisposedError();
        }
        val result = guarded([&]() {
            checkOptionKeys(options, LOAD_OPTION_KEYS, "load options");
            std::optional<std::string> password = stringOption(options, "password");

            // Copy from JS heap to C++ heap; qpdf reads from this buffer
            copyFromJs(uint8Array, inputBuffer_);

            // Create a fresh QPDF instance
            qpdf_ = std::make_unique<QPDF>();
            qpdf_->processMemoryFile(
                "input.pdf",
                reinterpret_cast<char const*>(inputBuffer_.data()),
                inputBuffer_.size(),
                password ? password->c_str() : nullptr
            );
            return makeSuccess();
        });
        if (!result["success"].as<bool>()) {
            qpdf_.reset();
        }
        return result;
    }

    /**
     * Get a list of all image XObjects in the PDF with their facts.
     * Returns a JS array of ImageInfo objects (see buildImageInfo), in
     * ascending (objId, generation) order.
     *
     * The catalog is: every image XObject reachable from the pages'
     * resources (recursive = through Form XObjects), plus every image
     * XObject those images name as /SMask or stream /Mask (closure, with
     * empty page sets). Each page is traversed once within the requested
     * scope to collect membership and `pages`, and once without recursion to
     * collect `directPages`; then the closure and the mask relations are
     * computed. Images are deduplicated by object; stencil masks
     * (/ImageMask true) are included.
     *
     * Errors during traversal are not reported; the images collected so far
     * are returned.
     */
    val getImages(val options) {
        return withDocument([&]() {
            checkOptionKeys(options, GET_IMAGES_OPTION_KEYS, "image options");
            bool const recursive = boolOption(options, "recursive").value_or(false);
            Catalog catalog;

            try {
                auto pages = QPDFPageDocumentHelper(*qpdf_).getAllPages();
                for (size_t p = 0; p < pages.size(); ++p) {
                    int pageIndex = static_cast<int>(p);
                    pages[p].forEachXObject(
                        recursive,
                        [&catalog, pageIndex](QPDFObjectHandle& image, QPDFObjectHandle&, std::string const&) {
                            CatalogEntry& entry = catalog[image.getObjGen()];
                            entry.image = image;
                            entry.pages.insert(pageIndex);
                        },
                        isImageOrStencilMask);
                    if (recursive) {
                        pages[p].forEachXObject(
                            false,
                            [&catalog, pageIndex](QPDFObjectHandle& image, QPDFObjectHandle&, std::string const&) {
                                CatalogEntry& entry = catalog[image.getObjGen()];
                                entry.image = image;
                                entry.directPages.insert(pageIndex);
                            },
                            isImageOrStencilMask);
                    }
                }
            } catch (std::exception const& /*e*/) {
                // Known implicit contract (kept for compatibility, see README):
                // errors while traversing pages are swallowed and the images
                // collected so far are returned as a successful result.
            }
            if (!recursive) {
                // Without recursion every reachable page is a direct page
                for (auto& [og, entry] : catalog) entry.directPages = entry.pages;
            }

            closeOverMasks(catalog);
            collectMaskRelations(catalog);

            val result = val::array();
            for (auto& [og, entry] : catalog) {
                result.call<void>("push", buildImageInfo(entry));
            }
            return result;
        });
    }

    /**
     * Stream data of any stream object (QPDFObjectHandle::getStreamData).
     * Options (GET_STREAM_DATA_OPTION_KEYS): decodeLevel, one of
     * DECODE_LEVELS; absent means qpdf's default (generalized). Fails, as in
     * qpdf, when the data cannot be fully decoded at that level (at level
     * none: every filtered stream); getRawStreamData reads the stored bytes.
     * Returns a typed_memory_view.
     */
    val getStreamData(int objId, int generation, val options) {
        return withDocument([&]() {
            checkOptionKeys(options, GET_STREAM_DATA_OPTION_KEYS, "stream data options");
            std::optional<qpdf_stream_decode_level_e> level = choiceOption(options, "decodeLevel", DECODE_LEVELS);
            QPDFObjectHandle obj = qpdf_->getObjectByID(objId, generation);
            if (!obj.isStream()) {
                return makeError(notAStream(objId, generation), "invalid_argument");
            }
            std::shared_ptr<Buffer> buf =
                level ? obj.getStreamData(*level) : obj.getStreamData();

            // Copy into member buffer so the typed_memory_view stays valid
            outputBuffer_.assign(buf->getBuffer(), buf->getBuffer() + buf->getSize());

            return val(typed_memory_view(outputBuffer_.size(), outputBuffer_.data()));
        });
    }

    /**
     * The stream's data as stored, decrypted but with no filter removed
     * (QPDFObjectHandle::getRawStreamData). Returns a typed_memory_view.
     */
    val getRawStreamData(int objId, int generation) {
        return withDocument([&]() {
            QPDFObjectHandle obj = qpdf_->getObjectByID(objId, generation);
            if (!obj.isStream()) {
                return makeError(notAStream(objId, generation), "invalid_argument");
            }
            std::shared_ptr<Buffer> buf = obj.getRawStreamData();

            // Copy into member buffer so the typed_memory_view stays valid
            outputBuffer_.assign(buf->getBuffer(), buf->getBuffer() + buf->getSize());

            return val(typed_memory_view(outputBuffer_.size(), outputBuffer_.data()));
        });
    }

    /**
     * Read an image in its stored encoding: every filter before the first
     * image codec (container compression) is removed, the codec is left
     * untouched and reported.
     * Returns {data: typed_memory_view, encoding: ImageEncoding}.
     *
     * qpdf treats a filter chain as all-or-nothing, so a chain with a codec
     * is re-created without the codec in a scratch document and decoded
     * there; the loaded document is not modified. More than one filter after
     * the codec, an unknown filter, or damaged data fail with an error;
     * partially decoded bytes are never returned.
     */
    val readImage(int objId, int generation) {
        return withDocument([&]() {
            QPDFObjectHandle obj = qpdf_->getObjectByID(objId, generation);
            if (!obj.isStream()) {
                return makeError(notAStream(objId, generation), "invalid_argument");
            }
            QPDFObjectHandle dict = obj.getDict();
            std::vector<std::string> names = filterNames(dict);
            size_t cut = codecCut(names);
            val encoding = declaredEncoding(dict);  // same rule as the catalog's ImageInfo.encoding
            if (encoding.isNull()) {
                return makeError("unsupported filter chain: " + dict.getKey("/Filter").unparse(), "unknown");
            }

            std::shared_ptr<Buffer> buf;
            if (cut == names.size()) {
                buf = obj.getStreamData(qpdf_dl_generalized);  // no codec: qpdf removes the container filters
            } else {
                QPDF scratch;
                scratch.emptyPDF();
                QPDFObjectHandle reduced = scratch.newStream();
                reduced.replaceStreamData(
                    obj.getRawStreamData(),  // decrypted, undecoded
                    filterPrefix(scratch, dict.getKey("/Filter"), cut),
                    decodeParmsPrefix(scratch, dict.getKey("/DecodeParms"), cut));
                buf = reduced.getStreamData(qpdf_dl_generalized);
            }
            outputBuffer_.assign(buf->getBuffer(), buf->getBuffer() + buf->getSize());

            val result = val::object();
            result.set("data", val(typed_memory_view(outputBuffer_.size(), outputBuffer_.data())));
            result.set("encoding", encoding);
            return result;
        });
    }

    /**
     * Replace an image stream with new data and metadata.
     * Accepts Uint8Array for data and a val object for metadata.
     *
     * Metadata (IMAGE_METADATA_KEYS); an absent key keeps the dictionary
     * entry as it is:
     *   width, height, bitsPerComponent  integers from 1 to 2^31-1
     *   colorSpace, filter                PDF names, with or without leading
     *                                     slash, not empty
     * Without filter the stream keeps its /Filter and /DecodeParms.
     *
     * Always updates /Length to the new data byte length.
     * Returns {success: true} or {success: false, kind, error}.
     */
    val replaceImageStream(int objId, int generation, val uint8Array, val metadata) {
        return withDocument([&]() {
            checkOptionKeys(metadata, IMAGE_METADATA_KEYS, "image metadata");
            std::optional<int> width = positiveIntOption(metadata, "width");
            std::optional<int> height = positiveIntOption(metadata, "height");
            std::optional<int> bitsPerComponent = positiveIntOption(metadata, "bitsPerComponent");
            std::optional<std::string> colorSpace = nameOption(metadata, "colorSpace");
            std::optional<std::string> filter = nameOption(metadata, "filter");

            // Get the object and verify it's a stream
            QPDFObjectHandle obj = qpdf_->getObjectByID(objId, generation);
            if (!obj.isStream()) {
                return makeError("Object is not a stream", "invalid_argument");
            }

            // Copy the Uint8Array from JS to C++
            std::vector<uint8_t> data;
            copyFromJs(uint8Array, data);
            size_t length = data.size();

            // The filter for replaceStreamData: the new one, or the stream's own
            QPDFObjectHandle filterObj = QPDFObjectHandle::newNull();
            QPDFObjectHandle decodeParms = QPDFObjectHandle::newNull();
            if (filter) {
                filterObj = QPDFObjectHandle::newName(*filter);
            } else {
                QPDFObjectHandle dict = obj.getDict();
                if (dict.hasKey("/Filter")) {
                    filterObj = dict.getKey("/Filter");
                }
                if (dict.hasKey("/DecodeParms")) {
                    decodeParms = dict.getKey("/DecodeParms");
                }
            }

            auto buf = std::make_shared<Buffer>(data.size());
            std::memcpy(buf->getBuffer(), data.data(), data.size());
            obj.replaceStreamData(buf, filterObj, decodeParms);

            QPDFObjectHandle dict = obj.getDict();
            dict.replaceKey("/Length", QPDFObjectHandle::newInteger(static_cast<long long>(length)));
            if (width) {
                dict.replaceKey("/Width", QPDFObjectHandle::newInteger(*width));
            }
            if (height) {
                dict.replaceKey("/Height", QPDFObjectHandle::newInteger(*height));
            }
            if (bitsPerComponent) {
                dict.replaceKey("/BitsPerComponent", QPDFObjectHandle::newInteger(*bitsPerComponent));
            }
            if (colorSpace) {
                dict.replaceKey("/ColorSpace", QPDFObjectHandle::newName(*colorSpace));
            }
            if (filter) {
                dict.replaceKey("/Filter", QPDFObjectHandle::newName(*filter));
            }

            return makeSuccess();
        });
    }

    /**
     * Whether the loaded (source) PDF is encrypted.
     * Returns a boolean, or an error object if disposed / not loaded.
     */
    val isEncrypted() {
        return withDocument([&]() { return val(qpdf_->isEncrypted()); });
    }

    /**
     * Write the (modified) PDF to a memory buffer.
     *
     * Options (WRITE_OPTION_KEYS), each a QPDFWriter setting; an absent key
     * leaves QPDFWriter's default:
     *   preserveEncryption  setPreserveEncryption (default true)
     *   compressStreams     setCompressStreams (default true)
     *   objectStreams       setObjectStreamMode, one of OBJECT_STREAM_MODES
     *                       (default preserve)
     * Returns a typed_memory_view as Uint8Array that remains valid until
     * the next call that modifies outputBuffer_.
     *
     * Uses QPDFWriter with setOutputMemory() to serialize the PDF in memory.
     * The result is copied into outputBuffer_ so that the typed_memory_view
     * pointer remains valid until the caller copies it out (or until the next
     * call that overwrites outputBuffer_).
     */
    val writePdf(val options) {
        return withDocument([&]() {
            checkOptionKeys(options, WRITE_OPTION_KEYS, "write options");
            std::optional<bool> preserveEncryption = boolOption(options, "preserveEncryption");
            std::optional<bool> compressStreams = boolOption(options, "compressStreams");
            std::optional<qpdf_object_stream_e> objectStreams = choiceOption(options, "objectStreams", OBJECT_STREAM_MODES);

            QPDFWriter writer(*qpdf_);
            writer.setOutputMemory();
            if (preserveEncryption) {
                writer.setPreserveEncryption(*preserveEncryption);
            }
            if (compressStreams) {
                writer.setCompressStreams(*compressStreams);
            }
            if (objectStreams) {
                writer.setObjectStreamMode(*objectStreams);
            }
            // Use default decode level - QPDFWriter handles replaced streams correctly
            writer.write();

            std::shared_ptr<Buffer> buf = writer.getBufferSharedPointer();

            // Copy into member buffer so the typed_memory_view stays valid
            outputBuffer_.assign(
                buf->getBuffer(),
                buf->getBuffer() + buf->getSize()
            );

            return val(typed_memory_view(outputBuffer_.size(), outputBuffer_.data()));
        });
    }

    /**
     * Release all resources held by the QPDF instance.
     * After close(), all methods return a disposed error.
     * Multiple close() calls are no-ops.
     */
    void close() {
        if (closed_) {
            return;  // no-op on subsequent calls
        }
        closed_ = true;
        qpdf_.reset();
        inputBuffer_.clear();
        inputBuffer_.shrink_to_fit();
        outputBuffer_.clear();
        outputBuffer_.shrink_to_fit();
    }

    /**
     * Number of pages in the loaded PDF, or an error object (disposed, not
     * loaded, unreadable page tree).
     */
    val getPageCount() {
        return withDocument([&]() {
            return val(static_cast<int>(QPDFPageDocumentHelper(*qpdf_).getAllPages().size()));
        });
    }

    /**
     * Facts of one page: {index, mediaBox: {x, y, width, height}, rotate,
     * userUnit}. /MediaBox and /Rotate are inherited through the page tree,
     * /UserUnit is not. qpdf repairs a missing or malformed /MediaBox to
     * Letter while reading the page tree (with a warning); the repaired
     * value is what is reported.
     */
    val getPageInfo(int index) {
        return withPage(index, [&](QPDFPageObjectHelper& page) {
            QPDFObjectHandle mediaBox = page.getMediaBox(false);
            if (!mediaBox.isRectangle()) {
                // Unreachable after qpdf's repair; reported rather than invented
                return makeError("Page " + std::to_string(index) + ": /MediaBox is not a rectangle", "unknown");
            }
            val info = val::object();
            info.set("index", index);
            info.set("mediaBox", rectangleFact(mediaBox));
            info.set("rotate", rotateFact(page.getAttribute("/Rotate", false)));
            info.set("userUnit", userUnitFact(page.getObjectHandle().getKey("/UserUnit")));
            return info;
        });
    }

    /**
     * Where one page paints image XObjects (stencil masks included): a JS
     * array of {ref: {objId, generation}, matrix: [a, b, c, d, e, f]} in
     * paint order, `matrix` being the current transformation matrix at the
     * `Do` operator. Covers the page's content streams and the form XObjects
     * they draw, nested.
     *
     * Fails instead of reporting some of the paints when the content cannot
     * be read reliably (see "Image paints" above). Whatever stops the
     * reading, a qpdf error, a decoder error or a qpdf warning, is the same
     * outcome for the caller and is reported as damaged_pdf.
     */
    val getImagePaints(int index) {
        return withPage(index, [&](QPDFPageObjectHelper& page) {
            auto unreadable = [index](std::string const& reason) {
                return makeError("Page " + std::to_string(index) + ": content cannot be read: " + reason,
                                 "damaged_pdf");
            };
            size_t const warningsBefore = qpdf_->numWarnings();
            std::vector<ImagePaint> paints;
            try {
                paints = ImagePaintReader(page).read();
            } catch (std::runtime_error const& e) {
                return unreadable(e.what());
            }
            if (qpdf_->numWarnings() > warningsBefore) {
                // qpdf recovered from something in the content; what it skipped is unknown.
                return unreadable(qpdf_->getWarnings().at(warningsBefore).what());
            }
            return toJsArray(paints, [](ImagePaint const& paint) {
                QPDFObjectHandle::Matrix m = paint.matrix.getAsMatrix();
                val matrix = val::array();
                for (double value : {m.a, m.b, m.c, m.d, m.e, m.f}) {
                    matrix.call<void>("push", value);
                }
                val entry = val::object();
                entry.set("ref", objRef(paint.image));
                entry.set("matrix", matrix);
                return entry;
            });
        });
    }

    /**
     * Filter the content streams of every page, and of the form XObjects
     * they draw (each once), with a preset (see "Content filter" above).
     * Options (CONTENT_FILTER_OPTION_KEYS): preset.
     * Returns {pageStreams, formStreams, operatorsKept, operatorsRemoved}.
     *
     * All streams or none: content that cannot be read reliably (a bad
     * token, anything qpdf warns about) fails with damaged_pdf and leaves
     * the document unchanged. An unknown preset is invalid_argument.
     */
    val filterContent(val options) {
        return withDocument([&]() {
            checkOptionKeys(options, CONTENT_FILTER_OPTION_KEYS, "content filter options");
            std::optional<std::string> const presetOption = stringOption(options, "preset");
            if (!presetOption) {
                return makeError("content filter options: preset is required", "invalid_argument");
            }
            std::string const& presetName = *presetOption;
            std::optional<ContentFilterPreset> preset = contentFilterPreset(presetName);
            if (!preset) {
                return makeError("Unknown content filter preset: " + presetName, "invalid_argument");
            }
            ContentFilterRun run(*qpdf_, *preset);
            // findSharedForms reads every object of the file, content streams
            // included, but not their data: what qpdf warns about there concerns
            // the file, not its content, and is not this call's. The window
            // below covers parsing the content.
            run.findSharedForms();
            size_t const warningsBefore = qpdf_->numWarnings();
            try {
                run.read();
            } catch (std::runtime_error const& e) {
                return makeError(std::string("Content cannot be read: ") + e.what(), "damaged_pdf");
            }
            if (qpdf_->numWarnings() > warningsBefore) {
                // qpdf recovered from something in the content; what it skipped is unknown.
                return makeError("Content cannot be read: " + std::string(qpdf_->getWarnings().at(warningsBefore).what()),
                                 "damaged_pdf");
            }
            run.apply();
            return run.report();
        });
    }

    /**
     * Remove fonts and XObjects that no content stream of a page, or of a
     * form XObject it uses, refers to (qpdf's removeUnreferencedResources,
     * after pushing inherited resources to the pages). Where qpdf cannot be
     * sure (unreadable content, a name it cannot resolve), it keeps the
     * resources of that page; that is not an error.
     */
    val removeUnreferencedResources() {
        return withDocument([&]() {
            QPDFPageDocumentHelper pages(*qpdf_);
            pages.pushInheritedAttributesToPage();
            pages.removeUnreferencedResources();
            return makeSuccess();
        });
    }

    /**
     * Remove parts of the document that its display does not need, named as
     * in DOCUMENT_PARTS (see "Document parts" above). An unknown name is
     * invalid_argument and removes nothing.
     */
    val removeDocumentParts(val parts) {
        return withDocument([&]() {
            if (!val::global("Array").call<bool>("isArray", parts)) {
                return makeError("document parts must be an array", "invalid_argument");
            }
            std::vector<std::string> names;
            unsigned int const length = parts["length"].as<unsigned int>();
            for (unsigned int i = 0; i < length; ++i) {
                if (!parts[i].isString()) {
                    return makeError("document parts must be strings", "invalid_argument");
                }
                std::string name = parts[i].as<std::string>();
                if (std::find(DOCUMENT_PARTS.begin(), DOCUMENT_PARTS.end(), name) == DOCUMENT_PARTS.end()) {
                    return makeError("Unknown document part: " + name, "invalid_argument");
                }
                names.push_back(name);
            }
            PartHolders holders(*qpdf_);
            for (std::string const& name : names) {
                removeDocumentPart(holders, name);
            }
            return makeSuccess();
        });
    }

private:
    static std::string notAStream(int objId, int generation) {
        return "Object " + std::to_string(objId) + " " + std::to_string(generation) + " is not a stream";
    }

    // Runs `body` on the loaded document: rejects disposed/unloaded instances
    // and converts exceptions via guarded().
    template <typename Body>
    val withDocument(Body&& body) {
        if (closed_) {
            return makeDisposedError();
        }
        if (!qpdf_) {
            return makeNoPdfError();
        }
        return guarded(body);
    }

    // Runs `body` on the page at a 0-based index; invalid_argument when out of range.
    template <typename Body>
    val withPage(int index, Body&& body) {
        return withDocument([&]() {
            auto pages = QPDFPageDocumentHelper(*qpdf_).getAllPages();
            if (index < 0 || static_cast<size_t>(index) >= pages.size()) {
                return makeError("Page index " + std::to_string(index) + " out of range (0 to " +
                                     std::to_string(pages.size()) + " exclusive)",
                                 "invalid_argument");
            }
            return body(pages[static_cast<size_t>(index)]);
        });
    }

    std::unique_ptr<QPDF> qpdf_;
    std::vector<uint8_t> inputBuffer_;   // Keeps PDF data alive for qpdf
    std::vector<uint8_t> outputBuffer_;  // Keeps typed_memory_view valid
    bool closed_;
};

// --- Embind bindings ---
// All methods use emscripten::val for structured JS interop.
// No value_object or register_vector needed: all I/O is via val objects
// and typed_memory_view for binary data output.

EMSCRIPTEN_BINDINGS(qpdf_wrapper) {
    class_<QpdfWasmWrapper>("QpdfWasmWrapper")
        .constructor<>()
        .function("loadPdf", &QpdfWasmWrapper::loadPdf)
        .function("getImages", &QpdfWasmWrapper::getImages)
        .function("getStreamData", &QpdfWasmWrapper::getStreamData)
        .function("getRawStreamData", &QpdfWasmWrapper::getRawStreamData)
        .function("replaceImageStream", &QpdfWasmWrapper::replaceImageStream)
        .function("isEncrypted", &QpdfWasmWrapper::isEncrypted)
        .function("writePdf", &QpdfWasmWrapper::writePdf)
        .function("readImage", &QpdfWasmWrapper::readImage)
        .function("close", &QpdfWasmWrapper::close)
        .function("getPageCount", &QpdfWasmWrapper::getPageCount)
        .function("getPageInfo", &QpdfWasmWrapper::getPageInfo)
        .function("getImagePaints", &QpdfWasmWrapper::getImagePaints)
        .function("filterContent", &QpdfWasmWrapper::filterContent)
        .function("removeUnreferencedResources", &QpdfWasmWrapper::removeUnreferencedResources)
        .function("removeDocumentParts", &QpdfWasmWrapper::removeDocumentParts);
}
