import { mount, unmount } from 'svelte';
import type { Plugin } from '$lib/plugins.js';
import { branded } from '$lib/plugins/brand.js';
import { PresenceWriter, type PresenceOptions } from '$lib/collaboration/awarenessSelection.js';
import RemoteSelections from '$lib/collaboration/RemoteSelections.svelte';

/**
 * Presence for a collaborative view: publishes this view's selection under its
 * own awareness key (throttled, respecting `share`), exposes `edytor.presence`,
 * and draws peers' carets and block selections in the overlay.
 */
export const createPresencePlugin = (options?: PresenceOptions): Plugin =>
	branded('presence', (edytor) => {
		if (!edytor.awareness) return {};
		edytor.presence = new PresenceWriter(edytor.awareness, edytor.presenceKey, options);
		return {
			onEdytorAttached: () => {
				const target = edytor.overlay.layer;
				if (!target) return;
				const instance = mount(RemoteSelections, { target, props: { edytor } });
				return () => void unmount(instance);
			}
		};
	});
