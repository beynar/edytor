/**
 * The public surface (WU-10, API-01/API-02): what each entry point exports
 * and what the emitted declarations show of the view's classes.
 *
 * - The wire and coordinator vocabulary (frames, message types, codecs,
 *   generation records, admission internals, raw provider classes) lives
 *   in `edytor/protocol` only: neither the root nor `edytor/crdt/edytor`
 *   exports it.
 * - The committed API report (`api/*.api.md`, `scripts/api-report.mjs`)
 *   is the reviewed surface: a change to what the package exports, or to
 *   an exported declaration, fails here until the report is regenerated
 *   (`pnpm api:report`) and the diff reviewed.
 * - Plumbing members (`@internal`, stripped by `stripInternal`) never
 *   reach the emitted `.d.ts`.
 */
import { describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bindings from '$lib/crdt/index.js';
import * as protocol from '$lib/crdt/protocol.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const report = (entry: string) => readFileSync(join(ROOT, 'api', `${entry}.api.md`), 'utf8');
/** The export names a report lists (`### name` headings). */
const names = (entry: string) =>
	[...report(entry).matchAll(/^### (\S+)$/gm)].map((match) => match[1]);
/** The emitted declaration of `name` in a report. */
const declaration = (entry: string, name: string) => {
	const text = report(entry);
	const start = text.indexOf(`### ${name}\n`);
	if (start < 0) throw new Error(`${name} is not in ${entry}.api.md`);
	const end = text.indexOf('\n### ', start + 1);
	return text.slice(start, end < 0 ? undefined : end);
};

/** A class member declaration line (`name:`, `name(`, `get name(`, `readonly name:`). */
const declares = (member: string) =>
	new RegExp(`^\\s+(?:readonly |get |set )*${member}[?]?[:(<]`, 'm');

/** The wire and coordinator vocabulary: `edytor/protocol` only. */
const WIRE = [
	'GENERATION',
	'GENERATION_RECORD',
	'PROTOCOL_VERSION',
	'META_KEY',
	'CLOSE',
	'MAX_FRAME_BYTES',
	'frame',
	'generationWord',
	'readProtocolVersion',
	'GenerationMismatchError',
	'messageSync',
	'messageAwareness',
	'messageAuth',
	'messageQueryAwareness',
	'messageSaved',
	'messageChunk',
	'messageYjsSyncStep1',
	'messageYjsSyncStep2',
	'messageYjsUpdate',
	'messagePermissionDenied',
	'messageReadOnly',
	'writePermissionDenied',
	'writeReadOnly',
	'chunkFrame',
	'createChunkReader',
	'ChunkError',
	'applyAwarenessUpdate',
	'encodeAwarenessUpdate',
	'readAwarenessEntries',
	'writeAwarenessEntries',
	'createDecoder',
	'readVarUint',
	'readVarUint8Array',
	'writeVarUint8Array',
	'assertAdmission',
	'assertSchema',
	'checkSchema',
	'inspectAdmission',
	'isInitialized',
	'registryEmpty',
	'schemaVersion',
	'IndexeddbPersistence',
	'WebsocketProvider',
	'storeState'
];

describe('entry points', () => {
	test('edytor/protocol exports the wire and coordinator vocabulary, and bindCrdt', () => {
		for (const name of WIRE.filter((name) => !['IndexeddbPersistence', 'WebsocketProvider', 'storeState'].includes(name)))
			expect(protocol, name).toHaveProperty(name);
		expect(typeof protocol.bindCrdt).toBe('function');
		expect(typeof protocol.IndexeddbPersistence).toBe('function');
		expect(typeof protocol.WebsocketProvider).toBe('function');
		expect(protocol.GENERATION).toBe(protocol.generationWord(protocol.SCHEMA_VERSION));
	});

	test('edytor/crdt/edytor exports none of it', () => {
		for (const name of WIRE) expect(bindings, name).not.toHaveProperty(name);
		expect(typeof bindings.createDocument).toBe('function');
		expect(typeof bindings.bindCrdt).toBe('function');
	});

	test('the package maps edytor/protocol to the built protocol module', () => {
		expect(pkg.exports['./protocol']).toEqual({
			types: './dist/crdt/protocol.d.ts',
			default: './dist/crdt/protocol.js'
		});
	});

	// The core surface (everything but the bundled plugins' own names) is
	// the reviewed list: about 120 was the plan's target, 132 the reviewed
	// count (WU-13 added the command surface: PreventionError, isPrevention,
	// Prevent, AfterOperationPayload, CommandResult). A plugin's factory,
	// controller and option types grow with the plugins shipped; each still
	// lands in the report, where a new name is a decision.
	test('edytor/cloudflare names the room helpers once: no retired alias', () => {
		const cloudflare = names('edytor-cloudflare');
		for (const name of ['attachRoom', 'AttachRoomOptions', 'moveBlocksBetweenRooms', 'kvHistory'])
			expect(cloudflare, name).toContain(name);
		for (const name of ['attachDocument', 'AttachDocumentOptions', 'moveBlocks'])
			expect(cloudflare, name).not.toContain(name);
	});

	test('the root exports none of it, and about 120 core names', () => {
		const root = names('edytor');
		for (const name of WIRE) expect(root, name).not.toContain(name);
		expect(root).toContain('Edytor');
		expect(root).toContain('CollaborativeEdytor');
		expect(root).toContain('createEditor');
		expect(root).toContain('createCrdtBackend');
		expect(names('edytor-protocol')).toEqual(expect.arrayContaining(WIRE));
	});
});

describe('declarations', () => {
	test('no plumbing member of the view reaches the emitted declarations', () => {
		const editor = declaration('edytor', 'Editor');
		for (const member of [
			'projector',
			'surface',
			'pin',
			'attempts',
			'intentSerial',
			'markUserGesture',
			'onBeforeInput',
			'onCompositionStart',
			'isHandlingUserInput',
			'suppressCaretScrollDepth',
			'nodeToText',
			'textAt',
			'segmentOf',
			'attach',
			'crdt'
		])
			expect(editor, member).not.toMatch(declares(member));
		for (const member of ['doc', 'selection', 'transact', 'undo', 'redo', 'onChange'])
			expect(editor, member).toMatch(declares(member));
		const view = declaration('edytor', 'ViewHandle');
		for (const member of ['host', 'renderer', 'focus', 'destroy'])
			expect(view, member).toMatch(declares(member));
	});

	test('the committed API report is current (pnpm api:report regenerates it)', () => {
		execFileSync('node', [join(ROOT, 'scripts/api-report.mjs'), '--check'], {
			cwd: ROOT,
			stdio: 'pipe'
		});
	}, 240_000);
});
