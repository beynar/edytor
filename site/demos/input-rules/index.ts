import { caret, type JsonDoc, type Plugin } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';

const EMOJI: Record<string, string> = { smile: '😄', heart: '❤️', tada: '🎉', fire: '🔥' };

const RULES: Array<{ find: RegExp; replace: (match: RegExpExecArray) => string | null }> = [
	{ find: /:(\w+):$/, replace: ([, name]) => EMOJI[name!] ?? null },
	{ find: /->$/, replace: () => '→' },
	{ find: /\(c\)$/, replace: () => '©' }
];

/** Typing `:smile:` gives 😄, `->` gives →, `(c)` gives ©. */
const rulesPlugin: Plugin = (editor) => ({
	onChange: (change) => {
		if (!change.local || change.history || change.origin === 'input-rule') return;
		const sel = editor.selection;
		if (sel?.kind !== 'range') return;
		const id = sel.focus.block;
		if (!change.dirty.has(id)) return;
		const before = editor.doc.textOf(id).slice(0, sel.focus.offset);
		for (const rule of RULES) {
			const match = rule.find.exec(before);
			if (!match) continue;
			const replacement = rule.replace(match);
			if (replacement === null) continue;
			const from = sel.focus.offset - match[0].length;
			editor.transact((tx) => {
				tx.splice(id, from, match[0].length, replacement);
				tx.select(caret(id, from + replacement.length));
			}, 'input-rule');
			return;
		}
	}
});

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{
					text: 'Type :smile: or :tada: for an emoji, -> for an arrow, (c) for a copyright sign. Undo gives the typed text back.'
				}
			]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [rulesPlugin, ...basePlugins()]
} satisfies PluginDemo;
