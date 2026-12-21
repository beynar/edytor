import { describe, expect, test, vi } from 'vitest';
import {
	caret,
	createEditor,
	createMediaResolver,
	createLocalBackend,
	createView,
	insertText,
	rangeSelection,
	setMark
} from '../../lib/core-entry.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	BLOCK_COLORS,
	CALLOUT_ICONS,
	richTextPlugin,
	safeCssColor,
	safeLinkHref,
	setBlockColor,
	setHeadingLevel,
	toggleOpen,
	toggleTodo
} from '../../lib/plugins/richText.js';
import {
	EMBED_ALLOW,
	EMBED_SANDBOX,
	audioPlugin,
	bookmarkPlugin,
	embedPlugin,
	embedSourceOf,
	filePlugin,
	imagePlugin,
	insertAudio,
	insertBookmark,
	insertEmbed,
	insertFile,
	insertImage,
	insertPage,
	insertVideo,
	mediaPlugin,
	pagePlugin,
	safeImageSrc,
	safeMediaSrc,
	safeWebUrl,
	setImageWidth,
	videoPlugin
} from '../../lib/plugins/media.js';
import {
	KATEX_CDN,
	KATEX_VERSION,
	equationPlugin,
	insertEquation,
	insertInlineEquation,
	setEquationTex,
	type KatexRenderOptions
} from '../../lib/plugins/equation.js';
import {
	createTriggerController,
	getTriggerController,
	mentionPlugin,
	pageLinkPlugin,
	type MentionItem,
	type PageLinkItem
} from '../../lib/plugins/triggers.js';

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');
const modFlag = () => (isMac ? { metaKey: true } : { ctrlKey: true });

const dispatchKey = (
	host: HTMLElement,
	key: string,
	mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {}
) => {
	const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
	host.dispatchEvent(ev);
	return ev;
};

describe('pure URL, color, and embed resolvers', () => {
	test.each(backends)('%s keeps protected paths canonical only with a resolver', (_, make) => {
		const backend = make();
		const editor = createEditor({
			backend,
			plugins: [mediaPlugin({ mediaResolver: createMediaResolver({ resolve: () => '' }) })]
		});
		const bare = createEditor({ plugins: [mediaPlugin()] });
		for (const src of ['/files/documents/a/résumé.pdf', 'files/x', './media/sound']) {
			for (const insert of [insertAudio, insertVideo, insertFile]) {
				expect(insert(bare, { src })).toBeUndefined();
				const id = insert(editor, { src })!;
				expect(editor.doc.block(id)?.data.src).toBe(src);
			}
			expect(editor.doc.block(insertImage(editor, src)!)?.data.src).toBe(src);
			expect(editor.doc.block(insertBookmark(editor, { url: src })!)?.data.url).toBe(src);
			expect(insertBookmark(bare, { url: src })).toBeUndefined();
		}
		for (const src of [
			'//example.org/file',
			'mailto:hello',
			'\\\\host/file',
			'data:text/plain,x'
		]) {
			expect(insertVideo(editor, { src })).toBeUndefined();
			expect(insertBookmark(editor, { url: src })).toBeUndefined();
		}
		bare.destroy();
		editor.destroy();
		backend.destroy();
	});
	test('safeLinkHref and safeCssColor sanitize untrusted values', () => {
		expect(safeLinkHref('https://edytor.dev/docs')).toBe('https://edytor.dev/docs');
		expect(safeLinkHref('http://example.com')).toBe('http://example.com');
		expect(safeLinkHref('mailto:hi@edytor.dev')).toBe('mailto:hi@edytor.dev');
		expect(safeLinkHref('/relative/path')).toBe('/relative/path');
		expect(safeLinkHref('#heading')).toBe('#heading');
		expect(safeLinkHref('javascript:alert(1)')).toBeNull();
		expect(safeLinkHref('\u0001java\tscript:alert(1)')).toBeNull();
		expect(safeLinkHref('data:text/html,<script>alert(1)</script>')).toBeNull();
		expect(safeLinkHref('vbscript:msgbox(1)')).toBeNull();
		expect(safeLinkHref('')).toBeNull();
		expect(safeLinkHref(null)).toBeNull();

		expect(safeCssColor('red')).toBe('red');
		expect(safeCssColor('#ff00aa')).toBe('#ff00aa');
		expect(safeCssColor('rgb(10, 20, 30)')).toBe('rgb(10, 20, 30)');
		expect(safeCssColor('red; background: url(https://evil.test)')).toBeNull();
		expect(safeCssColor('expression(alert(1))')).toBeNull();
		expect(safeCssColor('')).toBeNull();
	});

	test('safeWebUrl, safeMediaSrc, and safeImageSrc enforce strict protocol rules', () => {
		expect(safeWebUrl('https://example.com/a')).toBe('https://example.com/a');
		expect(safeWebUrl('http://example.com')).toBe('http://example.com');
		expect(safeWebUrl('mailto:a@b.com')).toBeNull();
		expect(safeWebUrl('/relative')).toBeNull();
		expect(safeWebUrl('javascript:alert(1)')).toBeNull();
		expect(safeWebUrl('data:text/plain,hi')).toBeNull();

		expect(safeMediaSrc('https://cdn.example.com/v.mp4')).toBe('https://cdn.example.com/v.mp4');
		expect(safeMediaSrc('blob:https://app.example.com/1234')).toBe(
			'blob:https://app.example.com/1234'
		);
		expect(safeMediaSrc('blob:javascript:alert(1)')).toBeNull();
		expect(safeMediaSrc('data:video/mp4;base64,AAAA')).toBeNull();

		expect(safeImageSrc('https://cdn.example.com/pic.png')).toBe('https://cdn.example.com/pic.png');
		expect(safeImageSrc('blob:https://app.example.com/img-1')).toBe(
			'blob:https://app.example.com/img-1'
		);
		expect(safeImageSrc('data:image/png;base64,iVBORw0KGgo=')).toBe(
			'data:image/png;base64,iVBORw0KGgo='
		);
		expect(safeImageSrc('data:image/svg+xml,<svg onload=alert(1)>')).toBeNull();
		expect(safeImageSrc('data:text/html,<script>1</script>')).toBeNull();
		expect(safeImageSrc('javascript:alert(1)')).toBeNull();
	});

	test('embedSourceOf resolves YouTube, Vimeo, Figma, Loom, CodePen, and Spotify safely', () => {
		expect(embedSourceOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s')).toMatchObject({
			src: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=42',
			provider: { name: 'YouTube' }
		});
		expect(embedSourceOf('https://youtu.be/dQw4w9WgXcQ')).toMatchObject({
			src: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
			provider: { name: 'YouTube' }
		});
		expect(embedSourceOf('https://vimeo.com/123456789/abcdef1234')).toMatchObject({
			src: 'https://player.vimeo.com/video/123456789?h=abcdef1234',
			provider: { name: 'Vimeo' }
		});
		expect(embedSourceOf('https://www.figma.com/design/abc123XYZ/System-UI')).toMatchObject({
			src: 'https://www.figma.com/embed?embed_host=edytor&url=https%3A%2F%2Fwww.figma.com%2Fdesign%2Fabc123XYZ%2FSystem-UI',
			provider: { name: 'Figma' }
		});
		expect(
			embedSourceOf('https://www.loom.com/share/0123456789abcdef0123456789abcdef')
		).toMatchObject({
			src: 'https://www.loom.com/embed/0123456789abcdef0123456789abcdef',
			provider: { name: 'Loom' }
		});
		expect(embedSourceOf('https://codepen.io/alice/pen/AbCdEf')).toMatchObject({
			src: 'https://codepen.io/alice/embed/AbCdEf?default-tab=result',
			provider: { name: 'CodePen', height: 400 }
		});
		expect(embedSourceOf('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).toMatchObject({
			src: 'https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT',
			provider: { name: 'Spotify', height: 352 }
		});

		// Reject untrusted / spoofed / non-embeddable hosts
		expect(embedSourceOf('https://evil-youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
		expect(embedSourceOf('https://example.com/page')).toBeNull();
		expect(embedSourceOf('javascript:alert(1)')).toBeNull();
	});
});

describe.each(backends)(
	'v9 richText, media, equation & triggers (%s backend)',
	(_name, makeBackend) => {
		describe('richTextPlugin', () => {
			test('supports todo, toggle, callout, colors, marks, URL sanitization, and keymap', () => {
				expect(BLOCK_COLORS).toContain('blue');
				expect(CALLOUT_ICONS.length).toBeGreaterThan(10);

				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin()],
					initial: {
						children: [
							{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] },
							{ id: 'td1', type: 'todo', data: { checked: false }, runs: [{ text: 'Ship v9' }] },
							{
								id: 'tg1',
								type: 'toggle',
								data: { open: false },
								runs: [{ text: 'Details' }],
								children: [{ id: 'tg-child', type: 'paragraph', runs: [{ text: 'Hidden body' }] }]
							},
							{
								id: 'co1',
								type: 'callout',
								data: { icon: '🚀', tone: 'info' },
								runs: [{ text: 'Launch' }]
							},
							{ id: 'dv1', type: 'divider' }
						]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);

				// Todo checkbox rendering + toggleTodo + DOM click
				const checkbox = host.querySelector<HTMLInputElement>(
					'[data-edytor-block="td1"] input.v9-todo-checkbox'
				)!;
				expect(checkbox).toBeTruthy();
				expect(checkbox.checked).toBe(false);
				expect(toggleTodo(editor, 'td1')).toBe(true);
				expect(editor.doc.block('td1')?.data.checked).toBe(true);
				expect(checkbox.checked).toBe(true);
				checkbox.click();
				expect(editor.doc.block('td1')?.data.checked).toBe(false);
				expect(toggleTodo(editor, 'p1')).toBe(false);

				// Toggle open/close + childrenSlot visibility
				const toggleEl = host.querySelector<HTMLElement>('[data-edytor-block="tg1"]')!;
				const toggleBtn = toggleEl.querySelector<HTMLButtonElement>('button.v9-toggle-btn')!;
				const toggleChildren = toggleEl.querySelector<HTMLElement>('[data-edytor-children]')!;
				expect(toggleChildren.hidden).toBe(true);
				expect(toggleOpen(editor, 'tg1')).toBe(true);
				expect(editor.doc.block('tg1')?.data.open).toBe(true);
				expect(toggleChildren.hidden).toBe(false);
				toggleBtn.click();
				expect(editor.doc.block('tg1')?.data.open).toBe(false);
				expect(toggleChildren.hidden).toBe(true);

				// Callout icon and tone
				const calloutEl = host.querySelector<HTMLElement>('[data-edytor-block="co1"]')!;
				expect(calloutEl.getAttribute('data-tone')).toBe('info');
				expect(calloutEl.querySelector('.v9-callout-icon')?.textContent).toBe('🚀');

				// Block colors: set, clear, sanitize, reject void
				expect(setBlockColor(editor, 'p1', 'color', 'blue')).toBe(true);
				expect(setBlockColor(editor, 'p1', 'background', 'yellow')).toBe(true);
				expect(editor.doc.block('p1')?.data).toMatchObject({ color: 'blue', background: 'yellow' });
				const p1Content = host.querySelector('[data-edytor-block="p1"] [data-edytor-content]')!;
				expect(p1Content.getAttribute('data-edytor-color')).toBe('blue');
				expect(p1Content.getAttribute('data-edytor-background')).toBe('yellow');

				expect(setBlockColor(editor, 'p1', 'color', 'red; background:url(x)')).toBe(false);
				expect(setBlockColor(editor, 'dv1', 'color', 'red')).toBe(false);
				expect(setBlockColor(editor, 'p1', 'color', null)).toBe(true);
				expect(editor.doc.block('p1')?.data.color).toBeUndefined();
				expect(p1Content.getAttribute('data-edytor-color')).toBeNull();

				// Marks: safe link vs unsafe link + textColor / backgroundColor / highlight
				editor.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 5 }));
				setMark(editor, 'link', 'https://edytor.dev');
				setMark(editor, 'textColor', '#112233');
				setMark(editor, 'backgroundColor', 'yellow');
				setMark(editor, 'highlight', '#ffe066');
				const safeAnchor = host.querySelector<HTMLAnchorElement>('[data-edytor-block="p1"] a')!;
				expect(safeAnchor.getAttribute('href')).toBe('https://edytor.dev');
				expect(host.querySelector('[data-edytor-mark="textColor"]')?.getAttribute('style')).toBe(
					'color:#112233'
				);
				expect(
					host.querySelector('[data-edytor-mark="backgroundColor"]')?.getAttribute('style')
				).toBe('background-color:yellow');
				expect(host.querySelector('[data-edytor-mark="highlight"]')?.getAttribute('style')).toBe(
					'background:#ffe066'
				);

				// Malicious link is stripped on render
				setMark(editor, 'link', 'javascript:alert(1)');
				const strippedAnchor = host.querySelector<HTMLAnchorElement>('[data-edytor-block="p1"] a')!;
				expect(strippedAnchor.getAttribute('href')).toBeNull();

				// Keymap: mod+b, mod+i, mod+u, mod+e, mod+shift+s, mod+alt+1/2/3/0
				editor.setSelection(
					rangeSelection({ block: 'p1', offset: 6 }, { block: 'p1', offset: 11 })
				);
				dispatchKey(host, 'b', modFlag());
				dispatchKey(host, 'i', modFlag());
				dispatchKey(host, 'u', modFlag());
				dispatchKey(host, 'e', modFlag());
				dispatchKey(host, 's', { ...modFlag(), shiftKey: true });
				const worldMarks = editor.doc.marksAt({ block: 'p1', offset: 7 });
				expect(worldMarks).toMatchObject({
					bold: true,
					italic: true,
					underline: true,
					code: true,
					strike: true
				});

				dispatchKey(host, '2', { ...modFlag(), altKey: true });
				expect(editor.doc.block('p1')?.type).toBe('heading');
				expect(editor.doc.block('p1')?.data.level).toBe(2);

				expect(setHeadingLevel(editor, 'p1', 3)).toBe(true);
				expect(editor.doc.block('p1')?.data.level).toBe(3);

				dispatchKey(host, '0', { ...modFlag(), altKey: true });
				expect(editor.doc.block('p1')?.type).toBe('paragraph');

				view.destroy();
				host.remove();
				editor.destroy();
			});
		});

		describe('media plugins', () => {
			test('mediaPlugin renders all 7 void media blocks, enforces URL safety, and supports image width & upload', async () => {
				const openedPages: string[] = [];
				const upload = vi.fn(async (file: File) => `https://cdn.example.com/uploads/${file.name}`);

				const editor = createEditor({
					backend: makeBackend(),
					plugins: [
						richTextPlugin(),
						mediaPlugin({
							upload,
							onOpen: (id, data) => openedPages.push(`${id}:${data.title}`)
						})
					],
					initial: {
						children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'Start' }] }]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);

				editor.setSelection(caret('p0', 5));

				// Image: rejects unsafe src, inserts valid image, updates width
				expect(insertImage(editor, 'javascript:alert(1)')).toBeUndefined();
				const imgId = insertImage(editor, {
					src: 'https://cdn.example.com/hero.png',
					alt: 'Hero',
					caption: 'Cover',
					width: 320
				})!;
				expect(imgId).toBeTruthy();
				expect(editor.roleOf('image')).toEqual({ void: true });

				const imgEl = host.querySelector<HTMLImageElement>(`[data-edytor-block="${imgId}"] img`)!;
				expect(imgEl.src).toBe('https://cdn.example.com/hero.png');
				expect(imgEl.alt).toBe('Hero');
				expect(imgEl.style.width).toBe('320px');
				expect(host.querySelector(`[data-edytor-block="${imgId}"] figcaption`)?.textContent).toBe(
					'Cover'
				);

				expect(setImageWidth(editor, imgId, 480)).toBe(true);
				expect(editor.doc.block(imgId)?.data.width).toBe(480);
				expect(
					host.querySelector<HTMLImageElement>(`[data-edytor-block="${imgId}"] img`)?.style.width
				).toBe('480px');
				expect(setImageWidth(editor, imgId, null)).toBe(true);
				expect(editor.doc.block(imgId)?.data.width).toBeUndefined();

				// Empty image block with upload option invokes upload(file) and patches src
				const emptyImgId = editor.transact((tx) => {
					const [id] = tx.insert(null, tx.doc.children(null).length, [{ type: 'image' }]);
					return id!;
				})!;
				const fileInput = host.querySelector<HTMLInputElement>(
					`[data-edytor-block="${emptyImgId}"] input.v9-upload-input`
				)!;
				expect(fileInput).toBeTruthy();
				const fakeFile = new File(['png'], 'diagram.png', { type: 'image/png' });
				Object.defineProperty(fileInput, 'files', { value: [fakeFile] });
				fileInput.dispatchEvent(new Event('change'));
				await vi.waitFor(() => {
					expect(editor.doc.block(emptyImgId)?.data.src).toBe(
						'https://cdn.example.com/uploads/diagram.png'
					);
				});
				expect(upload).toHaveBeenCalledTimes(1);

				// Video, audio, file, embed, bookmark, page
				const vidId = insertVideo(editor, { src: 'https://cdn.example.com/demo.mp4' })!;
				expect(
					host.querySelector(`[data-edytor-block="${vidId}"] video`)?.getAttribute('src')
				).toBe('https://cdn.example.com/demo.mp4');
				expect(insertVideo(editor, { src: 'data:video/mp4;base64,AA' })).toBeUndefined();

				const audId = insertAudio(editor, { src: 'https://cdn.example.com/pod.mp3' })!;
				expect(
					host.querySelector(`[data-edytor-block="${audId}"] audio`)?.getAttribute('src')
				).toBe('https://cdn.example.com/pod.mp3');

				const fileId = insertFile(editor, {
					src: 'https://cdn.example.com/spec.pdf',
					name: 'Spec PDF'
				})!;
				const fileLink = host.querySelector<HTMLAnchorElement>(
					`[data-edytor-block="${fileId}"] a`
				)!;
				expect(fileLink.textContent).toBe('Spec PDF');
				expect(fileLink.getAttribute('href')).toBe('https://cdn.example.com/spec.pdf');

				const embedId = insertEmbed(editor, 'https://youtu.be/dQw4w9WgXcQ')!;
				const iframe = host.querySelector<HTMLIFrameElement>(
					`[data-edytor-block="${embedId}"] iframe`
				)!;
				expect(iframe.src).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
				expect(iframe.getAttribute('sandbox')).toBe(EMBED_SANDBOX);
				expect(iframe.getAttribute('allow')).toBe(EMBED_ALLOW);
				expect(insertEmbed(editor, 'https://evil.example.com/xss')).toBeUndefined();

				const bmId = insertBookmark(editor, {
					url: 'https://edytor.dev',
					title: 'Edytor',
					description: 'Editor engine'
				})!;
				expect(host.querySelector(`[data-edytor-block="${bmId}"] a`)?.getAttribute('href')).toBe(
					'https://edytor.dev'
				);
				expect(insertBookmark(editor, { url: 'javascript:alert(1)' })).toBeUndefined();

				const pageId = insertPage(editor, { title: 'Roadmap', icon: '🗺️' })!;
				const pageBtn = host.querySelector<HTMLButtonElement>(
					`[data-edytor-block="${pageId}"] button`
				)!;
				expect(pageBtn.textContent).toBe('🗺️ Roadmap');
				pageBtn.click();
				expect(openedPages).toEqual([`${pageId}:Roadmap`]);

				// Individual plugins are also tree-shakable standalone
				const standalone = createEditor({
					backend: makeBackend(),
					plugins: [
						imagePlugin(),
						videoPlugin(),
						audioPlugin(),
						filePlugin(),
						embedPlugin(),
						bookmarkPlugin(),
						pagePlugin()
					]
				});
				expect(standalone.blocks.has('image')).toBe(true);
				expect(standalone.blocks.has('video')).toBe(true);
				expect(standalone.blocks.has('audio')).toBe(true);
				expect(standalone.blocks.has('file')).toBe(true);
				expect(standalone.blocks.has('embed')).toBe(true);
				expect(standalone.blocks.has('bookmark')).toBe(true);
				expect(standalone.blocks.has('page')).toBe(true);
				standalone.destroy();

				view.destroy();
				host.remove();
				editor.destroy();
			});
		});

		describe('equationPlugin', () => {
			test('renders equation void block and inline atom with fallback and optional KaTeX', () => {
				// Fallback mode (no KaTeX)
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin(), equationPlugin()],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Energy ' }] }]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);

				editor.setSelection(caret('p1', 7));
				expect(insertInlineEquation(editor, 'E = mc^2')).toBe(true);
				expect(editor.doc.textOf('p1')).toBe('Energy \uFFFC');
				const inlineCode = host.querySelector('[data-edytor-atom-type="equation"] code.v9-tex')!;
				expect(inlineCode.textContent).toBe('E = mc^2');

				const eqId = insertEquation(editor, '\\int_0^1 x^2 dx')!;
				expect(editor.roleOf('equation')).toEqual({ void: true });
				const blockCode = host.querySelector(`[data-edytor-block="${eqId}"] code.v9-tex`)!;
				expect(blockCode.textContent).toBe('\\int_0^1 x^2 dx');

				expect(setEquationTex(editor, eqId, 'a^2 + b^2 = c^2')).toBe(true);
				expect(host.querySelector(`[data-edytor-block="${eqId}"] code.v9-tex`)?.textContent).toBe(
					'a^2 + b^2 = c^2'
				);
				expect(setEquationTex(editor, 'p1', 'x')).toBe(false);

				view.destroy();
				host.remove();
				editor.destroy();

				// KaTeX renderer mode
				const renderToString = vi.fn(
					(tex: string, o?: { displayMode?: boolean }) =>
						`<span class="katex" data-display="${Boolean(o?.displayMode)}">${tex}</span>`
				);
				const katexEd = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin(), equationPlugin({ katex: { renderToString } })],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [] }]
					}
				});
				const kHost = document.createElement('div');
				document.body.appendChild(kHost);
				const kView = createView(katexEd, kHost);

				katexEd.setSelection(caret('p1', 0));
				insertInlineEquation(katexEd, '\\pi');
				const kEqId = insertEquation(katexEd, '\\sum_{i=1}^n i')!;

				const inlineKatex = kHost.querySelector('[data-edytor-atom-type="equation"] .katex')!;
				expect(inlineKatex.getAttribute('data-display')).toBe('false');
				expect(inlineKatex.textContent).toBe('\\pi');

				const blockKatex = kHost.querySelector(`[data-edytor-block="${kEqId}"] .katex`)!;
				expect(blockKatex.getAttribute('data-display')).toBe('true');
				expect(blockKatex.textContent).toBe('\\sum_{i=1}^n i');

				kView.destroy();
				kHost.remove();
				katexEd.destroy();
			});

			test('supports async katex loader, macros, trust:false, stale-edit guard, katex:false, and rejects unsafe URLs', async () => {
				expect(KATEX_VERSION).toBe('0.18.7');
				expect(KATEX_CDN).toBe(`https://cdn.jsdelivr.net/npm/katex@${KATEX_VERSION}/dist/`);

				let resolveLoader!: (mod: {
					default: {
						renderToString: (tex: string, o?: KatexRenderOptions) => string;
					};
				}) => void;
				const loader = vi.fn(
					() =>
						new Promise<{
							default: { renderToString: (tex: string, o?: KatexRenderOptions) => string };
						}>((resolve) => {
							resolveLoader = resolve;
						})
				);
				const renderToString = vi.fn(
					(tex: string, o?: KatexRenderOptions) =>
						`<span class="katex" data-display="${Boolean(o?.displayMode)}" data-trust="${String(o?.trust)}" data-strict="${String(o?.strict)}" data-rr="${o?.macros?.['\\RR'] ?? ''}">${tex}</span>`
				);

				const editor = createEditor({
					backend: makeBackend(),
					plugins: [
						richTextPlugin(),
						equationPlugin({ katex: loader, macros: { '\\RR': '\\mathbb{R}' } })
					],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [] }]
					}
				});
				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);

				editor.setSelection(caret('p1', 0));
				insertInlineEquation(editor, 'x \\in \\RR');
				const eqId = insertEquation(editor, 'a + b')!;

				// Before loader resolves: clean TeX fallback shown and loader called only once (deduped)
				expect(loader).toHaveBeenCalledTimes(1);
				expect(host.querySelector(`[data-edytor-block="${eqId}"] code.v9-tex`)?.textContent).toBe(
					'a + b'
				);

				// Update equation while loader is still pending -> stale render must not clobber new tex
				setEquationTex(editor, eqId, 'c + d');
				expect(host.querySelector(`[data-edytor-block="${eqId}"] code.v9-tex`)?.textContent).toBe(
					'c + d'
				);

				resolveLoader({ default: { renderToString } });
				await vi.waitFor(() => {
					expect(host.querySelector(`[data-edytor-block="${eqId}"] .katex`)?.textContent).toBe(
						'c + d'
					);
				});

				const blockKatex = host.querySelector(`[data-edytor-block="${eqId}"] .katex`)!;
				expect(blockKatex.getAttribute('data-display')).toBe('true');
				expect(blockKatex.getAttribute('data-trust')).toBe('false');
				expect(blockKatex.getAttribute('data-strict')).toBe('false');
				expect(blockKatex.getAttribute('data-rr')).toBe('\\mathbb{R}');

				const inlineKatex = host.querySelector('[data-edytor-atom-type="equation"] .katex')!;
				expect(inlineKatex.getAttribute('data-display')).toBe('false');
				expect(inlineKatex.textContent).toBe('x \\in \\RR');

				// Subsequent equations render synchronously with cached KaTeX
				const eq2 = insertEquation(editor, 'y = 2x')!;
				expect(host.querySelector(`[data-edytor-block="${eq2}"] .katex`)?.textContent).toBe(
					'y = 2x'
				);
				expect(loader).toHaveBeenCalledTimes(1);

				view.destroy();
				host.remove();
				editor.destroy();

				// Source-only (`katex: false`) and unsafe URL strings fall back cleanly without throwing
				for (const opt of [false, 'javascript:alert(1)', 'http://insecure.example/'] as const) {
					const safeEd = createEditor({
						backend: makeBackend(),
						plugins: [richTextPlugin(), equationPlugin({ katex: opt })],
						initial: { children: [{ id: 'eq1', type: 'equation', data: { tex: '1+1' } }] }
					});
					const safeHost = document.createElement('div');
					document.body.appendChild(safeHost);
					const safeView = createView(safeEd, safeHost);
					expect(safeHost.querySelector('[data-edytor-block="eq1"] code.v9-tex')?.textContent).toBe(
						'1+1'
					);
					safeView.destroy();
					safeHost.remove();
					safeEd.destroy();
				}
			});
		});

		describe('triggers (createTriggerController, mentionPlugin, pageLinkPlugin)', () => {
			test('mentionPlugin filters on @, handles Arrow/Enter/Escape, and inserts mention inline atom', () => {
				const people: MentionItem[] = [
					{ id: 'u1', label: 'Alice' },
					{ id: 'u2', label: 'Alex' },
					{ id: 'u3', label: 'Bob' }
				];

				const editor = createEditor({
					backend: makeBackend(),
					plugins: [
						richTextPlugin(),
						mentionPlugin({
							search: (q) => people.filter((p) => p.label.toLowerCase().includes(q.toLowerCase()))
						})
					],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [] }]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);
				const ctrl = getTriggerController<MentionItem>(editor, '@')!;
				expect(ctrl).toBeTruthy();

				// Mid-word `@` does not open
				editor.setSelection(caret('p1', 0));
				insertText(editor, 'email@');
				expect(ctrl.open).toBe(false);

				// `@` after whitespace opens and filters
				insertText(editor, ' @al');
				expect(ctrl.open).toBe(true);
				expect(ctrl.query).toBe('al');
				expect(ctrl.items.map((p) => p.id)).toEqual(['u1', 'u2']);
				expect(ctrl.selectedIndex).toBe(0);

				// ArrowDown moves to Alex, Enter inserts mention atom replacing `@al`
				dispatchKey(host, 'ArrowDown');
				expect(ctrl.selectedIndex).toBe(1);
				dispatchKey(host, 'Enter');

				expect(ctrl.open).toBe(false);
				expect(editor.doc.textOf('p1')).toBe('email@ \uFFFC');
				const atomEl = host.querySelector('[data-edytor-atom-type="mention"]')!;
				expect(atomEl.getAttribute('data-mention-id')).toBe('u2');
				expect(atomEl.textContent).toBe('@Alex');

				// Escape closes trigger without deleting text
				insertText(editor, ' @bo');
				expect(ctrl.open).toBe(true);
				dispatchKey(host, 'Escape');
				expect(ctrl.open).toBe(false);
				expect(editor.doc.textOf('p1')).toBe('email@ \uFFFC @bo');

				view.destroy();
				host.remove();
				editor.destroy();
			});

			test('pageLinkPlugin filters on [[ and inserts pageLink inline atom with onOpen', () => {
				const pages: PageLinkItem[] = [
					{ id: 'pg1', title: 'Architecture', icon: '🏗️', href: '/arch' },
					{ id: 'pg2', title: 'Roadmap', icon: '🗺️', href: '/roadmap' }
				];
				const opened: string[] = [];

				const editor = createEditor({
					backend: makeBackend(),
					plugins: [
						richTextPlugin(),
						pageLinkPlugin({
							search: (q) => pages.filter((p) => p.title.toLowerCase().includes(q.toLowerCase())),
							onOpen: (item) => opened.push(`${item.id}:${item.title}:${item.href}`)
						})
					],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [] }]
					}
				});

				const host = document.createElement('div');
				document.body.appendChild(host);
				const view = createView(editor, host);
				const ctrl = getTriggerController<PageLinkItem>(editor, '[[')!;

				editor.setSelection(caret('p1', 0));
				insertText(editor, 'See [[ro');
				expect(ctrl.open).toBe(true);
				expect(ctrl.query).toBe('ro');
				expect(ctrl.items.map((p) => p.id)).toEqual(['pg2']);

				dispatchKey(host, 'Enter');
				expect(ctrl.open).toBe(false);
				expect(editor.doc.textOf('p1')).toBe('See \uFFFC');

				const atomEl = host.querySelector<HTMLElement>('[data-edytor-atom-type="pageLink"]')!;
				expect(atomEl.getAttribute('data-page-id')).toBe('pg2');
				expect(atomEl.textContent).toBe('🗺️ Roadmap');
				atomEl.click();
				expect(opened).toEqual(['pg2:Roadmap:/roadmap']);

				view.destroy();
				host.remove();
				editor.destroy();
			});

			test('createTriggerController handles async search loading state and discards stale responses', async () => {
				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin()],
					initial: {
						children: [{ id: 'p1', type: 'paragraph', runs: [] }]
					}
				});

				const resolvers: Array<{ q: string; resolve: (items: string[]) => void }> = [];
				const picked: string[] = [];
				const ctrl = createTriggerController<string>(editor, {
					trigger: ':',
					search: (q) =>
						new Promise<string[]>((resolve) => {
							resolvers.push({ q, resolve });
						}),
					onSelect: (ed, item, range) => {
						picked.push(item);
						ed.transact((tx) => {
							tx.splice(range.block, range.from, range.to - range.from, item);
							tx.select(caret(range.block, range.from + item.length));
						});
					}
				});

				editor.setSelection(caret('p1', 0));
				insertText(editor, ':a');
				expect(ctrl.open).toBe(true);
				expect(ctrl.loading).toBe(true);
				// Choosing while loading does nothing
				expect(ctrl.choose()).toBe(false);

				insertText(editor, 'b');
				expect(ctrl.query).toBe('ab');
				expect(resolvers).toHaveLength(2);

				// Resolve the STALE first request first -> must be ignored
				resolvers[0]!.resolve(['stale-a']);
				await Promise.resolve();
				expect(ctrl.loading).toBe(true);
				expect(ctrl.items).toEqual([]);

				// Resolve the LATEST request -> populates items
				resolvers[1]!.resolve(['🎉', '🚀']);
				await Promise.resolve();
				expect(ctrl.loading).toBe(false);
				expect(ctrl.items).toEqual(['🎉', '🚀']);

				ctrl.move(1);
				expect(ctrl.selectedIndex).toBe(1);
				expect(ctrl.choose()).toBe(true);
				expect(picked).toEqual(['🚀']);
				expect(editor.doc.textOf('p1')).toBe('🚀');

				ctrl.destroy();
				expect(editor.keymap.has('arrowdown')).toBe(false);
				editor.destroy();
			});
		});
	}
);
