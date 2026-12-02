/**
 * The update encoding this fork writes and reads, in upstream's reserved
 * feature-flag varuint (upstream writes `0`): `1`, a string table per update.
 */
export const UPDATE_ENCODING: 1;
export class UpdateEncoder {
    restEncoder: encoding.Encoder;
    dsCurrVal: number;
    /** @type {Map<string,number>} */
    keyMap: Map<string, number>;
    /** @type {number} */
    keyClock: number;
    keyClockEncoder: encoding.UintOptRleEncoder;
    clientEncoder: encoding.UintOptRleEncoder;
    leftClockEncoder: encoding.IntDiffOptRleEncoder;
    rightClockEncoder: encoding.IntDiffOptRleEncoder;
    infoEncoder: encoding.RleEncoder<number>;
    stringEncoder: StringColEncoder;
    typeRefEncoder: encoding.UintOptRleEncoder;
    lenEncoder: encoding.UintOptRleEncoder;
    /** @type {Map<number,number>} */
    clientTable: Map<number, number>;
    resetIdSetCurVal(): void;
    /** @param {number} clock */
    writeIdSetClock(clock: number): void;
    /** @param {number} len */
    writeIdSetLen(len: number): void;
    /**
     * YP26: write `client` to the client column as its index in the update's
     * client table, in first-use order: a new client's index (the table's
     * size) is followed by its id, once.
     *
     * @param {number} client
     */
    clientIndex(client: number): void;
    toUint8Array(): Uint8Array<ArrayBuffer>;
    /** @param {ID} id */
    writeLeftID(id: ID): void;
    /** @param {ID} id */
    writeRightID(id: ID): void;
    /** @param {number} client */
    writeClient(client: number): void;
    /**
     * YP26: a delete set's client goes through the client table too.
     * @param {number} client
     */
    writeDsClient(client: number): void;
    /** @param {number} info An unsigned 8-bit integer */
    writeInfo(info: number): void;
    /** @param {string} s */
    writeString(s: string): void;
    /** @param {number} info An unsigned 8-bit integer */
    writeTypeRef(info: number): void;
    /** @param {number} len */
    writeLen(len: number): void;
    /** @param {any} any */
    writeAny(any: any): void;
    /** @param {Uint8Array} buf */
    writeBuf(buf: Uint8Array): void;
    /** @param {string} key */
    writeKey(key: string): void;
}
import * as encoding from 'lib0-v14/encoding';
/**
 * Compact UTF-8 string column encoder (wire-compatible with lib0 `StringEncoder`).
 */
declare class StringColEncoder {
    /** @type {Array<string>} */
    sarr: Array<string>;
    s: string;
    lensE: encoding.UintOptRleEncoder;
    /** @param {string} str */
    write(str: string): void;
    toUint8Array(): Uint8Array<ArrayBuffer>;
}
export {};
