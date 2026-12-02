export class UpdateDecoder {
    /**
     * @param {decoding.Decoder} decoder
     */
    constructor(decoder: decoding.Decoder);
    dsCurrVal: number;
    restDecoder: decoding.Decoder<ArrayBufferLike>;
    /** @type {Array<string>} */
    keys: Array<string>;
    keyClockDecoder: decoding.UintOptRleDecoder;
    clientDecoder: decoding.UintOptRleDecoder;
    leftClockDecoder: decoding.IntDiffOptRleDecoder;
    rightClockDecoder: decoding.IntDiffOptRleDecoder;
    infoDecoder: decoding.RleDecoder<number>;
    stringDecoder: StringColDecoder;
    typeRefDecoder: decoding.UintOptRleDecoder;
    lenDecoder: decoding.UintOptRleDecoder;
    /** @type {Array<number>} */
    clients: Array<number>;
    resetDsCurVal(): void;
    /** @return {number} */
    readDsClock(): number;
    /** @return {number} */
    readDsLen(): number;
    /** @return {ID} */
    readLeftID(): ID;
    /** @return {ID} */
    readRightID(): ID;
    /**
     * Read the next client id.
     * YP26: an index in the update's client table (a new one's id follows it).
     *
     * @return {number}
     */
    readClient(): number;
    /**
     * YP26: a delete set's client, from the client table.
     * @return {number}
     */
    readDsClient(): number;
    /** @return {number} info An unsigned 8-bit integer */
    readInfo(): number;
    /** @return {string} */
    readString(): string;
    /** @return {number} An unsigned 8-bit integer */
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
import * as decoding from 'lib0-v14/decoding';
/**
 * Compact UTF-8 string column decoder (wire-compatible with lib0 `StringDecoder`).
 */
declare class StringColDecoder {
    /** @param {Uint8Array} uint8Array */
    constructor(uint8Array: Uint8Array);
    decoder: decoding.UintOptRleDecoder;
    str: string;
    spos: number;
    /** @return {string} */
    read(): string;
}
import { ID } from './ID.js';
export {};
