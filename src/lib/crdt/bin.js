import { write, readVarUint } from './vendor/yjs/src/utils/bin.js';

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
} from './vendor/yjs/src/utils/bin.js';

export const writeUint8 = write;
/** @param {import('./vendor/yjs/dts/utils/bin.js').Decoder} d */
export const hasContent = (d) => d.pos !== d.arr.length;
/** @param {import('./vendor/yjs/dts/utils/bin.js').Decoder} d */
export const peekVarUint = (d) => {
	const pos = d.pos;
	const n = readVarUint(d);
	d.pos = pos;
	return n;
};
export const getUnixTime = () => Date.now();
