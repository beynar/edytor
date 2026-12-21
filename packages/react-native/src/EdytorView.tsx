/**
 * `<EdytorView>`: the editor, pre-wired to `SURFACE_CORE_HTML` by default.
 *
 * Apps using `FullEdytorView` (`@edytor/react-native/full`) or a custom surface
 * (`@edytor/react-native/view`) bypass this wrapper and never bundle `core` HTML.
 */
import { createElement, forwardRef } from 'react';
import { EdytorViewBase, type EdytorViewProps, type EdytorViewRef } from './EdytorViewBase.js';
import { surfaceHtml } from './surfaces.js';

export type { EdytorViewProps, EdytorViewRef };

export const EdytorView = forwardRef<EdytorViewRef, EdytorViewProps>(
	function EdytorView(props, ref) {
		return createElement(EdytorViewBase, {
			...props,
			ref,
			surfaceHtml: props.surfaceHtml ?? surfaceHtml()
		});
	}
);
