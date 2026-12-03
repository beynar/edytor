/**
 * Compact binary encoder/decoder and Observable (YP36: replaces `lib0-v14`
 * in the shipped bundle while keeping the exact `{ cpos, cbuf, bufs }` /
 * `{ arr, pos }` shapes and wire encoding).
 */
export const utf8Enc: TextEncoder;
export const utf8Dec: TextDecoder;
export function createEncoder(): Encoder;
export function length(e: Encoder): number;
export function toUint8Array(e: Encoder): Uint8Array<ArrayBuffer>;
export function encode(f: (e: Encoder) => void): Uint8Array<ArrayBuffer>;
export function write(e: Encoder, num: number): void;
export function writeUint8Array(e: Encoder, arr: Uint8Array): void;
export function writeVarUint(e: Encoder, num: number): void;
export function writeVarInt(e: Encoder, num: number): void;
export function writeVarUint8Array(e: Encoder, arr: Uint8Array): void;
export function writeVarString(e: Encoder, str: string): void;
export function createDecoder(arr: Uint8Array): Decoder;
export function readUint8(d: Decoder): number;
export function readUint8Array(d: Decoder, len: number): Uint8Array;
export function readVarUint(d: Decoder): number;
export function readVarInt(d: Decoder): number;
export function readVarUint8Array(d: Decoder): Uint8Array;
export function readVarString(d: Decoder): string;
/**
 * @template {Record<string, (...args: any[]) => any>} EVENTS
 */
export class Observable<EVENTS extends Record<string, (...args: any[]) => any>> {
    /** @type {Map<string, Set<(...args: any[]) => any>>} */
    _observers: Map<string, Set<(...args: any[]) => any>>;
    /**
     * @template {keyof EVENTS & string} NAME
     * @param {NAME} name
     * @param {EVENTS[NAME]} f
     */
    on<NAME extends keyof EVENTS & string>(name: NAME, f: EVENTS[NAME]): EVENTS[NAME];
    /**
     * @template {keyof EVENTS & string} NAME
     * @param {NAME} name
     * @param {EVENTS[NAME]} f
     */
    once<NAME extends keyof EVENTS & string>(name: NAME, f: EVENTS[NAME]): void;
    /**
     * @template {keyof EVENTS & string} NAME
     * @param {NAME} name
     * @param {EVENTS[NAME]} f
     */
    off<NAME extends keyof EVENTS & string>(name: NAME, f: EVENTS[NAME]): void;
    /**
     * @template {keyof EVENTS & string} NAME
     * @param {NAME} name
     * @param {Parameters<EVENTS[NAME]>} args
     */
    emit<NAME extends keyof EVENTS & string>(name: NAME, args: Parameters<EVENTS[NAME]>): void;
    destroy(): void;
}
export type Encoder = {
    cpos: number;
    cbuf: Uint8Array<ArrayBuffer>;
    bufs: Array<Uint8Array<ArrayBuffer>>;
};
export type Decoder = {
    arr: Uint8Array;
    pos: number;
};
