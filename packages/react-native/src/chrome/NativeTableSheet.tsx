/**
 * `<NativeTableSheet>`: the row, column and cell actions of the table around
 * the selection, or "insert a table" when there is none.
 *
 * Which row and column the caret is in, and whether the selected cells merge or
 * split, is the surface's answer; each tile names one table command.
 */
import { ScrollView, Text, View } from 'react-native';
import { useEdytorTable } from '../hooks.js';
import { useChrome, type ChromeProps } from './palette.js';
import { Sheet, styles, TextButton } from './parts.js';

export type NativeTableSheetProps = ChromeProps & {
	readonly onClose: () => void;
	readonly maxHeight?: number;
	/** The size of an inserted table. Default 3 × 3. */
	readonly insertSize?: { readonly rows: number; readonly cols: number };
	readonly testID?: string;
};

export const NativeTableSheet = (props: NativeTableSheetProps) => {
	const chrome = useChrome(props);
	const table = useEdytorTable(props.bridge);
	const { colors, words } = chrome;
	const tile = (
		id: string,
		label: string,
		onPress: () => void,
		options: { disabled?: boolean; danger?: boolean } = {}
	) => (
		<TextButton
			key={id}
			chrome={chrome}
			tile
			label={label}
			onPress={onPress}
			disabled={!!options.disabled}
			tone={options.danger ? 'danger' : 'default'}
			testID={`edytor-table-${id}`}
		/>
	);
	return (
		<Sheet
			chrome={chrome}
			title={
				table.active
					? `${words.table} · ${table.rowIndex + 1}/${table.rows} × ${table.colIndex + 1}/${table.cols}`
					: words.table
			}
			onClose={props.onClose}
			testID={props.testID ?? 'edytor-table-sheet'}
			{...(props.maxHeight !== undefined ? { maxHeight: props.maxHeight } : {})}
		>
			<ScrollView keyboardShouldPersistTaps="always">
				{table.active ? (
					<View
						style={[
							styles.grid,
							{ padding: chrome.tokens.spacing.sm, gap: chrome.tokens.spacing.sm },
							chrome.styles.grid
						]}
					>
						{tile('row-above', words.rowAbove, () => table.addRow('above'))}
						{tile('row-below', words.rowBelow, () => table.addRow('below'))}
						{tile('column-left', words.columnLeft, () => table.addColumn('left'))}
						{tile('column-right', words.columnRight, () => table.addColumn('right'))}
						{tile('row-up', words.moveRowUp, () => table.moveRow(-1), {
							disabled: table.rowIndex <= 0
						})}
						{tile('row-down', words.moveRowDown, () => table.moveRow(1), {
							disabled: table.rowIndex >= table.rows - 1
						})}
						{tile('column-before', words.moveColumnLeft, () => table.moveColumn(-1), {
							disabled: table.colIndex <= 0
						})}
						{tile('column-after', words.moveColumnRight, () => table.moveColumn(1), {
							disabled: table.colIndex >= table.cols - 1
						})}
						{tile('merge', words.mergeCells, table.merge, { disabled: !table.canMerge })}
						{tile('split', words.splitCell, table.split, { disabled: !table.canSplit })}
						{tile('delete-row', words.deleteRow, table.deleteRow, { danger: true })}
						{tile('delete-column', words.deleteColumn, table.deleteColumn, { danger: true })}
					</View>
				) : (
					<View
						style={[
							styles.grid,
							{ padding: chrome.tokens.spacing.sm, gap: chrome.tokens.spacing.sm },
							chrome.styles.grid
						]}
					>
						{tile('insert', words.insertTable, () => {
							table.insert(props.insertSize?.rows, props.insertSize?.cols);
							props.onClose();
						})}
					</View>
				)}
				{table.active ? null : (
					<Text style={[styles.empty, { color: colors.muted }, chrome.styles.empty]}>
						{`${props.insertSize?.rows ?? 3} × ${props.insertSize?.cols ?? 3}`}
					</Text>
				)}
			</ScrollView>
		</Sheet>
	);
};
