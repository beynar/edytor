import { describe, expect, test } from 'vitest';
import { defaultSlashItems as rnDefaultSlashItems } from '../../packages/react-native/surface/slashItems.js';
import { defaultSlashItems as webDefaultSlashItems } from '../../registry/edytor/chrome/plugins.js';

/**
 * Keeps the standalone React Native slash catalogue (`packages/react-native/surface/slashItems.ts`,
 * shipped self-contained in the npm tarball) in lockstep with the web registry
 * catalogue (`registry/edytor/chrome/plugins.ts`). Any intentional divergence
 * must be declared here explicitly.
 */
describe('slashItems parity (RN surface vs web registry)', () => {
	const strip = (
		items: readonly {
			id: string;
			label: string;
			group?: string;
			description?: string;
			icon?: string;
			keywords?: readonly string[];
		}[]
	) =>
		items.map(({ id, label, group, description, icon, keywords }) => ({
			id,
			label,
			group,
			description,
			icon,
			keywords: keywords ? [...keywords] : undefined
		}));

	test('RN and web default slash catalogues match item for item', () => {
		expect(strip(rnDefaultSlashItems())).toEqual(strip(webDefaultSlashItems()));
	});
});
