/**
 * Custom Notion surface built with `@edytor/react-native/builder`.
 * Registers a real HTML Custom Element `<notion-status-card>` as an Edytor
 * `BlockDef` + custom slash item + native RN sheet event bridge.
 */
import { bootSurface } from '@edytor/react-native/surface';
import { insertBlocks, type BlockDef } from 'edytor/core';

type StatusKey = 'on-track' | 'at-risk' | 'shipped';

const STATUS_LABELS: Record<StatusKey, string> = {
	'on-track': 'On Track',
	'at-risk': 'At Risk',
	shipped: 'Shipped'
};

class NotionStatusCard extends HTMLElement {
	private iconEl: HTMLSpanElement | null = null;
	private titleEl: HTMLDivElement | null = null;
	private metaEl: HTMLDivElement | null = null;
	private pillEl: HTMLSpanElement | null = null;

	private ensureDom() {
		if (this.iconEl) return;
		this.iconEl = document.createElement('span');
		this.iconEl.className = 'nsc-icon';
		const body = document.createElement('div');
		body.className = 'nsc-body';
		this.titleEl = document.createElement('div');
		this.titleEl.className = 'nsc-title';
		this.metaEl = document.createElement('div');
		this.metaEl.className = 'nsc-meta';
		body.append(this.titleEl, this.metaEl);
		this.pillEl = document.createElement('span');
		this.pillEl.className = 'nsc-pill';
		this.append(this.iconEl, body, this.pillEl);
	}

	setCard(data: Record<string, unknown> | undefined) {
		this.ensureDom();
		const icon = typeof data?.icon === 'string' && data.icon ? data.icon : '🚀';
		const title = typeof data?.title === 'string' && data.title ? data.title : 'Untitled milestone';
		const owner = typeof data?.owner === 'string' && data.owner ? data.owner : 'Tap to edit';
		const raw = data?.status;
		const status: StatusKey =
			raw === 'at-risk' || raw === 'shipped' || raw === 'on-track' ? raw : 'on-track';
		this.dataset.status = status;
		this.iconEl!.textContent = icon;
		this.titleEl!.textContent = title;
		this.metaEl!.textContent = `${owner} · Tap to edit in native sheet`;
		this.pillEl!.textContent = STATUS_LABELS[status];
	}
}

if (!customElements.get('notion-status-card')) {
	customElements.define('notion-status-card', NotionStatusCard);
}

const statusCardBlock: BlockDef = {
	tag: 'div',
	role: { void: true },
	mount(el, { block }) {
		const card = document.createElement('notion-status-card') as NotionStatusCard;
		card.setCard(block.data);
		el.replaceChildren(card);
		return {
			update(next) {
				card.setCard(next.data);
			}
		};
	}
};

bootSurface({
	mode: 'core',
	extend: {
		blocks: { statusCard: statusCardBlock },
		slashItems: [
			{
				id: 'status-card',
				label: 'Status Card',
				group: 'Custom',
				description: 'Custom Web Component card synced with a native RN sheet',
				icon: '🚀',
				keywords: ['status', 'card', 'milestone', 'custom'],
				run(editor) {
					const sel = editor.selection;
					const anchor = sel ? (sel.kind === 'range' ? sel.focus.block : sel.ids.at(-1)) : undefined;
					const pos = anchor ? editor.doc.positionOf(anchor) : undefined;
					insertBlocks(
						editor,
						pos ? pos.parent : null,
						pos ? pos.index + 1 : editor.doc.children(null).length,
						[
							{
								type: 'statusCard',
								data: {
									icon: '🚀',
									title: 'React Native v1',
									owner: 'Arnaud',
									status: 'on-track'
								}
							}
						]
					);
				}
			}
		],
		setup(ctx) {
			const onClick = (event: MouseEvent) => {
				const card = (event.target as Element | null)?.closest?.('notion-status-card');
				const blockEl = card?.closest?.('[data-edytor-block]');
				const blockId = blockEl?.getAttribute('data-edytor-block');
				if (!blockId) return;
				const block = ctx.editor.doc.block(blockId);
				if (!block) return;
				event.preventDefault();
				ctx.emit('statusCard.edit', { blockId, data: block.data ?? {} });
			};
			ctx.view.host.addEventListener('click', onClick);
			return () => ctx.view.host.removeEventListener('click', onClick);
		}
	}
});
