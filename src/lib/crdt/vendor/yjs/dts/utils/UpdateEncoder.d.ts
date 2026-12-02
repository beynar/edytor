export const UPDATE_ENCODING: 2;
export class UpdateEncoder {
    restEncoder: bin.Encoder;
    dsCurrVal: number;
    /** @type {Array<number>} */
    _lc: Array<number>;
    /** @type {Array<number>} */
    _rc: Array<number>;
    _lClient: number;
    _lIdx: number;
    /** @type {Map<string,number>} */
    keyMap: Map<string, number>;
    keyClock: number;
    /** @type {Map<number,number>} */
    clientTable: Map<number, number>;
    resetIdSetCurVal(): void;
    /** @param {number} clock */
    writeIdSetClock(clock: number): void;
    /** @param {number} len */
    writeIdSetLen(len: number): void;
    /** @param {number} client @return {number} */
    clientIndex(client: number): number;
    toUint8Array(): Uint8Array<ArrayBuffer>;
    /** @param {ID} id @param {boolean} [same] */
    writeLeftID(id: ID, same?: boolean): void;
    /** @param {ID} id */
    writeRightID(id: ID): void;
    /** @param {number} client */
    writeClient(client: number): void;
    /** @param {number} client */
    writeDsClient(client: number): void;
    /** @param {number} info */
    writeInfo(info: number): void;
    /** @param {string} s */
    writeString(s: string): void;
    /** @param {number} info */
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
import * as bin from './bin.js';
