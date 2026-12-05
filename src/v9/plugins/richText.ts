import { toggleMark } from '../commands/text.js';
import type { Plugin } from '../core/types.js';

/** Standard rich-text plugin proving v9's zero-bloat DOM descriptor + keymap DX. */
export const richTextPlugin = (): Plugin => () => ({
	blocks: {
		paragraph: { tag: 'p' },
		heading: {
			tag: 'h2',
			attrs: (b) => ({ 'data-level': String(b.data.level ?? 1) })
		},
		quote: { tag: 'blockquote' },
		bullet: { tag: 'li', attrs: () => ({ 'data-list': 'bullet' }) },
		ordered: { tag: 'li', attrs: () => ({ 'data-list': 'ordered' }) },
		code: { tag: 'pre', role: { island: true } },
		divider: { tag: 'hr', role: { void: true } }
	},
	marks: {
		bold: { tag: 'strong' },
		italic: { tag: 'em' },
		underline: { tag: 'u' },
		strike: { tag: 's' },
		code: { tag: 'code' },
		link: {
			tag: 'a',
			attrs: (v) => ({
				href: typeof v === 'string' ? v : null,
				rel: 'noopener noreferrer',
				target: '_blank'
			})
		},
		highlight: {
			tag: 'mark',
			attrs: (v) => ({ style: typeof v === 'string' ? `background:${v}` : null })
		}
	},
	keymap: {
		'mod+b': (ed) => toggleMark(ed, 'bold'),
		'mod+i': (ed) => toggleMark(ed, 'italic'),
		'mod+u': (ed) => toggleMark(ed, 'underline'),
		'mod+e': (ed) => toggleMark(ed, 'code'),
		'mod+shift+s': (ed) => toggleMark(ed, 'strike')
	}
});
