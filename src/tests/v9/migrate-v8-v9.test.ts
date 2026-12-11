import { afterEach, describe, expect, test } from 'vitest';
import { Y } from '../../lib/crdt/engine.js';
import { createDocument } from '../../lib/crdt/index.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	codePlugin,
	columnsPlugin,
	createEditor,
	createLocalBackend,
	createView,
	equationPlugin,
	mediaPlugin,
	point,
	richTextPlugin,
	splitBlock,
	tablePlugin,
	caret,
	type JsonDoc
} from '../../lib/core-entry.js';
import {
	migrateV8Backend,
	migrateV8Doc,
	migrateV8Json,
	needsV8BackendMigration,
	needsV8JsonMigration,
	type JSONDoc
} from '../../lib/crdt/v9/migrate.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const makeLegacyV8Json = (): JSONDoc => ({
	data: { title: 'Legacy v8 page' },
	children: [
		{
			id: 'h1',
			type: 'heading',
			data: { level: 'h1' },
			content: [{ text: 'Welcome to v8' }]
		},
		{
			id: 'p1',
			type: 'paragraph',
			content: [
				{ text: 'Colored ', marks: { color: '#e11d48', bold: true } },
				{ text: 'link', marks: { link: { href: 'https://edytor.dev' } as unknown as string } },
				{ text: ' and ' },
				{
					id: 'ieq1',
					type: 'inlineEquation',
					data: { expression: 'E = mc^2' }
				}
			]
		},
		{
			id: 'b1',
			type: 'bulleted-list-item',
			content: [{ text: 'First bullet' }],
			children: [
				{
					id: 'o1',
					type: 'numbered-list-item',
					content: [{ text: 'Nested ordered' }]
				}
			]
		},
		{
			id: 't1',
			type: 'todo-item',
			data: { checked: true },
			content: [{ text: 'Done task' }]
		},
		{
			id: 'tg1',
			type: 'toggle-heading',
			data: { level: 'h2', open: true },
			content: [{ text: 'Expandable heading' }],
			children: [{ id: 'tg_p', type: 'paragraph', content: [{ text: 'Inside toggle' }] }]
		},
		{
			id: 'code1',
			type: 'code',
			data: { language: 'ts' },
			children: [
				{ id: 'cl1', type: 'codeLine', content: [{ text: 'const x = 1;' }] },
				{ id: 'cl2', type: 'codeLine', content: [{ text: 'export default x;' }] }
			]
		},
		{
			id: 'stray_cl',
			type: 'codeLine',
			content: [{ text: 'Stray line' }]
		},
		{
			id: 'eq1',
			type: 'equation',
			data: { expression: '\\int_0^1 x^2 dx' }
		},
		{
			id: 'tbl1',
			type: 'table',
			data: {
				columns: [
					{ id: 'colA', width: 220 },
					{ id: 'colB', width: 140 }
				]
			},
			children: [
				{
					id: 'r1',
					type: 'tableRow',
					children: [
						{ id: 'c1b', type: 'tableCell', data: { column: 'colB' }, content: [{ text: 'B1' }] },
						{ id: 'c1a', type: 'tableCell', data: { column: 'colA' }, content: [{ text: 'A1' }] }
					]
				},
				{
					id: 'r2',
					type: 'tableRow',
					children: [
						{ id: 'c2c', type: 'tableCell', data: { column: 'colC' }, content: [{ text: 'C2' }] },
						{ id: 'c2a', type: 'tableCell', data: { column: 'colA' }, content: [{ text: 'A2' }] }
					]
				}
			]
		},
		{
			id: 'tbl_nowidth',
			type: 'table',
			data: { columns: [{ id: 'x' }, { id: 'y' }] },
			children: [
				{
					id: 'rw1',
					type: 'tableRow',
					children: [
						{ id: 'cw1', type: 'tableCell', data: { column: 'x' }, content: [{ text: 'X' }] },
						{ id: 'cw2', type: 'tableCell', data: { column: 'y' }, content: [{ text: 'Y' }] }
					]
				}
			]
		},
		{
			id: 'cols1',
			type: 'columns',
			children: [
				{
					id: 'col1',
					type: 'column',
					data: { weight: 1 },
					children: [{ id: 'cp1', type: 'paragraph', content: [{ text: 'Left' }] }]
				},
				{
					id: 'col2',
					type: 'column',
					data: { weight: 2 },
					children: [{ id: 'cp2', type: 'paragraph', content: [{ text: 'Right' }] }]
				}
			]
		},
		{
			id: 'img_svg',
			type: 'image',
			data: { src: 'data:image/svg+xml;utf8,<svg/>', caption: 'Old placeholder' }
		},
		{
			id: 'img_ok',
			type: 'image',
			data: { src: 'https://example.com/photo.png', alt: 'Photo' }
		}
	]
});

describe('edytor/migrate — JSON migration', () => {
	test('converts all v8 JSON structures cleanly, does not mutate input, and is strictly idempotent', () => {
		const raw = makeLegacyV8Json();
		const snapshot = JSON.stringify(raw);

		expect(needsV8JsonMigration(raw)).toBe(true);

		const { doc, report } = migrateV8Json(raw);
		// Original input is untouched
		expect(JSON.stringify(raw)).toBe(snapshot);

		expect(report.changed).toBe(true);
		expect(report.blocksConverted).toBe(5); // bullet, ordered, todo, toggle-heading, stray codeLine
		expect(report.codeBlocksFlattened).toBe(1);
		expect(report.tablesNormalized).toBe(1);
		expect(report.equationsNormalized).toBeGreaterThanOrEqual(2);
		expect(report.marksNormalized).toBe(2);
		expect(report.imagesCleared).toBe(1);

		const byId = new Map(doc.children.map((b) => [b.id, b]));

		// Heading string level -> numeric
		expect(byId.get('h1')).toMatchObject({
			type: 'heading',
			data: { level: 1 },
			runs: [{ text: 'Welcome to v8' }]
		});

		// Marks & inline equation
		expect(byId.get('p1')?.runs).toEqual([
			{ text: 'Colored ', marks: { textColor: '#e11d48', bold: true } },
			{ text: 'link', marks: { link: 'https://edytor.dev' } },
			{ text: ' and ' },
			{ atom: true, id: 'ieq1', type: 'equation', data: { tex: 'E = mc^2' } }
		]);

		// Lists & toggle-heading
		expect(byId.get('b1')?.type).toBe('bullet');
		expect(byId.get('b1')?.children?.[0]?.type).toBe('ordered');
		expect(byId.get('t1')).toMatchObject({ type: 'todo', data: { checked: true } });
		expect(byId.get('tg1')).toMatchObject({ type: 'toggle', data: { open: true } });
		expect(byId.get('tg1')?.data && 'level' in byId.get('tg1')!.data!).toBe(false);

		// Code flattened + stray codeLine -> paragraph
		expect(byId.get('code1')).toEqual({
			id: 'code1',
			type: 'code',
			data: { language: 'ts' },
			runs: [{ text: 'const x = 1;\nexport default x;' }]
		});
		expect(byId.get('stray_cl')?.type).toBe('paragraph');

		// Block equation
		expect(byId.get('eq1')).toEqual({
			id: 'eq1',
			type: 'equation',
			data: { tex: '\\int_0^1 x^2 dx' }
		});

		// Table with explicit widths, out-of-order cells, sparse row, and extra unlisted column
		const tbl1 = byId.get('tbl1')!;
		expect(tbl1.data?.columns).toEqual([
			{ id: 'colA', width: 220 },
			{ id: 'colB', width: 140 },
			{ id: 'colC' }
		]);
		const r1Cells = tbl1.children![0]!.children!;
		const r2Cells = tbl1.children![1]!.children!;
		expect(r1Cells.map((c) => (c.runs?.[0] && 'text' in c.runs[0] ? c.runs[0].text : ''))).toEqual([
			'A1',
			'B1',
			''
		]);
		expect(r2Cells.map((c) => (c.runs?.[0] && 'text' in c.runs[0] ? c.runs[0].text : ''))).toEqual([
			'A2',
			'',
			'C2'
		]);
		for (const row of tbl1.children!) {
			expect(row.children!.map((cell) => cell.data?.column)).toEqual(['colA', 'colB', 'colC']);
		}

		// Already-canonical { id } table without explicit widths is preserved untouched
		const tblNoWidth = byId.get('tbl_nowidth')!;
		expect(tblNoWidth.data?.columns).toEqual([{ id: 'x' }, { id: 'y' }]);
		expect(tblNoWidth.children![0]!.children!.map((cell) => cell.data?.column)).toEqual(['x', 'y']);

		// Columns & column weight -> width
		const cols1 = byId.get('cols1')!;
		expect(cols1.data?.count).toBe(2);
		expect(cols1.children?.[0]?.data).toEqual({ width: 1 });
		expect(cols1.children?.[1]?.data).toEqual({ width: 2 });

		// Images
		expect(byId.get('img_svg')?.data).toEqual({ caption: 'Old placeholder' });
		expect(byId.get('img_ok')?.data).toEqual({
			src: 'https://example.com/photo.png',
			alt: 'Photo'
		});

		// Strict idempotence
		expect(needsV8JsonMigration(doc)).toBe(false);
		const second = migrateV8Json(doc);
		expect(second.report.changed).toBe(false);
		expect(second.doc).toEqual(doc);
	});

	test('respects clearUnsafeSvgImages: false and custom mapImageSrc', () => {
		const raw: JSONDoc = {
			children: [
				{ id: 'i1', type: 'image', data: { src: 'data:image/svg+xml;utf8,<svg/>' } },
				{ id: 'i2', type: 'image', data: { src: 'https://old.cdn/a.png' } }
			]
		};

		const kept = migrateV8Json(raw, { clearUnsafeSvgImages: false });
		expect(kept.report.imagesCleared).toBe(0);
		expect(kept.doc.children[0]?.data?.src).toBe('data:image/svg+xml;utf8,<svg/>');

		const mapped = migrateV8Json(raw, {
			mapImageSrc: (src) =>
				src.startsWith('data:image/svg+xml')
					? undefined
					: src.replace('https://old.cdn/', 'https://new.cdn/')
		});
		expect(mapped.report.imagesCleared).toBe(1);
		expect(mapped.doc.children[0]?.data?.src).toBeUndefined();
		expect(mapped.doc.children[1]?.data?.src).toBe('https://new.cdn/a.png');
	});

	test('preserves existing textColor when color mark is also present', () => {
		const raw: JsonDoc = {
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [{ text: 'hi', marks: { color: 'red', textColor: 'blue' } }]
				}
			]
		};
		const { doc, report } = migrateV8Json(raw);
		expect(report.marksNormalized).toBe(1);
		expect(doc.children[0]?.runs).toEqual([{ text: 'hi', marks: { textColor: 'blue' } }]);
	});
});

describe('edytor/migrate — live local DocBackend migration', () => {
	test('migrates a live local backend atomically without polluting undo history and is idempotent', () => {
		const legacyV9Shape: JsonDoc = {
			children: [
				{ id: 'h1', type: 'heading', data: { level: 'h2' }, runs: [{ text: 'Heading' }] },
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ text: 'Red', marks: { color: '#ef4444' } },
						{ text: ' ' },
						{ text: 'Docs', marks: { link: { href: 'https://edytor.dev' } as unknown as string } },
						{ atom: true, id: 'ie1', type: 'inlineEquation', data: { expression: 'a^2+b^2=c^2' } }
					]
				},
				{ id: 'b1', type: 'bulleted-list-item', runs: [{ text: 'Bullet' }] },
				{ id: 't1', type: 'todo-item', data: { checked: false }, runs: [{ text: 'Todo' }] },
				{
					id: 'tg1',
					type: 'toggle-heading',
					data: { level: 'h3', open: false },
					runs: [{ text: 'Toggle' }]
				},
				{
					id: 'code1',
					type: 'code',
					data: { language: 'js' },
					children: [
						{ id: 'cl1', type: 'codeLine', runs: [{ text: 'line 1' }] },
						{ id: 'cl2', type: 'codeLine', runs: [{ text: 'line 2' }] }
					]
				},
				{ id: 'eq1', type: 'equation', data: { expression: 'x + 1' } },
				{
					id: 'tbl1',
					type: 'table',
					data: { columns: [{ id: 'c1', width: 200 }, { id: 'c2' }] },
					children: [
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{
									id: 'cell_c2',
									type: 'tableCell',
									data: { column: 'c2' },
									runs: [{ text: 'R1C2' }]
								},
								{
									id: 'cell_c1',
									type: 'tableCell',
									data: { column: 'c1' },
									runs: [{ text: 'R1C1' }]
								}
							]
						},
						{
							id: 'r2',
							type: 'tableRow',
							children: [
								{
									id: 'cell_r2c2',
									type: 'tableCell',
									data: { column: 'c2' },
									runs: [{ text: 'R2C2' }]
								}
							]
						}
					]
				},
				{
					id: 'cols1',
					type: 'columns',
					children: [
						{ id: 'col1', type: 'column', data: { weight: 1 }, children: [] },
						{ id: 'col2', type: 'column', data: { weight: 3 }, children: [] }
					]
				},
				{ id: 'img1', type: 'image', data: { src: 'data:image/svg+xml;base64,PHN2Zy8+' } }
			]
		};

		const backend = createLocalBackend({ initial: legacyV9Shape });
		expect(needsV8BackendMigration(backend)).toBe(true);

		const report = migrateV8Backend(backend);
		expect(report.changed).toBe(true);
		expect(report.blocksConverted).toBe(3);
		expect(report.codeBlocksFlattened).toBe(1);
		expect(report.tablesNormalized).toBe(1);
		expect(report.equationsNormalized).toBe(2);
		expect(report.marksNormalized).toBe(2);
		expect(report.imagesCleared).toBe(1);

		// Default 'v8-migrate' origin does not pollute undo history
		expect(backend.canUndo()).toBe(false);

		expect(backend.block('h1')?.data.level).toBe(2);
		expect(backend.block('b1')?.type).toBe('bullet');
		expect(backend.block('t1')?.type).toBe('todo');
		expect(backend.block('tg1')?.type).toBe('toggle');
		expect(backend.block('tg1')?.data.level).toBeUndefined();
		expect(backend.textOf('code1')).toBe('line 1\nline 2');
		expect(backend.children('code1')).toEqual([]);
		expect(backend.block('eq1')?.data).toEqual({ tex: 'x + 1' });
		expect(backend.block('p1')?.runs).toEqual([
			{ text: 'Red', marks: { textColor: '#ef4444' } },
			{ text: ' ' },
			{ text: 'Docs', marks: { link: 'https://edytor.dev' } },
			{ atom: true, id: 'ie1', type: 'equation', data: { tex: 'a^2+b^2=c^2' } }
		]);

		// Table reordered + sparse row padded while preserving canonical { id, width? } columns
		expect(backend.block('tbl1')?.data.columns).toEqual([{ id: 'c1', width: 200 }, { id: 'c2' }]);
		const r1Kids = backend.children('r1');
		expect(r1Kids.map((id) => backend.textOf(id))).toEqual(['R1C1', 'R1C2']);
		const r2Kids = backend.children('r2');
		expect(r2Kids.map((id) => backend.textOf(id))).toEqual(['', 'R2C2']);
		expect(r1Kids.map((cid) => backend.block(cid)?.data.column)).toEqual(['c1', 'c2']);
		expect(r2Kids.map((cid) => backend.block(cid)?.data.column)).toEqual(['c1', 'c2']);

		// Columns & image
		expect(backend.block('cols1')?.data.count).toBe(2);
		expect(backend.block('col1')?.data).toEqual({ width: 1 });
		expect(backend.block('col2')?.data).toEqual({ width: 3 });
		expect(backend.block('img1')?.data.src).toBeUndefined();

		// Strictly idempotent
		expect(needsV8BackendMigration(backend)).toBe(false);
		const second = migrateV8Backend(backend);
		expect(second.changed).toBe(false);
	});
});

describe('edytor/migrate — real v8 EdytorDocument / YDoc CRDT migration & v9 DOM rendering', () => {
	test('migrateV8Doc migrates a real v8 YDoc in place, syncs to v9 CrdtBackend, and renders cleanly', () => {
		const v8 = createDocument({ value: makeLegacyV8Json() });
		cleanups.push(() => v8.destroy());

		const report = migrateV8Doc(v8.doc);
		expect(report.changed).toBe(true);
		expect(report.blocksConverted).toBe(5);
		expect(report.codeBlocksFlattened).toBe(1);
		expect(report.tablesNormalized).toBe(1);
		expect(report.equationsNormalized).toBe(2);
		expect(report.marksNormalized).toBe(2);
		expect(report.imagesCleared).toBe(1);

		// Second call on the same YDoc is a strict 0-op no-op
		const second = migrateV8Doc(v8.doc);
		expect(second.changed).toBe(false);

		// Sync migrated YDoc bytes into a fresh v9 CrdtBackend (simulating IndexedDB / DO reload)
		const v9Backend = createCrdtBackend();
		v9Backend.applyUpdate(Y.encodeStateAsUpdate(v8.doc), 'remote');
		expect(needsV8BackendMigration(v9Backend)).toBe(false);

		const host = document.createElement('div');
		document.body.appendChild(host);
		const editor = createEditor({
			backend: v9Backend,
			plugins: [
				richTextPlugin(),
				codePlugin(),
				tablePlugin(),
				columnsPlugin(),
				equationPlugin(),
				mediaPlugin()
			]
		});
		const view = createView(editor, host);
		cleanups.push(() => {
			view.destroy();
			editor.destroy();
			v9Backend.destroy();
			host.remove();
		});

		// Verify converted CRDT data
		expect(editor.doc.block('h1')?.data.level).toBe(1);
		expect(editor.doc.block('b1')?.type).toBe('bullet');
		expect(editor.doc.block('o1')?.type).toBe('ordered');
		expect(editor.doc.block('t1')?.type).toBe('todo');
		expect(editor.doc.block('tg1')?.type).toBe('toggle');
		expect(editor.doc.textOf('code1')).toBe('const x = 1;\nexport default x;');
		expect(editor.doc.children('code1')).toEqual([]);
		expect(editor.doc.block('stray_cl')?.type).toBe('paragraph');
		expect(editor.doc.block('eq1')?.data.tex).toBe('\\int_0^1 x^2 dx');
		expect(editor.doc.block('img_svg')?.data.src).toBeUndefined();
		expect(editor.doc.block('img_ok')?.data.src).toBe('https://example.com/photo.png');

		// Verify marks & inline equation on CRDT
		expect(editor.doc.block('p1')?.runs).toEqual([
			{ text: 'Colored ', marks: { textColor: '#e11d48', bold: true } },
			{ text: 'link', marks: { link: 'https://edytor.dev' } },
			{ text: ' and ' },
			{ atom: true, id: 'ieq1', type: 'equation', data: { tex: 'E = mc^2' } }
		]);

		// Verify rectangular table cell order after CRDT sync
		const r1 = editor.doc.children('r1');
		const r2 = editor.doc.children('r2');
		expect(r1.map((id) => editor.doc.textOf(id))).toEqual(['A1', 'B1', '']);
		expect(r2.map((id) => editor.doc.textOf(id))).toEqual(['A2', '', 'C2']);

		// Verify live v9 DOM rendering & editing
		// 1. Todo checkbox renders
		const todoEl = host.querySelector('[data-edytor-block="t1"]');
		expect(todoEl?.querySelector('input[type="checkbox"]')).toBeTruthy();

		// 2. Equations render with data-tex
		expect(
			host.querySelector('[data-edytor-block="eq1"] [data-tex]')?.getAttribute('data-tex')
		).toBe('\\int_0^1 x^2 dx');
		expect(host.querySelector('[data-edytor-atom="ieq1"]')?.getAttribute('data-tex')).toBe(
			'E = mc^2'
		);

		// 3. Unsafe SVG image was cleared (no broken <img> with data:image/svg+xml)
		expect(host.querySelector('[data-edytor-block="img_svg"] img')).toBeNull();
		expect(host.querySelector('[data-edytor-block="img_ok"] img')?.getAttribute('src')).toBe(
			'https://example.com/photo.png'
		);

		// 4. Enter in migrated bullet list creates a sibling bullet (no regression!)
		editor.setSelection(caret('b1', 5));
		splitBlock(editor);
		const afterB1Idx = editor.doc.children(null).indexOf('b1') + 1;
		const nextId = editor.doc.children(null)[afterB1Idx]!;
		expect(editor.doc.block(nextId)?.type).toBe('bullet');
		expect(editor.doc.marksAt(point('p1', 1)).textColor).toBe('#e11d48');
	});

	test('migrateV8Doc migrates a raw detached YDoc directly in place (IndexedDB / Durable Object path)', () => {
		const v8 = createDocument({ value: makeLegacyV8Json() });
		const persistedBytes = v8.encode();
		v8.destroy();

		// Simulate loading stored v8 bytes into a fresh Y.Doc (no v8 EdytorDocument attached)
		const storedDoc = new Y.Doc();
		cleanups.push(() => storedDoc.destroy());
		Y.applyUpdate(storedDoc, persistedBytes);

		const report = migrateV8Doc(storedDoc);
		expect(report.changed).toBe(true);
		expect(report.blocksConverted).toBe(5);
		expect(report.codeBlocksFlattened).toBe(1);
		expect(report.tablesNormalized).toBe(1);
		expect(report.equationsNormalized).toBe(2);
		expect(report.marksNormalized).toBe(2);
		expect(report.imagesCleared).toBe(1);

		// Idempotent 2nd run directly on the migrated YDoc
		expect(migrateV8Doc(storedDoc).changed).toBe(false);

		const backend = createCrdtBackend({ ydoc: storedDoc });
		cleanups.push(() => backend.destroy());
		expect(needsV8BackendMigration(backend)).toBe(false);
		expect(backend.children('r1').map((id) => backend.textOf(id))).toEqual(['A1', 'B1', '']);
		expect(backend.children('r2').map((id) => backend.textOf(id))).toEqual(['A2', '', 'C2']);
		expect(backend.textOf('code1')).toBe('const x = 1;\nexport default x;');
		expect(backend.block('stray_cl')?.type).toBe('paragraph');
	});
});

describe('edytor/migrate — legacy suggestion marks (suggestionInsert / suggestionDelete)', () => {
	const makeSuggestionV8Json = (): JSONDoc => ({
		children: [
			{
				id: 'p1',
				type: 'paragraph',
				content: [
					{ text: 'Hello ', marks: { bold: true } },
					{ text: 'draft ', marks: { suggestionInsert: true, color: '#ef4444' } },
					{ text: 'world', marks: { bold: true, suggestionDelete: { id: 's1', author: 'ada' } } },
					{ text: '!', marks: { bold: true } }
				]
			},
			{
				id: 'p2',
				type: 'paragraph',
				content: [
					{ text: '😀 ' },
					{ text: '🎉ins', marks: { suggestionInsert: 's2' } },
					{
						text: 'mid',
						marks: {
							suggestionDelete: true,
							link: { href: 'https://edytor.dev' } as unknown as string
						}
					},
					{ text: 'both', marks: { suggestionInsert: true, suggestionDelete: true } },
					{ text: ' 🚀' }
				]
			},
			{
				id: 'p3',
				type: 'paragraph',
				content: [
					{ text: 'Keep ' },
					{
						id: 'a1',
						type: 'mention',
						data: { label: 'Ada' },
						marks: { suggestionInsert: true }
					} as never,
					{
						id: 'a2',
						type: 'mention',
						data: { label: 'Grace' },
						marks: { suggestionDelete: true }
					} as never,
					{ text: ' end' }
				]
			},
			{
				id: 'p4',
				type: 'paragraph',
				content: [{ text: 'Only inserted', marks: { suggestionInsert: true } }]
			}
		]
	});

	const makeSuggestionV9Json = (): JsonDoc => ({
		children: [
			{
				id: 'p1',
				type: 'paragraph',
				runs: [
					{ text: 'Hello ', marks: { bold: true } },
					{ text: 'draft ', marks: { suggestionInsert: true, color: '#ef4444' } },
					{ text: 'world', marks: { bold: true, suggestionDelete: true } },
					{ text: '!', marks: { bold: true } }
				]
			},
			{
				id: 'p2',
				type: 'paragraph',
				runs: [
					{ text: '😀 ' },
					{ text: '🎉ins', marks: { suggestionInsert: true } },
					{
						text: 'mid',
						marks: {
							suggestionDelete: true,
							link: { href: 'https://edytor.dev' } as unknown as string
						}
					},
					{ text: 'both', marks: { suggestionInsert: true, suggestionDelete: true } },
					{ text: ' 🚀' }
				]
			},
			{
				id: 'p3',
				type: 'paragraph',
				runs: [{ text: 'Only inserted', marks: { suggestionInsert: true } }]
			}
		]
	});

	test('v8 JSONDoc: default (reject) drops suggestionInsert + both-marked spans, unwraps suggestionDelete, coalesces runs, handles atoms, and is idempotent', () => {
		const raw = makeSuggestionV8Json();
		const snapshot = JSON.stringify(raw);
		expect(needsV8JsonMigration(raw)).toBe(true);

		const { doc, report } = migrateV8Json(raw);
		expect(JSON.stringify(raw)).toBe(snapshot);
		expect(report.changed).toBe(true);
		// p1: draft (drop), world (unwrap); p2: 🎉ins (drop), mid (unwrap), both (drop); p3: a1 (drop), a2 (unwrap); p4: Only inserted (drop)
		expect(report.suggestionsMigrated).toBe(8);
		// Only 'mid' has legacy link normalized; 'draft' (with legacy color) was dropped so NOT counted in marksNormalized
		expect(report.marksNormalized).toBe(1);

		const byId = new Map(doc.children.map((b) => [b.id, b]));
		// Adjacent bold runs ('Hello ', 'world', '!') coalesced into one run
		expect(byId.get('p1')?.runs).toEqual([{ text: 'Hello world!', marks: { bold: true } }]);
		expect(byId.get('p2')?.runs).toEqual([
			{ text: '😀 ' },
			{ text: 'mid', marks: { link: 'https://edytor.dev' } },
			{ text: ' 🚀' }
		]);
		expect(byId.get('p3')?.runs).toEqual([
			{ text: 'Keep ' },
			{ atom: true, id: 'a2', type: 'mention', data: { label: 'Grace' } },
			{ text: ' end' }
		]);
		expect(byId.get('p4')?.runs).toBeUndefined();

		expect(needsV8JsonMigration(doc)).toBe(false);
		const second = migrateV8Json(doc);
		expect(second.report.changed).toBe(false);
		expect(second.report.suggestionsMigrated).toBe(0);
		expect(second.doc).toEqual(doc);
	});

	test('v8 JSONDoc: accept mode drops suggestionDelete + both-marked spans, unwraps suggestionInsert, coalesces runs, handles atoms, and is idempotent', () => {
		const raw = makeSuggestionV8Json();
		expect(needsV8JsonMigration(raw, { suggestions: 'accept' })).toBe(true);

		const { doc, report } = migrateV8Json(raw, { suggestions: 'accept' });
		expect(report.changed).toBe(true);
		expect(report.suggestionsMigrated).toBe(8);
		// 'draft' is kept so its legacy color mark IS normalized; 'mid' is dropped so its legacy link is NOT normalized
		expect(report.marksNormalized).toBe(1);

		const byId = new Map(doc.children.map((b) => [b.id, b]));
		expect(byId.get('p1')?.runs).toEqual([
			{ text: 'Hello ', marks: { bold: true } },
			{ text: 'draft ', marks: { textColor: '#ef4444' } },
			{ text: '!', marks: { bold: true } }
		]);
		// '😀 ', '🎉ins' (unwrapped), ' 🚀' all have no marks -> coalesced into one run
		expect(byId.get('p2')?.runs).toEqual([{ text: '😀 🎉ins 🚀' }]);
		expect(byId.get('p3')?.runs).toEqual([
			{ text: 'Keep ' },
			{ atom: true, id: 'a1', type: 'mention', data: { label: 'Ada' } },
			{ text: ' end' }
		]);
		expect(byId.get('p4')?.runs).toEqual([{ text: 'Only inserted' }]);

		expect(needsV8JsonMigration(doc, { suggestions: 'accept' })).toBe(false);
		const second = migrateV8Json(doc, { suggestions: 'accept' });
		expect(second.report.changed).toBe(false);
		expect(second.report.suggestionsMigrated).toBe(0);
		expect(second.doc).toEqual(doc);
	});

	test('v9 JsonDoc: reject and accept modes both work and are strictly idempotent', () => {
		const raw = makeSuggestionV9Json();
		expect(needsV8JsonMigration(raw)).toBe(true);

		const rej = migrateV8Json(raw);
		expect(rej.report.changed).toBe(true);
		expect(rej.report.suggestionsMigrated).toBe(6);
		expect(rej.report.marksNormalized).toBe(1);
		expect(rej.doc.children[0]?.runs).toEqual([{ text: 'Hello world!', marks: { bold: true } }]);
		expect(rej.doc.children[1]?.runs).toEqual([
			{ text: '😀 ' },
			{ text: 'mid', marks: { link: 'https://edytor.dev' } },
			{ text: ' 🚀' }
		]);
		expect(rej.doc.children[2]?.runs).toBeUndefined();
		expect(needsV8JsonMigration(rej.doc)).toBe(false);
		expect(migrateV8Json(rej.doc).report.suggestionsMigrated).toBe(0);

		const acc = migrateV8Json(raw, { suggestions: 'accept' });
		expect(acc.report.changed).toBe(true);
		expect(acc.report.suggestionsMigrated).toBe(6);
		expect(acc.report.marksNormalized).toBe(1);
		expect(acc.doc.children[0]?.runs).toEqual([
			{ text: 'Hello ', marks: { bold: true } },
			{ text: 'draft ', marks: { textColor: '#ef4444' } },
			{ text: '!', marks: { bold: true } }
		]);
		expect(acc.doc.children[1]?.runs).toEqual([{ text: '😀 🎉ins 🚀' }]);
		expect(acc.doc.children[2]?.runs).toEqual([{ text: 'Only inserted' }]);
		expect(needsV8JsonMigration(acc.doc, { suggestions: 'accept' })).toBe(false);
		expect(migrateV8Json(acc.doc, { suggestions: 'accept' }).report.suggestionsMigrated).toBe(0);
	});

	test.each(['reject', 'accept'] as const)(
		'live LocalBackend, live CrdtBackend, and migrateV8Doc agree with migrateV8Json in %s mode (with emojis & interleaved marks)',
		(mode) => {
			const input = makeSuggestionV9Json();
			const expected = migrateV8Json(input, { suggestions: mode });

			// 1. LocalBackend
			const local = createLocalBackend({ initial: input });
			expect(needsV8BackendMigration(local, { suggestions: mode })).toBe(true);
			const localReport = migrateV8Backend(local, { suggestions: mode });
			expect(localReport).toEqual(expected.report);
			expect(local.toJSON()).toEqual(expected.doc);
			expect(needsV8BackendMigration(local, { suggestions: mode })).toBe(false);
			const localSecond = migrateV8Backend(local, { suggestions: mode });
			expect(localSecond.changed).toBe(false);
			expect(localSecond.suggestionsMigrated).toBe(0);

			// 2. CrdtBackend
			const crdt = createCrdtBackend({ initial: input });
			cleanups.push(() => crdt.destroy());
			expect(needsV8BackendMigration(crdt, { suggestions: mode })).toBe(true);
			const crdtReport = migrateV8Backend(crdt, { suggestions: mode });
			expect(crdtReport).toEqual(expected.report);
			expect(crdt.toJSON()).toEqual(expected.doc);
			expect(needsV8BackendMigration(crdt, { suggestions: mode })).toBe(false);
			const crdtSecond = migrateV8Backend(crdt, { suggestions: mode });
			expect(crdtSecond.changed).toBe(false);
			expect(crdtSecond.suggestionsMigrated).toBe(0);

			// 3. migrateV8Doc on raw YDoc
			const crdtForYdoc = createCrdtBackend({ initial: input });
			const bytes = crdtForYdoc.encodeState();
			crdtForYdoc.destroy();

			const ydoc = new Y.Doc();
			cleanups.push(() => ydoc.destroy());
			Y.applyUpdate(ydoc, bytes);
			const ydocReport = migrateV8Doc(ydoc, { suggestions: mode });
			expect(ydocReport).toEqual(expected.report);

			const verify = createCrdtBackend({ ydoc });
			cleanups.push(() => verify.destroy());
			expect(verify.toJSON()).toEqual(expected.doc);
			expect(needsV8BackendMigration(verify, { suggestions: mode })).toBe(false);
			const ydocSecond = migrateV8Doc(ydoc, { suggestions: mode });
			expect(ydocSecond.changed).toBe(false);
			expect(ydocSecond.suggestionsMigrated).toBe(0);
		}
	);

	test('P1-1: v9 code blocks with suggestionInsert/suggestionDelete migrate across all 4 paths in default (reject) and accept modes', () => {
		const input: JsonDoc = {
			children: [
				{
					id: 'c1',
					type: 'code',
					data: { language: 'ts' },
					runs: [
						{ text: 'const ' },
						{ text: 'newVar', marks: { suggestionInsert: 's1' } },
						{ text: 'oldVar', marks: { suggestionDelete: 's1' } },
						{ text: ' = 1;' }
					]
				}
			]
		};

		for (const useDefault of [true, false] as const) {
			const opts = useDefault ? undefined : ({ suggestions: 'accept' } as const);
			const expectedText = useDefault ? 'const oldVar = 1;' : 'const newVar = 1;';

			// 1. migrateV8Json
			expect(needsV8JsonMigration(input, opts)).toBe(true);
			const jsonRes = opts ? migrateV8Json(input, opts) : migrateV8Json(input);
			expect(jsonRes.report.changed).toBe(true);
			expect(jsonRes.report.suggestionsMigrated).toBe(2);
			expect(jsonRes.doc.children[0]?.runs).toEqual([{ text: expectedText }]);
			expect(needsV8JsonMigration(jsonRes.doc, opts)).toBe(false);
			expect(
				(opts ? migrateV8Json(jsonRes.doc, opts) : migrateV8Json(jsonRes.doc)).report.changed
			).toBe(false);

			// 2. LocalBackend
			const local = createLocalBackend({ initial: input });
			expect(needsV8BackendMigration(local, opts)).toBe(true);
			const localRep = opts ? migrateV8Backend(local, opts) : migrateV8Backend(local);
			expect(localRep.changed).toBe(true);
			expect(localRep.suggestionsMigrated).toBe(2);
			expect(local.textOf('c1')).toBe(expectedText);
			expect(local.block('c1')?.runs).toEqual([{ text: expectedText }]);
			expect(needsV8BackendMigration(local, opts)).toBe(false);
			expect((opts ? migrateV8Backend(local, opts) : migrateV8Backend(local)).changed).toBe(false);

			// 3. CrdtBackend
			const crdt = createCrdtBackend({ initial: input });
			cleanups.push(() => crdt.destroy());
			expect(needsV8BackendMigration(crdt, opts)).toBe(true);
			const crdtRep = opts ? migrateV8Backend(crdt, opts) : migrateV8Backend(crdt);
			expect(crdtRep.changed).toBe(true);
			expect(crdtRep.suggestionsMigrated).toBe(2);
			expect(crdt.textOf('c1')).toBe(expectedText);
			expect(crdt.block('c1')?.runs).toEqual([{ text: expectedText }]);
			expect(needsV8BackendMigration(crdt, opts)).toBe(false);
			expect((opts ? migrateV8Backend(crdt, opts) : migrateV8Backend(crdt)).changed).toBe(false);

			// 4. migrateV8Doc
			const seed = createCrdtBackend({ initial: input });
			const bytes = seed.encodeState();
			seed.destroy();
			const ydoc = new Y.Doc();
			cleanups.push(() => ydoc.destroy());
			Y.applyUpdate(ydoc, bytes);
			const ydocRep = opts ? migrateV8Doc(ydoc, opts) : migrateV8Doc(ydoc);
			expect(ydocRep.changed).toBe(true);
			expect(ydocRep.suggestionsMigrated).toBe(2);
			const verify = createCrdtBackend({ ydoc });
			cleanups.push(() => verify.destroy());
			expect(verify.textOf('c1')).toBe(expectedText);
			expect(verify.block('c1')?.runs).toEqual([{ text: expectedText }]);
			expect(needsV8BackendMigration(verify, opts)).toBe(false);
			expect((opts ? migrateV8Doc(ydoc, opts) : migrateV8Doc(ydoc)).changed).toBe(false);
		}
	});

	test('P1-1: v8 code > codeLine containers with suggestions on BOTH own runs and codeLines migrate identically across all 4 paths', () => {
		const inputV9: JsonDoc = {
			children: [
				{
					id: 'code1',
					type: 'code',
					data: { language: 'ts' },
					runs: [
						{ text: '// ' },
						{ text: 'ownIns', marks: { suggestionInsert: 's1' } },
						{ text: 'ownDel', marks: { suggestionDelete: 's1' } }
					],
					children: [
						{
							id: 'cl1',
							type: 'codeLine',
							runs: [
								{ text: 'const a = ' },
								{ text: '2', marks: { suggestionInsert: 's2' } },
								{ text: '1', marks: { suggestionDelete: 's2' } },
								{ text: ';' }
							]
						},
						{
							id: 'cl2',
							type: 'codeLine',
							runs: [{ text: 'return a;' }]
						}
					]
				}
			]
		};

		for (const mode of ['reject', 'accept'] as const) {
			const expectedText =
				mode === 'reject'
					? '// ownDel\nconst a = 1;\nreturn a;'
					: '// ownIns\nconst a = 2;\nreturn a;';

			// 1. migrateV8Json
			const jsonRes = migrateV8Json(inputV9, { suggestions: mode });
			expect(jsonRes.report.changed).toBe(true);
			expect(jsonRes.report.codeBlocksFlattened).toBe(1);
			expect(jsonRes.report.suggestionsMigrated).toBe(4);
			expect(jsonRes.doc.children[0]).toEqual({
				id: 'code1',
				type: 'code',
				data: { language: 'ts' },
				runs: [{ text: expectedText }]
			});
			expect(needsV8JsonMigration(jsonRes.doc, { suggestions: mode })).toBe(false);

			// 2. LocalBackend
			const local = createLocalBackend({ initial: inputV9 });
			expect(needsV8BackendMigration(local, { suggestions: mode })).toBe(true);
			const localRep = migrateV8Backend(local, { suggestions: mode });
			expect(localRep).toEqual(jsonRes.report);
			expect(local.toJSON()).toEqual(jsonRes.doc);
			expect(needsV8BackendMigration(local, { suggestions: mode })).toBe(false);

			// 3. CrdtBackend
			const crdt = createCrdtBackend({ initial: inputV9 });
			cleanups.push(() => crdt.destroy());
			expect(needsV8BackendMigration(crdt, { suggestions: mode })).toBe(true);
			const crdtRep = migrateV8Backend(crdt, { suggestions: mode });
			expect(crdtRep).toEqual(jsonRes.report);
			expect(crdt.toJSON()).toEqual(jsonRes.doc);
			expect(needsV8BackendMigration(crdt, { suggestions: mode })).toBe(false);

			// 4. migrateV8Doc
			const seed = createCrdtBackend({ initial: inputV9 });
			const bytes = seed.encodeState();
			seed.destroy();
			const ydoc = new Y.Doc();
			cleanups.push(() => ydoc.destroy());
			Y.applyUpdate(ydoc, bytes);
			const ydocRep = migrateV8Doc(ydoc, { suggestions: mode });
			expect(ydocRep).toEqual(jsonRes.report);
			const verify = createCrdtBackend({ ydoc });
			cleanups.push(() => verify.destroy());
			expect(verify.toJSON()).toEqual(jsonRes.doc);
			expect(needsV8BackendMigration(verify, { suggestions: mode })).toBe(false);
		}
	});

	test('live migrateV8Backend default (omitted options) rejects suggestionInsert and keeps suggestionDelete', () => {
		const input: JsonDoc = {
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ text: 'A ' },
						{ text: 'inserted ', marks: { suggestionInsert: true } },
						{ text: 'deleted', marks: { suggestionDelete: true } },
						{ text: ' B' }
					]
				}
			]
		};

		const local = createLocalBackend({ initial: input });
		const localRep = migrateV8Backend(local);
		expect(localRep.changed).toBe(true);
		expect(localRep.suggestionsMigrated).toBe(2);
		expect(local.textOf('p1')).toBe('A deleted B');
		expect(local.block('p1')?.runs).toEqual([{ text: 'A deleted B' }]);
		expect(needsV8BackendMigration(local)).toBe(false);

		const crdt = createCrdtBackend({ initial: input });
		cleanups.push(() => crdt.destroy());
		const crdtRep = migrateV8Backend(crdt);
		expect(crdtRep.changed).toBe(true);
		expect(crdtRep.suggestionsMigrated).toBe(2);
		expect(crdt.textOf('p1')).toBe('A deleted B');
		expect(crdt.block('p1')?.runs).toEqual([{ text: 'A deleted B' }]);
		expect(needsV8BackendMigration(crdt)).toBe(false);
	});

	test('P3: live LocalBackend marked atoms drop/unwrap cleanly and are strictly idempotent (no stuck marks)', () => {
		const makeMarkedAtomDoc = (): JsonDoc => ({
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ text: 'Keep ' },
						{
							atom: true,
							id: 'a1',
							type: 'mention',
							data: { label: 'Ada' },
							marks: { suggestionInsert: true }
						} as never,
						{
							atom: true,
							id: 'a2',
							type: 'mention',
							data: { label: 'Grace' },
							marks: { suggestionDelete: true }
						} as never,
						{
							atom: true,
							id: 'ie1',
							type: 'inlineEquation',
							data: { expression: 'x^2' },
							marks: { suggestionDelete: true }
						} as never,
						{ text: ' end' }
					]
				}
			]
		});

		// Default (reject): drops a1 (suggestionInsert), unwraps a2 & ie1 (and normalizes ie1 -> equation/tex)
		const localRej = createLocalBackend({ initial: makeMarkedAtomDoc() });
		expect(needsV8BackendMigration(localRej)).toBe(true);
		const rejRep = migrateV8Backend(localRej);
		expect(rejRep.changed).toBe(true);
		expect(rejRep.suggestionsMigrated).toBe(3);
		expect(rejRep.equationsNormalized).toBe(1);
		expect(localRej.block('p1')?.runs).toEqual([
			{ text: 'Keep ' },
			{ atom: true, id: 'a2', type: 'mention', data: { label: 'Grace' } },
			{ atom: true, id: 'ie1', type: 'equation', data: { tex: 'x^2' } },
			{ text: ' end' }
		]);
		// Strictly idempotent — marks were actually stripped from unwrapped atoms!
		expect(needsV8BackendMigration(localRej)).toBe(false);
		expect(migrateV8Backend(localRej).changed).toBe(false);

		// Accept mode: unwraps a1, drops a2 & ie1
		const localAcc = createLocalBackend({ initial: makeMarkedAtomDoc() });
		expect(needsV8BackendMigration(localAcc, { suggestions: 'accept' })).toBe(true);
		const accRep = migrateV8Backend(localAcc, { suggestions: 'accept' });
		expect(accRep.changed).toBe(true);
		expect(accRep.suggestionsMigrated).toBe(3);
		expect(accRep.equationsNormalized).toBe(0);
		expect(localAcc.block('p1')?.runs).toEqual([
			{ text: 'Keep ' },
			{ atom: true, id: 'a1', type: 'mention', data: { label: 'Ada' } },
			{ text: ' end' }
		]);
		expect(needsV8BackendMigration(localAcc, { suggestions: 'accept' })).toBe(false);
		expect(migrateV8Backend(localAcc, { suggestions: 'accept' }).changed).toBe(false);
	});
});
