import { controlLabelsPlugin, type BlockMenuItem, type SlashItem } from 'edytor/core';

const french: Record<string, string> = {
	paragraph: 'Texte',
	heading1: 'Titre 1',
	heading2: 'Titre 2',
	heading3: 'Titre 3',
	bullet: 'Liste à puces',
	ordered: 'Liste numérotée',
	todo: 'Tâche',
	toggle: 'Liste dépliable',
	quote: 'Citation',
	callout: 'Encadré',
	divider: 'Séparateur',
	page: 'Page',
	code: 'Code',
	table: 'Tableau',
	equation: 'Équation',
	inlineEquation: 'Équation en ligne',
	toc: 'Table des matières',
	columns2: 'Deux colonnes',
	columns3: 'Trois colonnes',
	image: 'Image',
	video: 'Vidéo',
	audio: 'Audio',
	file: 'Fichier',
	embed: 'Intégration',
	bookmark: 'Signet',
	'Basic blocks': 'Blocs de base',
	'Advanced blocks': 'Blocs avancés',
	Layout: 'Mise en page',
	Media: 'Médias',
	Colors: 'Couleurs',
	turnInto: 'Transformer en',
	color: 'Couleur',
	duplicate: 'Dupliquer',
	copyLink: 'Copier le lien du bloc',
	moveUp: 'Monter',
	moveDown: 'Descendre',
	delete: 'Supprimer',
	untitled: 'Sans titre',
	empty: 'Tapez « / » pour les commandes',
	list: 'Liste',
	caption: 'Ajouter une légende…',
	toggleEmpty: 'Section vide. Ajoutez des blocs ici.',
	changeIcon: 'Changer d’icône',
	toggleTodo: 'Cocher ou décocher la tâche',
	toggleList: 'Déplier ou replier la liste',
	'table.header-row': 'Ligne d’en-tête',
	'table.header-column': 'Colonne d’en-tête',
	'table.full-width': 'Pleine largeur',
	'table.insert-row-above': 'Insérer une ligne au-dessus',
	'table.insert-row-below': 'Insérer une ligne en dessous',
	'table.insert-column-left': 'Insérer une colonne à gauche',
	'table.insert-column-right': 'Insérer une colonne à droite',
	'table.delete-row': 'Supprimer la ligne',
	'table.delete-column': 'Supprimer la colonne',
	'table.distribute-columns': 'Répartir les colonnes',
	'table.merge-cells': 'Fusionner les cellules',
	'table.split-cell': 'Scinder la cellule',
	'callout.icon': 'Changer d’icône',
	'todo.keywords': 'case à cocher,faire,todo,tâche',
	'image.keywords': 'image,photo,illustration',
	'file.keywords': 'pièce jointe,fichier',
	imageLeft: 'Redimensionner l’image à gauche',
	imageRight: 'Redimensionner l’image à droite',
	copy: 'Copier',
	copied: 'Copié',
	plainText: 'Texte brut',
	codeLanguage: 'Langage du code',
	resizeColumns: 'Redimensionner les colonnes',
	resizeColumn: 'Redimensionner la colonne',
	blockEquation: 'Ajouter une équation TeX',
	newEquation: 'Nouvelle équation',
	retry: 'Réessayer'
};
for (const [id, name] of Object.entries({
	default: 'par défaut',
	gray: 'gris',
	brown: 'marron',
	orange: 'orange',
	yellow: 'jaune',
	green: 'vert',
	blue: 'bleu',
	purple: 'violet',
	pink: 'rose',
	red: 'rouge'
})) {
	french['color-' + id] = 'Texte ' + name;
	french['bg-' + id] = 'Fond ' + name;
}

export type Labels = Readonly<Record<string, string>>;
export const surfaceLabels = (locale: string, extensions?: Labels, overrides?: Labels): Labels => ({
	...(/^fr($|-)/i.test(locale) ? french : {}),
	...extensions,
	...overrides
});
export const translateSlash = (items: readonly SlashItem[], labels: Labels) =>
	items.map((item) => ({
		...item,
		label: labels[item.id] ?? item.label,
		...(item.group ? { group: labels[item.group] ?? item.group } : {}),
		...(labels[item.id + '.keywords']
			? { keywords: labels[item.id + '.keywords']!.split(',').map((s) => s.trim()) }
			: {})
	}));
export const translateBlocks = (
	items: readonly BlockMenuItem[],
	labels: Labels,
	copy: (id: string) => void
): BlockMenuItem[] =>
	items.map((item) => ({
		...item,
		label:
			labels[item.id] ?? labels[item.id.replace(/^turnInto:/, '').replace(':', '-')] ?? item.label,
		...(item.children ? { children: translateBlocks(item.children, labels, copy) } : {}),
		...(item.id === 'copyLink'
			? {
					run: (_ed, id) => {
						copy(id);
						return true;
					}
				}
			: {})
	}));

export const localizedControls = (labels: Labels) =>
	controlLabelsPlugin({
		...labels,
		placeholders: {
			paragraph: labels.empty,
			bullet: labels.list,
			ordered: labels.list,
			'bulleted-list-item': labels.list,
			'numbered-list-item': labels.list,
			todo: labels.todo,
			'todo-item': labels.todo,
			toggle: labels.toggle,
			callout: labels.callout,
			quote: labels.quote,
			...(labels.heading1 || labels.heading2 || labels.heading3
				? {
						heading: (block) => {
							const level = String(block.data.level ?? 1).replace(/^h/, '');
							return labels['heading' + level] ?? 'Heading ' + level;
						}
					}
				: {})
		}
	});
