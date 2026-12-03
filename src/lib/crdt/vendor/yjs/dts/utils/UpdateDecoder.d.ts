export class UpdateDecoder {
    /** @param {bin.Decoder} decoder */
    constructor(decoder: bin.Decoder);
    dsCurrVal: number;
    /** @type {Array<number>} */
    _lc: Array<number>;
    /** @type {Array<number>} */
    _rc: Array<number>;
    _lIdx: number;
    restDecoder: bin.Decoder;
    /** @type {Array<string>} */
    keys: Array<string>;
    /** @type {Array<number>} */
    clients: Array<number>;
    resetDsCurVal(): void;
    /** @return {number} */
    readDsClock(): number;
    /** @return {number} */
    readDsLen(): number;
    /** @return {number} */
    _readClientIndex(): number;
    /** @param {boolean} [same] @return {ID} */
    readLeftID(same?: boolean): ID;
    /** @return {ID} */
    readRightID(): ID;
    /** @return {number} */
    readClient(): number;
    /** @return {number} */
    readDsClient(): number;
    /** @return {number} */
    readInfo(): number;
    /** @return {string} */
    readString(): string;
    /** @return {number} */
    readTypeRef(): number;
    /** @return {number} */
    readLen(): number;
    /** @return {any} */
    readAny(): any;
    /** @return {Uint8Array} */
    readBuf(): Uint8Array;
    /** @return {string} */
    readKey(): string;
}
import * as bin from './bin.js';
import { ID } from './ID.js';
