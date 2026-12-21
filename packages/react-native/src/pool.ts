/**
 * `<EdytorPrewarmer>`: prewarmer pre-wired to `SURFACE_CORE_HTML` by default.
 */
import { createElement, type ReactElement } from 'react';
import { EdytorPrewarmerBase, type EdytorPrewarmerProps } from './PrewarmerBase.js';
import { surfaceHtml } from './surfaces.js';

export type { EdytorPrewarmerProps };

export const EdytorPrewarmer = (props: EdytorPrewarmerProps): ReactElement | null =>
	createElement(EdytorPrewarmerBase, {
		...props,
		surfaceHtml: props.surfaceHtml ?? surfaceHtml()
	});
