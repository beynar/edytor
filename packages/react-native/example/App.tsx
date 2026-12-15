import { useMemo, useRef, useState } from 'react';
import {
	Linking,
	Modal,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
	useColorScheme
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
	EdytorView,
	useEdytorBridge,
	type EdytorTheme,
	type EdytorViewRef,
	type JsonDoc
} from '@edytor/react-native';
import {
	EdytorChrome,
	tokensFromTheme,
	type ChromeStyles,
	type HapticKind,
	type ToolbarItem
} from '@edytor/react-native/chrome';
import { NOTION_SURFACE_HTML } from './src/notionSurface';
import { INITIAL_PAGES, WORKSPACE_USERS, type WorkspacePage } from './src/pages';

/** Increment on every Expo preview deploy so IRL devices can confirm the loaded build. */
const BUILD_VERSION = 'v12';

const SAMPLE_MEDIA_IMAGE =
	'data:image/png;base64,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';

type StatusKey = 'on-track' | 'at-risk' | 'shipped';

type EditingCard = {
	blockId: string;
	icon: string;
	title: string;
	owner: string;
	status: StatusKey;
};

const PAGE_ICONS = ['🌱', '🗺️', '📝', '📚', '🚀', '💡', '🎨', '⚡'];

const triggerHaptic = (kind: HapticKind) => {
	if (kind === 'selection') void Haptics.selectionAsync();
	else if (kind === 'warning')
		void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
	else if (kind === 'success')
		void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
	else void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
};

function NotionWorkspace() {
	const systemScheme = useColorScheme();
	const insets = useSafeAreaInsets();
	const bridge = useEdytorBridge();
	const editorRef = useRef<EdytorViewRef>(null);

	const [schemeOverride, setSchemeOverride] = useState<'light' | 'dark' | null>(null);
	const scheme: 'light' | 'dark' = schemeOverride ?? (systemScheme === 'dark' ? 'dark' : 'light');

	const [pages, setPages] = useState<WorkspacePage[]>(INITIAL_PAGES);
	const [activeId, setActiveId] = useState<string>(INITIAL_PAGES[0]!.id);
	const [sidebarOpen, setSidebarOpen] = useState(false);
	const [readonly, setReadonly] = useState(false);
	const [markdownPreview, setMarkdownPreview] = useState<string | null>(null);
	const [hydrateMs, setHydrateMs] = useState<number | null>(null);
	const [editingCard, setEditingCard] = useState<EditingCard | null>(null);

	const activePage = pages.find((p) => p.id === activeId) ?? pages[0]!;

	// Tier 1 — ONE unified theme object shared between <EdytorView> and <EdytorChrome>
	const theme = useMemo<EdytorTheme>(
		() => ({
			scheme,
			background: scheme === 'dark' ? '#191919' : '#ffffff',
			foreground: scheme === 'dark' ? '#e6e6e5' : '#2c2c2b',
			colors: {
				surface: scheme === 'dark' ? '#202020' : '#ffffff',
				raised: scheme === 'dark' ? '#2c2c2c' : '#f4f4f2',
				border: scheme === 'dark' ? '#333333' : '#e8e7e4',
				primary: scheme === 'dark' ? '#4c9eeb' : '#2383e2',
				mutedForeground: scheme === 'dark' ? '#9b9a97' : '#787774'
			},
			spacing: { xs: 4, sm: 8, md: 12, lg: 18 },
			radius: { sm: 6, md: 9, lg: 12 },
			typography: { fontSize: 16, labelSize: 15, descriptionSize: 13, titleSize: 13 }
		}),
		[scheme]
	);

	const { colors } = useMemo(() => tokensFromTheme(theme), [theme]);

	// Tier 2 — Clean Notion iOS toolbar polish via ChromeStyles
	const chromeStyles = useMemo<ChromeStyles>(
		() => ({
			toolbar: {
				minHeight: 46,
				shadowColor: '#000000',
				shadowOpacity: scheme === 'dark' ? 0.35 : 0.06,
				shadowRadius: 8,
				shadowOffset: { width: 0, height: -2 }
			},
			toolbarButton: { minWidth: 38, height: 34 },
			sheet: { borderTopLeftRadius: 14, borderTopRightRadius: 14 }
		}),
		[scheme]
	);

	const toolbarItems = useMemo<readonly ToolbarItem[]>(
		() => [
			'insert',
			'blockActions',
			'divider',
			{ mark: 'bold' },
			{ mark: 'italic' },
			{ mark: 'underline' },
			{ mark: 'strike' },
			{ mark: 'code' },
			'divider',
			{ blockType: 'todo', label: 'Checklist', icon: '☑' },
			{ blockType: 'quote', label: 'Quote', icon: '❝' },
			'link',
			'table',
			'image',
			'divider',
			'outdent',
			'indent',
			'undo',
			'redo',
			'find',
			'dismissKeyboard'
		],
		[]
	);

	const updatePageDoc = (doc: JsonDoc, docKey: string) => {
		setPages((prev) => prev.map((p) => (p.id === docKey ? { ...p, doc } : p)));
	};

	const updatePageTitle = (title: string) => {
		setPages((prev) => prev.map((p) => (p.id === activePage.id ? { ...p, title } : p)));
	};

	const cyclePageIcon = () => {
		triggerHaptic('selection');
		const next = PAGE_ICONS[(PAGE_ICONS.indexOf(activePage.icon) + 1) % PAGE_ICONS.length]!;
		setPages((prev) => prev.map((p) => (p.id === activePage.id ? { ...p, icon: next } : p)));
	};

	const addNewPage = () => {
		triggerHaptic('impact');
		const id = `page-${Date.now()}`;
		const page: WorkspacePage = {
			id,
			icon: '📄',
			title: 'Untitled',
			doc: { children: [{ type: 'paragraph', runs: [{ text: '' }] }] }
		};
		setPages((prev) => [...prev, page]);
		setActiveId(id);
		setSidebarOpen(false);
	};

	const openExportMarkdown = async () => {
		triggerHaptic('selection');
		try {
			const md = await editorRef.current?.exportDoc('markdown');
			if (typeof md === 'string') setMarkdownPreview(md);
		} catch {
			// ignore when hydrating
		}
	};

	const saveEditingCard = () => {
		if (!editingCard) return;
		triggerHaptic('success');
		editorRef.current?.patchBlock(editingCard.blockId, {
			icon: editingCard.icon,
			title: editingCard.title.trim() || 'Untitled milestone',
			owner: editingCard.owner.trim() || 'Unassigned',
			status: editingCard.status
		});
		setEditingCard(null);
	};

	return (
		<View style={[styles.root, { backgroundColor: theme.background }]}>
			<StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />

			{/* Notion-style minimal mobile top bar */}
			<View
				style={[
					styles.header,
					{
						paddingTop: insets.top + 4,
						backgroundColor: theme.background,
						borderBottomColor: colors.border
					}
				]}
			>
				<Pressable
					testID="notion-menu-btn"
					accessibilityRole="button"
					accessibilityLabel="Workspace pages"
					onPress={() => {
						triggerHaptic('selection');
						setSidebarOpen(true);
					}}
					style={styles.headerBtn}
				>
					<Text style={[styles.headerBtnText, { color: colors.text }]}>☰</Text>
				</Pressable>

				<Pressable
					testID="notion-breadcrumb"
					onPress={() => setSidebarOpen(true)}
					style={styles.breadcrumb}
				>
					<Text numberOfLines={1} style={[styles.breadcrumbText, { color: colors.text }]}>
						{activePage.icon} {activePage.title || 'Untitled'}
					</Text>
					<Text
						testID="notion-build-version"
						style={[
							styles.buildBadge,
							{ color: colors.accent, backgroundColor: colors.raised, borderColor: colors.border }
						]}
					>
						{BUILD_VERSION}
					</Text>
					{hydrateMs !== null ? (
						<Text style={[styles.msBadge, { color: colors.muted }]}>{hydrateMs} ms</Text>
					) : null}
				</Pressable>

				<Pressable
					testID="notion-find-btn"
					accessibilityRole="button"
					accessibilityLabel="Find in page"
					onPress={() => {
						triggerHaptic('selection');
						bridge.command({ name: 'find.open' });
					}}
					style={styles.headerBtn}
				>
					<Text style={[styles.headerBtnText, { color: colors.text }]}>⌕</Text>
				</Pressable>

				<Pressable
					testID="notion-theme-btn"
					accessibilityRole="button"
					accessibilityLabel="Toggle dark mode"
					onPress={() => {
						triggerHaptic('impact');
						setSchemeOverride(scheme === 'dark' ? 'light' : 'dark');
					}}
					style={styles.headerBtn}
				>
					<Text style={[styles.headerBtnText, { color: colors.text }]}>
						{scheme === 'dark' ? '☀' : '☾'}
					</Text>
				</Pressable>

				<Pressable
					testID="notion-export-btn"
					accessibilityRole="button"
					accessibilityLabel="Export Markdown"
					onPress={openExportMarkdown}
					style={styles.headerBtn}
				>
					<Text style={[styles.headerBtnText, { color: colors.text }]}>⋯</Text>
				</Pressable>
			</View>

			{/* Notion page icon + editable title */}
			<View style={[styles.pageHeader, { backgroundColor: theme.background }]}>
				<Pressable
					testID="notion-page-icon"
					accessibilityRole="button"
					accessibilityLabel="Change page icon"
					onPress={cyclePageIcon}
					style={styles.pageIconBtn}
				>
					<Text style={styles.pageIcon}>{activePage.icon}</Text>
				</Pressable>
				<TextInput
					testID="notion-page-title"
					value={activePage.title}
					onChangeText={updatePageTitle}
					placeholder="Untitled"
					placeholderTextColor={colors.muted}
					editable={!readonly}
					returnKeyType="next"
					onSubmitEditing={() => editorRef.current?.focus()}
					keyboardAppearance={scheme}
					style={[styles.pageTitleInput, { color: colors.text }]}
				/>
			</View>

			{/* Real Edytor WebView surface + 100% Native RN Chrome */}
			<View style={styles.editorArea}>
				<EdytorView
					ref={editorRef}
					bridge={bridge}
					surfaceHtml={NOTION_SURFACE_HTML}
					docKey={activePage.id}
					initialDoc={activePage.doc}
					theme={theme}
					readonly={readonly}
					placeholder="Type '/' for commands, '@' to mention…"
					plugins={{ mention: true, pageLink: true }}
					onHydrated={(info) => setHydrateMs(info.ms)}
					onDocChange={(doc, ref) => updatePageDoc(doc, ref.docKey)}
					onOpenLink={(href) => void Linking.openURL(href)}
					onOpenPage={(blockId, data) => {
						const targetId = typeof data.pageId === 'string' ? data.pageId : blockId;
						if (pages.some((p) => p.id === targetId)) setActiveId(targetId);
					}}
					onTriggerSearch={(trigger, query) => {
						const q = query.trim().toLowerCase();
						if (trigger === '@') {
							return WORKSPACE_USERS.filter(
								(u) => !q || u.label.toLowerCase().includes(q)
							).map((u) => ({ ...u }));
						}
						return pages
							.filter((p) => !q || p.title.toLowerCase().includes(q))
							.map((p) => ({ id: p.id, label: p.title, icon: p.icon }));
					}}
					onCustomEvent={(event, payload) => {
						if (event !== 'statusCard.edit' || !payload || typeof payload !== 'object') return;
						const p = payload as { blockId?: string; data?: Record<string, unknown> };
						if (!p.blockId) return;
						const d = p.data ?? {};
						const rawStatus = d.status;
						triggerHaptic('selection');
						setEditingCard({
							blockId: p.blockId,
							icon: typeof d.icon === 'string' ? d.icon : '🚀',
							title: typeof d.title === 'string' ? d.title : '',
							owner: typeof d.owner === 'string' ? d.owner : '',
							status:
								rawStatus === 'at-risk' || rawStatus === 'shipped' || rawStatus === 'on-track'
									? rawStatus
									: 'on-track'
						});
					}}
				/>

				<EdytorChrome
					bridge={bridge}
					theme={theme}
					styles={chromeStyles}
					toolbar={toolbarItems}
					bottomInset={insets.bottom}
					alwaysShowToolbar
					onHaptic={triggerHaptic}
					onOpenLink={(href) => void Linking.openURL(href)}
					onPickMedia={(kind) =>
						kind === 'image'
							? {
									src: SAMPLE_MEDIA_IMAGE,
									alt: 'Edytor Native Media Hook',
									caption: 'Inserted from native onPickMedia()'
								}
							: null
					}
				/>
			</View>

			{/* Native Notion Workspace Sidebar */}
			<Modal
				visible={sidebarOpen}
				animationType="fade"
				transparent
				onRequestClose={() => setSidebarOpen(false)}
			>
				<View style={styles.modalBackdrop}>
					<View
						style={[
							styles.drawer,
							{
								paddingTop: insets.top + 14,
								paddingBottom: insets.bottom + 16,
								backgroundColor: colors.surface,
								borderRightColor: colors.border
							}
						]}
					>
						<View style={styles.drawerHeader}>
							<View style={[styles.workspaceBadge, { backgroundColor: colors.accent }]}>
								<Text style={styles.workspaceBadgeText}>E</Text>
							</View>
							<Text style={[styles.workspaceName, { color: colors.text }]}>Edytor Workspace</Text>
						</View>

						<Text style={[styles.sectionLabel, { color: colors.muted }]}>PRIVATE PAGES</Text>
						<ScrollView style={{ flex: 1 }}>
							{pages.map((page) => {
								const active = page.id === activePage.id;
								return (
									<Pressable
										key={page.id}
										testID={`sidebar-page-${page.id}`}
										onPress={() => {
											triggerHaptic('selection');
											setActiveId(page.id);
											setSidebarOpen(false);
										}}
										style={[
											styles.pageRow,
											active && { backgroundColor: colors.raised }
										]}
									>
										<Text style={styles.pageRowIcon}>{page.icon}</Text>
										<Text
											numberOfLines={1}
											style={[
												styles.pageRowTitle,
												{ color: colors.text, fontWeight: active ? '600' : '400' }
											]}
										>
											{page.title || 'Untitled'}
										</Text>
									</Pressable>
								);
							})}
						</ScrollView>

						<Pressable
							testID="sidebar-readonly-toggle"
							onPress={() => {
								triggerHaptic('selection');
								setReadonly((v) => !v);
							}}
							style={[styles.drawerFooterBtn, { backgroundColor: colors.raised }]}
						>
							<Text style={[styles.drawerFooterText, { color: colors.text }]}>
								{readonly ? '🔒 Read-only mode: ON' : '✏️ Read-only mode: OFF'}
							</Text>
						</Pressable>

						<Pressable
							testID="sidebar-new-page"
							onPress={addNewPage}
							style={[styles.drawerFooterBtn, { backgroundColor: colors.accent, marginTop: 8 }]}
						>
							<Text style={[styles.drawerFooterText, { color: '#ffffff' }]}>+ New Page</Text>
						</Pressable>
					</View>
					<Pressable style={{ flex: 1 }} onPress={() => setSidebarOpen(false)} />
				</View>
			</Modal>

			{/* Native Status Card Editor Sheet (Custom Web Component <-> RN Bridge demo) */}
			<Modal
				visible={editingCard !== null}
				animationType="slide"
				transparent
				onRequestClose={() => setEditingCard(null)}
			>
				<View style={styles.sheetBackdrop}>
					<Pressable style={{ flex: 1 }} onPress={() => setEditingCard(null)} />
					{editingCard ? (
						<View
							style={[
								styles.nativeSheet,
								{
									backgroundColor: colors.surface,
									borderTopColor: colors.border,
									paddingBottom: insets.bottom + 20
								}
							]}
						>
							<View style={styles.sheetTopRow}>
								<Text style={[styles.sheetHeading, { color: colors.text }]}>
									Edit Custom Status Card
								</Text>
								<Pressable onPress={() => setEditingCard(null)}>
									<Text style={{ color: colors.muted, fontSize: 16 }}>Cancel</Text>
								</Pressable>
							</View>

							<Text style={[styles.fieldLabel, { color: colors.muted }]}>TITLE</Text>
							<TextInput
								testID="status-card-title-input"
								value={editingCard.title}
								onChangeText={(title) => setEditingCard({ ...editingCard, title })}
								keyboardAppearance={scheme}
								style={[
									styles.sheetInput,
									{ backgroundColor: colors.raised, color: colors.text }
								]}
							/>

							<Text style={[styles.fieldLabel, { color: colors.muted }]}>OWNER</Text>
							<TextInput
								testID="status-card-owner-input"
								value={editingCard.owner}
								onChangeText={(owner) => setEditingCard({ ...editingCard, owner })}
								keyboardAppearance={scheme}
								style={[
									styles.sheetInput,
									{ backgroundColor: colors.raised, color: colors.text }
								]}
							/>

							<Text style={[styles.fieldLabel, { color: colors.muted }]}>STATUS</Text>
							<View style={styles.statusRow}>
								{(['on-track', 'at-risk', 'shipped'] as const).map((status) => {
									const selected = editingCard.status === status;
									return (
										<Pressable
											key={status}
											testID={`status-pill-${status}`}
											onPress={() => {
												triggerHaptic('selection');
												setEditingCard({ ...editingCard, status });
											}}
											style={[
												styles.statusChoice,
												{
													backgroundColor: selected ? colors.accent : colors.raised
												}
											]}
										>
											<Text
												style={{
													color: selected ? '#ffffff' : colors.text,
													fontWeight: '600',
													fontSize: 13
												}}
											>
												{status === 'on-track'
													? 'On Track'
													: status === 'at-risk'
														? 'At Risk'
														: 'Shipped'}
											</Text>
										</Pressable>
									);
								})}
							</View>

							<Pressable
								testID="status-card-save"
								onPress={saveEditingCard}
								style={[styles.saveBtn, { backgroundColor: colors.accent }]}
							>
								<Text style={styles.saveBtnText}>Update Custom Block</Text>
							</Pressable>
						</View>
					) : null}
				</View>
			</Modal>

			{/* Markdown Export Sheet */}
			<Modal
				visible={markdownPreview !== null}
				animationType="slide"
				transparent
				onRequestClose={() => setMarkdownPreview(null)}
			>
				<View style={styles.sheetBackdrop}>
					<Pressable style={{ flex: 1 }} onPress={() => setMarkdownPreview(null)} />
					<View
						style={[
							styles.nativeSheet,
							{
								backgroundColor: colors.surface,
								borderTopColor: colors.border,
								maxHeight: '65%',
								paddingBottom: insets.bottom + 16
							}
						]}
					>
						<View style={styles.sheetTopRow}>
							<Text style={[styles.sheetHeading, { color: colors.text }]}>Markdown Export</Text>
							<Pressable onPress={() => setMarkdownPreview(null)}>
								<Text style={{ color: colors.accent, fontWeight: '600', fontSize: 15 }}>
									Done
								</Text>
							</Pressable>
						</View>
						<ScrollView style={[styles.codeBox, { backgroundColor: colors.raised }]}>
							<Text selectable style={[styles.codeText, { color: colors.text }]}>
								{markdownPreview ?? ''}
							</Text>
						</ScrollView>
					</View>
				</View>
			</Modal>
		</View>
	);
}

export default function App() {
	return (
		<SafeAreaProvider>
			<NotionWorkspace />
		</SafeAreaProvider>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1 },
	header: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingHorizontal: 8,
		paddingBottom: 8,
		borderBottomWidth: StyleSheet.hairlineWidth
	},
	headerBtn: {
		width: 36,
		height: 36,
		alignItems: 'center',
		justifyContent: 'center',
		borderRadius: 8
	},
	headerBtnText: { fontSize: 18 },
	breadcrumb: {
		flex: 1,
		flexDirection: 'row',
		alignItems: 'center',
		gap: 6,
		paddingHorizontal: 6
	},
	breadcrumbText: { fontSize: 15, fontWeight: '600', flexShrink: 1 },
	buildBadge: {
		fontSize: 11,
		fontWeight: '700',
		fontVariant: ['tabular-nums'],
		paddingHorizontal: 5,
		paddingVertical: 1,
		borderRadius: 5,
		borderWidth: 1,
		overflow: 'hidden'
	},
	msBadge: { fontSize: 11, fontVariant: ['tabular-nums'] },
	pageHeader: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingHorizontal: 18,
		paddingTop: 14,
		paddingBottom: 2,
		gap: 10
	},
	pageIconBtn: {
		width: 38,
		height: 38,
		borderRadius: 8,
		alignItems: 'center',
		justifyContent: 'center'
	},
	pageIcon: { fontSize: 28 },
	pageTitleInput: {
		flex: 1,
		fontSize: 28,
		fontWeight: '700',
		letterSpacing: -0.5,
		paddingVertical: 2
	},
	editorArea: { flex: 1 },
	modalBackdrop: {
		flex: 1,
		flexDirection: 'row',
		backgroundColor: 'rgba(0,0,0,0.35)'
	},
	drawer: {
		width: 280,
		paddingHorizontal: 14,
		borderRightWidth: StyleSheet.hairlineWidth
	},
	drawerHeader: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 10,
		marginBottom: 20
	},
	workspaceBadge: {
		width: 28,
		height: 28,
		borderRadius: 7,
		alignItems: 'center',
		justifyContent: 'center'
	},
	workspaceBadgeText: { color: '#ffffff', fontWeight: '700', fontSize: 15 },
	workspaceName: { fontSize: 16, fontWeight: '700' },
	sectionLabel: { fontSize: 11, fontWeight: '700', letterSpacing: 0.6, marginBottom: 8 },
	pageRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 10,
		paddingVertical: 10,
		paddingHorizontal: 10,
		borderRadius: 8,
		marginBottom: 2
	},
	pageRowIcon: { fontSize: 17 },
	pageRowTitle: { fontSize: 15, flex: 1 },
	drawerFooterBtn: {
		paddingVertical: 11,
		paddingHorizontal: 14,
		borderRadius: 9,
		alignItems: 'center'
	},
	drawerFooterText: { fontSize: 14, fontWeight: '600' },
	sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' },
	nativeSheet: {
		borderTopLeftRadius: 18,
		borderTopRightRadius: 18,
		borderTopWidth: StyleSheet.hairlineWidth,
		paddingHorizontal: 18,
		paddingTop: 16
	},
	sheetTopRow: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		marginBottom: 14
	},
	sheetHeading: { fontSize: 17, fontWeight: '700' },
	fieldLabel: { fontSize: 11, fontWeight: '700', letterSpacing: 0.5, marginBottom: 6, marginTop: 10 },
	sheetInput: {
		borderRadius: 9,
		paddingHorizontal: 12,
		paddingVertical: 10,
		fontSize: 15
	},
	statusRow: { flexDirection: 'row', gap: 8, marginTop: 2 },
	statusChoice: {
		flex: 1,
		paddingVertical: 10,
		borderRadius: 9,
		alignItems: 'center'
	},
	saveBtn: {
		marginTop: 18,
		paddingVertical: 13,
		borderRadius: 10,
		alignItems: 'center'
	},
	saveBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 15 },
	codeBox: { borderRadius: 10, padding: 12, maxHeight: 320 },
	codeText: { fontFamily: 'Menlo', fontSize: 13, lineHeight: 19 }
});
