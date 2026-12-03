export function decodeUpdate(update: Uint8Array): {
    structs: (import("../index.js").GC | import("../index.js").Item | import("../index.js").Skip)[];
    ds: import("./ids.js").IdSet;
};
