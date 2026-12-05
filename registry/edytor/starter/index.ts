/**
 * The starter editor (the `starter` registry item): a full Edytor v9 page in
 * one component (`StarterEditor`), its plugin list (`starterPlugins`) and types,
 * and the ready-made v9 chrome (`../chrome`). The files are yours: edit them.
 */
export { default as StarterEditor } from './StarterEditor.svelte';
export { starterPlugins, type StarterPluginInput } from './starterPlugins.js';
export type {
	StarterCoverPayload,
	StarterEditorProps,
	StarterIconPayload,
	StarterMentionOptions,
	StarterPageData,
	StarterPageLinkOptions,
	StarterPart,
	StarterPerson,
	StarterPluginOptions,
	StarterPlugins,
	StarterPropertiesPayload,
	StarterProperty,
	StarterPropertyCellPayload,
	StarterPropertyOption,
	StarterPropertyType,
	StarterPropertyValue,
	StarterTitlePayload,
	Uploader
} from './types.js';
export * from '../chrome/index.js';
