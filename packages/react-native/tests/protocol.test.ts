import { describe, expect, it } from 'vitest';
import {
	applySlices,
	createSliceDiffer,
	decodeBase64,
	diffSlices,
	encodeBase64,
	envelope,
	INITIAL_STATE,
	injectionScript,
	isSafeOpenHref,
	isUrgent,
	parseHostEnvelope,
	parseSurfaceEnvelope,
	PROTOCOL_VERSION,
	utf8Decode,
	utf8Encode,
	type HostToSurfaceMessage,
	type SurfaceStateSnapshot
} from '../src/protocol.js';

/** The platform's codec is the reference: the package's own must agree with it byte for byte. */
const reference = (bytes: Uint8Array) => {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
};

const pseudoRandom = (length: number, seed = 1) => {
	const bytes = new Uint8Array(length);
	let x = seed >>> 0;
	for (let i = 0; i < length; i++) {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		bytes[i] = x >>> 24;
	}
	return bytes;
};

describe('base64', () => {
	it('encodes and decodes nothing', () => {
		expect(encodeBase64(new Uint8Array(0))).toBe('');
		expect(decodeBase64('')).toEqual(new Uint8Array(0));
	});

	it('pads one, two and three trailing bytes as the standard does', () => {
		for (const text of ['f', 'fo', 'foo', 'foob', 'fooba', 'foobar']) {
			const bytes = utf8Encode(text);
			expect(encodeBase64(bytes)).toBe(reference(bytes));
			expect(utf8Decode(decodeBase64(encodeBase64(bytes)))).toBe(text);
		}
		expect(encodeBase64(utf8Encode('f'))).toBe('Zg==');
		expect(encodeBase64(utf8Encode('fo'))).toBe('Zm8=');
		expect(encodeBase64(utf8Encode('foo'))).toBe('Zm9v');
	});

	it('round-trips every byte value', () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
		const text = encodeBase64(bytes);
		expect(text).toBe(reference(bytes));
		expect(decodeBase64(text)).toEqual(bytes);
	});

	it('round-trips UTF-8 text of one to four bytes a character', () => {
		const text = `héllo — 日本語 🙂 \u0000 ${String.fromCodePoint(0x1f469, 0x200d, 0x1f4bb)} \u202eabc`;
		const bytes = utf8Encode(text);
		expect(bytes).toEqual(new TextEncoder().encode(text));
		expect(utf8Decode(decodeBase64(encodeBase64(bytes)))).toBe(text);
	});

	it('round-trips 100 KB across its chunk boundaries', () => {
		for (const length of [100 * 1024, 3 * 4096 - 1, 3 * 4096, 3 * 4096 + 1, 3 * 4096 * 2 + 2]) {
			const bytes = pseudoRandom(length, length);
			const text = encodeBase64(bytes);
			expect(text.length).toBe(Math.ceil(length / 3) * 4);
			expect(text).toBe(reference(bytes));
			expect(decodeBase64(text)).toEqual(bytes);
		}
	});

	it('decodes the URL-safe alphabet and unpadded input', () => {
		const bytes = Uint8Array.from([0xfb, 0xff, 0xfe, 0x3e, 0x3f]);
		const standard = encodeBase64(bytes);
		const urlSafe = standard.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
		expect(standard).toMatch(/[+/]/);
		expect(decodeBase64(urlSafe)).toEqual(bytes);
	});

	it('refuses what is not base64', () => {
		expect(() => decodeBase64('Zm9v!')).toThrow(RangeError);
		expect(() => decodeBase64('Zm9vé')).toThrow(RangeError);
		expect(() => decodeBase64('Z')).toThrow(RangeError);
	});

	it('replaces a lone surrogate instead of writing invalid UTF-8', () => {
		expect(utf8Decode(utf8Encode('a\ud800b'))).toBe(`a${String.fromCharCode(0xfffd)}b`);
	});
});

describe('envelope', () => {
	it('wraps messages with the protocol version and the session', () => {
		expect(envelope([{ type: 'host.cmd', cmd: { name: 'undo' } }], 3)).toEqual({
			v: PROTOCOL_VERSION,
			epoch: 3,
			msgs: [{ type: 'host.cmd', cmd: { name: 'undo' } }]
		});
	});

	it('parses a frame given as a string or as an object', () => {
		const frame = envelope([{ type: 'surface.hydrated', docKey: 'a', ms: 4, blocks: 2 }], 7);
		expect(parseSurfaceEnvelope(JSON.stringify(frame))).toEqual(frame);
		expect(parseSurfaceEnvelope(frame)).toEqual(frame);
	});

	it('refuses what is not a version 1 envelope', () => {
		for (const raw of [
			'',
			'not json',
			'null',
			'[]',
			'{"v":2,"epoch":0,"msgs":[]}',
			'{"v":1,"epoch":0}',
			'{"v":1,"epoch":0,"msgs":{}}',
			42,
			null,
			undefined
		])
			expect(parseSurfaceEnvelope(raw)).toBeNull();
	});

	it('drops messages of a type it does not know and keeps the rest', () => {
		const parsed = parseSurfaceEnvelope({
			v: 1,
			epoch: 2,
			msgs: [
				{ type: 'surface.futureThing', x: 1 },
				{ type: 'host.cmd', cmd: { name: 'undo' } },
				'text',
				null,
				{ type: 'intent.openLink', href: 'https://example.com' }
			]
		});
		expect(parsed?.msgs).toEqual([{ type: 'intent.openLink', href: 'https://example.com' }]);
	});

	it('reads a missing or broken session number as 0', () => {
		expect(parseSurfaceEnvelope({ v: 1, msgs: [] })?.epoch).toBe(0);
		expect(parseSurfaceEnvelope({ v: 1, epoch: 'x', msgs: [] })?.epoch).toBe(0);
		expect(parseSurfaceEnvelope({ v: 1, epoch: Infinity, msgs: [] })?.epoch).toBe(0);
	});

	it('keeps host and surface vocabularies apart', () => {
		const host = envelope([{ type: 'host.readonly', readonly: true }], 1);
		expect(parseHostEnvelope(host)?.msgs).toHaveLength(1);
		expect(parseSurfaceEnvelope(host)?.msgs).toHaveLength(0);
	});

	it('sends at once what cannot wait for a frame', () => {
		expect(isUrgent('surface.ready')).toBe(true);
		expect(isUrgent('surface.ack')).toBe(true);
		expect(isUrgent('intent.openLink')).toBe(true);
		expect(isUrgent('surface.state')).toBe(false);
		expect(isUrgent('surface.layout')).toBe(false);
		expect(isUrgent('crdt.update')).toBe(false);
	});
});

describe('injectionScript', () => {
	/** Run the script as a WebView would, against a page that only has the receiver. */
	const deliver = (script: string): unknown => {
		let received: unknown;
		const page = { __edytorRecv: (raw: string) => (received = JSON.parse(raw)) };
		new Function('window', script)(page);
		return received;
	};

	it('delivers the frame to the page unchanged', () => {
		const frame = envelope<HostToSurfaceMessage>(
			[{ type: 'host.cmd', cmd: { name: 'insertText', text: 'héllo 🙂' }, reqId: 4 }],
			2
		);
		expect(deliver(injectionScript(frame))).toEqual(frame);
	});

	it('never lets content end the script, the line or the string', () => {
		const text = `</script><script>alert(1)</script><!-- "'\\ \n\r ${String.fromCharCode(0x2028, 0x2029)} \${x} \``;
		const frame = envelope<HostToSurfaceMessage>(
			[{ type: 'host.cmd', cmd: { name: 'insertText', text } }],
			1
		);
		const script = injectionScript(frame);
		expect(script).not.toMatch(/[<>]/);
		expect(script).not.toContain(String.fromCharCode(0x2028));
		expect(script).not.toContain(String.fromCharCode(0x2029));
		expect(script.split('\n')).toHaveLength(1);
		expect(deliver(script)).toEqual(frame);
	});

	it('does nothing on a page that has no receiver', () => {
		expect(() => new Function('window', injectionScript(envelope([], 0)))({})).not.toThrow();
	});
});

describe('slice diffing', () => {
	const next = (patch: Partial<SurfaceStateSnapshot>): SurfaceStateSnapshot => ({
		...INITIAL_STATE,
		...patch
	});

	it('reports nothing when nothing changed, whatever the object identities', () => {
		expect(diffSlices(INITIAL_STATE, structuredClone(INITIAL_STATE))).toBeNull();
	});

	it('reports only the slices that changed, whole', () => {
		const toolbar = {
			visible: true,
			marks: { bold: true },
			blockType: 'paragraph',
			collapsed: false
		};
		expect(diffSlices(INITIAL_STATE, next({ toolbar }))).toEqual({ toolbar });
	});

	it('a differ sends everything first, then only changes', () => {
		const differ = createSliceDiffer<SurfaceStateSnapshot>();
		expect(Object.keys(differ.diff(INITIAL_STATE) ?? {}).sort()).toEqual(
			Object.keys(INITIAL_STATE).sort()
		);
		expect(differ.diff(structuredClone(INITIAL_STATE))).toBeNull();
		const doc = { ...INITIAL_STATE.doc, version: 1, canUndo: true };
		expect(differ.diff(next({ doc }))).toEqual({ doc });
		expect(differ.diff(next({ doc: { ...doc } }))).toBeNull();
		differ.reset();
		expect(Object.keys(differ.diff(next({ doc })) ?? {})).toHaveLength(
			Object.keys(INITIAL_STATE).length
		);
	});

	it('applying a patch keeps the identity of every untouched slice', () => {
		const find = { ...INITIAL_STATE.find, open: true, query: 'a' };
		const applied = applySlices(INITIAL_STATE, { find });
		expect(applied).not.toBe(INITIAL_STATE);
		expect(applied.find).toBe(find);
		expect(applied.toolbar).toBe(INITIAL_STATE.toolbar);
		expect(applySlices(INITIAL_STATE, {})).toBe(INITIAL_STATE);
	});

	it('a diff applied to the previous state gives the next one', () => {
		const target = next({
			selection: { kind: 'caret', blockId: 'b1', blockType: 'heading', blockIds: [] },
			table: { ...INITIAL_STATE.table, active: true, tableId: 't', rows: 2, cols: 3 }
		});
		const patch = diffSlices(INITIAL_STATE, target);
		expect(applySlices(INITIAL_STATE, patch!)).toEqual(target);
	});
});

describe('isSafeOpenHref', () => {
	it('allows only http, https, mailto, and tel URLs without control characters', () => {
		expect(isSafeOpenHref('https://edytor.dev/docs')).toBe(true);
		expect(isSafeOpenHref('http://localhost:3000')).toBe(true);
		expect(isSafeOpenHref('mailto:team@edytor.dev')).toBe(true);
		expect(isSafeOpenHref('tel:+33123456789')).toBe(true);
		expect(isSafeOpenHref('javascript:alert(1)')).toBe(false);
		expect(isSafeOpenHref('JAVASCRIPT:alert(1)')).toBe(false);
		expect(isSafeOpenHref('data:text/html,<script>alert(1)</script>')).toBe(false);
		expect(isSafeOpenHref('file:///etc/passwd')).toBe(false);
		expect(isSafeOpenHref('https://edytor.dev/\nfoo')).toBe(false);
		expect(isSafeOpenHref('')).toBe(false);
		expect(isSafeOpenHref(null)).toBe(false);
	});
});
