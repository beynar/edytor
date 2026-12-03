import type { Encoder, Decoder } from './vendor/yjs/dts/utils/bin.js';

export type { Encoder, Decoder };
export {
	createEncoder,
	length,
	toUint8Array,
	encode,
	write,
	writeUint8Array,
	writeVarUint,
	writeVarInt,
	writeVarUint8Array,
	writeVarString,
	createDecoder,
	readUint8,
	readUint8Array,
	readVarUint,
	readVarInt,
	readVarUint8Array,
	readVarString,
	Observable
} from './vendor/yjs/dts/utils/bin.js';

export declare const writeUint8: (e: Encoder, num: number) => void;
export declare const hasContent: (d: Decoder) => boolean;
export declare const peekVarUint: (d: Decoder) => number;
export declare const getUnixTime: () => number;
