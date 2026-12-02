import {
	write,
	readVarUint,
	type Decoder
} from './vendor/yjs/src/utils/bin.js';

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
	Observable,
	type Encoder,
	type Decoder
} from './vendor/yjs/src/utils/bin.js';

export const writeUint8 = write;
export const hasContent = (d: Decoder): boolean => d.pos !== d.arr.length;
export const peekVarUint = (d: Decoder): number => {
	const pos = d.pos;
	const n = readVarUint(d);
	d.pos = pos;
	return n;
};
export const getUnixTime = (): number => Date.now();
