import { useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { useEdytorState, useEpoch } from '../hooks.js';
import type { HostCommand } from '../protocol.js';
import { useChrome, type ChromeProps } from './palette.js';
import { Sheet, styles, TextButton } from './parts.js';

type DiscussionProps = ChromeProps & {
	readonly onClose: () => void;
	readonly onError?: (error: unknown) => void;
	readonly maxHeight?: number;
	readonly testID?: string;
};
export type NativeReviewSheetProps = DiscussionProps;
export type NativeCommentsSheetProps = DiscussionProps;

const useAction = (props: DiscussionProps) => {
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const { bridge } = props;
	const session = bridge.session;
	const run = async (cmd: HostCommand, done?: () => void) => {
		if (pending || !session || session.signal.aborted) return;
		setPending(true);
		setFailed(false);
		try {
			const { result, committed } = await bridge.execute(cmd);
			if (session.signal.aborted) return;
			if (
				result === false ||
				result === null ||
				((cmd.name === 'comments.add' || cmd.name === 'comments.reply') && !committed)
			)
				throw new Error('Action refused');
			done?.();
		} catch (error) {
			if (!session.signal.aborted) {
				setFailed(true);
				props.onError?.(error);
			}
		} finally {
			if (!session.signal.aborted) setPending(false);
		}
	};
	return { pending, failed, run };
};

const Review = (props: DiscussionProps) => {
	const chrome = useChrome(props);
	const { words, colors } = chrome;
	const { pending, failed, run } = useAction(props);
	const review = useEdytorState(props.bridge, (s) => s.review);
	const readonly = useEdytorState(props.bridge, (s) => s.doc.readonly);
	const [index, setIndex] = useState(0);
	if (!review.available) return null;
	const items = review.items;
	const pos = Math.min(index, items.length - 1);
	const item = items[pos];
	const go = (step: number) => {
		const i = (pos + step + items.length) % items.length;
		if (items[i]) void run({ name: 'review.select', id: items[i]!.id }, () => setIndex(i));
	};
	const mode = review.mode === 'edit' ? 'suggest' : 'edit';
	return (
		<Sheet
			chrome={chrome}
			title={words.review}
			onClose={props.onClose}
			testID={props.testID ?? 'edytor-review-sheet'}
			maxHeight={props.maxHeight}
		>
			<ScrollView keyboardShouldPersistTaps="handled">
				<View style={styles.fieldRow}>
					<TextButton
						chrome={chrome}
						label={mode === 'suggest' ? words.suggestMode : words.editMode}
						disabled={pending || readonly || review.access !== 'write'}
						onPress={() => void run({ name: 'review.setMode', mode })}
					/>
					{item ? (
						<>
							<TextButton
								chrome={chrome}
								disabled={pending}
								label={words.previous}
								onPress={() => go(-1)}
							/>
							<Text style={{ color: colors.text }}>
								{pos + 1} / {items.length}
							</Text>
							<TextButton
								chrome={chrome}
								disabled={pending}
								label={words.next}
								onPress={() => go(1)}
							/>
						</>
					) : null}
				</View>
				{item ? (
					<View style={{ padding: chrome.tokens.spacing.md, gap: 8 }}>
						<Text style={{ color: colors.muted }}>{item.author?.name ?? item.author?.id}</Text>
						{item.deletedText ? (
							<Text style={{ color: colors.danger, textDecorationLine: 'line-through' }}>
								{item.deletedText}
							</Text>
						) : null}
						<Text style={{ color: colors.text }}>{item.content}</Text>
						<View style={styles.fieldRow}>
							<TextButton
								chrome={chrome}
								label={words.goTo}
								disabled={pending}
								onPress={() => go(0)}
							/>
							<TextButton
								chrome={chrome}
								label={words.reject}
								tone="danger"
								disabled={pending || !item.canReject}
								onPress={() => void run({ name: 'review.reject', id: item.id })}
							/>
							<TextButton
								chrome={chrome}
								label={words.accept}
								tone="accent"
								disabled={pending || !item.canAccept}
								onPress={() => void run({ name: 'review.accept', id: item.id })}
							/>
						</View>
					</View>
				) : (
					<Text style={[styles.group, { color: colors.muted }]}>{words.noSuggestions}</Text>
				)}
				{failed ? <Text style={{ color: colors.danger }}>{words.failed}</Text> : null}
			</ScrollView>
		</Sheet>
	);
};
export const NativeReviewSheet = (props: NativeReviewSheetProps) => (
	<Review key={useEpoch(props.bridge)} {...props} />
);

const Comments = (props: DiscussionProps) => {
	const chrome = useChrome(props);
	const { words, colors } = chrome;
	const { pending, failed, run } = useAction(props);
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const state = useEdytorState(props.bridge, (s) => s.comments);
	const range = useEdytorState(props.bridge, (s) => s.selection.kind === 'range');
	if (!state.available) return null;
	const thread = state.threads.find((t) => t.id === state.activeThreadId);
	const key = thread?.id ?? '';
	const body = drafts[key] ?? '';
	const setBody = (text: string) => setDrafts((prev) => ({ ...prev, [key]: text }));
	const send = () =>
		void run(
			thread
				? { name: 'comments.reply', threadId: thread.id, body }
				: { name: 'comments.add', body },
			() => setDrafts((prev) => (prev[key] === body ? { ...prev, [key]: '' } : prev))
		);
	return (
		<Sheet
			chrome={chrome}
			title={words.comments}
			onClose={props.onClose}
			testID={props.testID ?? 'edytor-comments-sheet'}
			maxHeight={props.maxHeight}
		>
			<ScrollView keyboardShouldPersistTaps="handled">
				{state.error ? (
					<TextButton
						chrome={chrome}
						label={words.retry}
						disabled={pending}
						onPress={() => void run({ name: 'comments.reload' })}
					/>
				) : null}
				{state.loading || !state.threads.length ? (
					<Text style={[styles.group, { color: colors.muted }]}>
						{state.loading ? words.loading : words.noComments}
					</Text>
				) : null}
				{state.threads.map((t) => (
					<View
						key={t.id}
						style={{
							padding: chrome.tokens.spacing.md,
							backgroundColor: t === thread ? colors.active : colors.surface
						}}
					>
						<Text style={{ color: colors.muted }}>
							{t.resolved ? '✓ ' : ''}
							{t.quote}
						</Text>
						{t.comments.map((c) => (
							<Text key={c.id} style={{ color: colors.text }}>
								<Text style={{ fontWeight: '600' }}>{c.author} </Text>
								{c.body}
							</Text>
						))}
						<View style={styles.fieldRow}>
							<TextButton
								chrome={chrome}
								label={words.goTo}
								disabled={pending}
								onPress={() => void run({ name: 'comments.select', threadId: t.id })}
							/>
							<TextButton
								chrome={chrome}
								label={t.resolved ? words.reopen : words.resolve}
								disabled={pending || !t.canResolve}
								onPress={() =>
									void run({ name: 'comments.resolve', threadId: t.id, resolved: !t.resolved })
								}
							/>
							<TextButton
								chrome={chrome}
								label={words.remove}
								tone="danger"
								disabled={pending || !t.canDelete}
								onPress={() => void run({ name: 'comments.remove', threadId: t.id })}
							/>
						</View>
					</View>
				))}
			</ScrollView>
			{state.canComment ? (
				<View>
					{thread ? (
						<TextButton
							chrome={chrome}
							label={words.newThread}
							onPress={() => void run({ name: 'comments.select', threadId: null })}
						/>
					) : null}
					<View style={styles.fieldRow}>
						<TextInput
							accessibilityLabel={words.commentBody}
							placeholder={words.commentBody}
							placeholderTextColor={colors.muted}
							style={[styles.field, { color: colors.text }]}
							value={body}
							onChangeText={setBody}
						/>
						<TextButton
							chrome={chrome}
							label={thread ? words.reply : words.addComment}
							tone="accent"
							disabled={pending || !body.trim() || !(thread ? thread.canReply : range)}
							onPress={send}
						/>
					</View>
				</View>
			) : null}
			{failed ? <Text style={{ color: colors.danger }}>{words.failed}</Text> : null}
		</Sheet>
	);
};
export const NativeCommentsSheet = (props: NativeCommentsSheetProps) => (
	<Comments key={useEpoch(props.bridge)} {...props} />
);
