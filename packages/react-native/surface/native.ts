import type {
	HostToSurfaceMessage,
	NativeRequest,
	SurfaceToHostMessage
} from '@edytor/react-native/protocol';

/** The surface may ask the host for work, but only the requesting mount may use the result. */
export const nativeActions = (
	post: (message: SurfaceToHostMessage) => void,
	session: AbortSignal
) => {
	let next = 0;
	type Answer = Extract<HostToSurfaceMessage, { type: 'host.result' }>;
	const pending = new Map<number, (answer: Answer) => void>();
	return {
		request<T>(
			action: NativeRequest,
			signal = session,
			progress?: (fraction: number) => void,
			reqId?: number
		): Promise<T> {
			return new Promise((resolve, reject) => {
				const id = ++next;
				const remove = () => {
					pending.delete(id);
					signal.removeEventListener('abort', cancel);
					session.removeEventListener('abort', cancel);
				};
				const cancel = () => {
					remove();
					post({ type: 'intent.abort', id });
					reject(new Error('Cancelled'));
				};
				if (signal.aborted || session.aborted) return cancel();
				signal.addEventListener('abort', cancel);
				if (signal !== session) session.addEventListener('abort', cancel);
				pending.set(id, (answer) => {
					if (answer.progress !== undefined) return progress?.(answer.progress);
					remove();
					if (answer.error !== undefined) reject(new Error(answer.error));
					else resolve(answer.value as T);
				});
				post({
					type: 'intent.native',
					id,
					action,
					...(reqId !== undefined ? { reqId } : {})
				});
			});
		},
		receive(message: Answer) {
			pending.get(message.id)?.(message);
		}
	};
};
export type NativeActions = ReturnType<typeof nativeActions>;

/** The revision alone cannot attribute a commit to an asynchronous command. */
export class CommandResult<T> {
	constructor(
		readonly result: T,
		readonly committed: boolean
	) {}
}

/** Explicit commit receipt for asynchronous or external-store surface commands. */
export const commandResult = <T>(result: T, committed: boolean): CommandResult<T> =>
	new CommandResult(result, committed);
