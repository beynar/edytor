/**
 * The surface's end of the bridge.
 *
 * Outgoing messages collect and leave once per animation frame, as one
 * `postMessage`. The few that the host waits on (`surface.ready`,
 * `surface.hydrated`, `surface.ack`, `surface.error`, every `intent.*`) leave at
 * once, and take the collected ones with them so order is kept. Incoming frames
 * arrive through `window.__edytorRecv`, which the host calls by injection.
 */
import {
	envelope,
	isUrgent,
	parseHostEnvelope,
	type HostToSurfaceMessage,
	type SurfaceToHostMessage
} from '@edytor/react-native/protocol';

export type SurfaceBridge = {
	post(message: SurfaceToHostMessage): void;
	/** Ask for a frame's flush without posting (a collector has something to add). */
	schedule(): void;
	/** Send what is collected now. */
	flush(): void;
	/** Runs before each flush: a collector posts what it gathered since the last one. */
	beforeFlush(fn: () => void): () => void;
	/** The session every later frame is stamped with. */
	setEpoch(epoch: number, docKey: string): void;
	readonly epoch: number;
};

/**
 * A frame's fallback delay. A WebView that is not on screen (the prewarmer, a
 * tab behind another) gets no animation frames, and its messages must still
 * leave.
 */
const FRAME_FALLBACK_MS = 80;

export const createSurfaceBridge = (
	onMessage: (message: HostToSurfaceMessage) => void
): SurfaceBridge => {
	let outbox: SurfaceToHostMessage[] = [];
	let epoch = 0;
	let key: string | undefined;
	let frame = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let flushing = false;
	const collectors = new Set<() => void>();

	const flush = () => {
		if (flushing) return;
		if (frame) cancelAnimationFrame(frame);
		if (timer !== undefined) clearTimeout(timer);
		frame = 0;
		timer = undefined;
		flushing = true;
		try {
			for (const collect of [...collectors]) collect();
		} finally {
			flushing = false;
		}
		if (!outbox.length) return;
		const frameOut = JSON.stringify(envelope(outbox, epoch, key));
		outbox = [];
		window.ReactNativeWebView?.postMessage(frameOut);
	};

	const schedule = () => {
		if (flushing || frame || timer !== undefined) return;
		frame = requestAnimationFrame(flush);
		timer = setTimeout(flush, FRAME_FALLBACK_MS);
	};

	const post = (message: SurfaceToHostMessage) => {
		outbox.push(message);
		if (flushing) return;
		if (isUrgent(message.type)) flush();
		else schedule();
	};

	const fail = (error: unknown) =>
		post({
			type: 'surface.error',
			message: error instanceof Error ? error.message : String(error),
			...(error instanceof Error && error.stack ? { stack: error.stack } : {})
		});

	window.__edytorRecv = (raw) => {
		const frameIn = parseHostEnvelope(raw);
		if (!frameIn) return fail(new Error('Unreadable bridge frame'));
		for (const message of frameIn.msgs) {
			// A delayed injection must never act on the next document.
			if (message.type === 'host.init' || message.type === 'host.reset') {
				if (
					message.epoch <= epoch ||
					frameIn.epoch !== message.epoch ||
					(frameIn.docKey !== undefined && frameIn.docKey !== message.docKey)
				)
					continue;
			} else if (
				frameIn.epoch !== epoch ||
				(frameIn.docKey !== undefined && frameIn.docKey !== key)
			)
				continue;
			try {
				onMessage(message);
			} catch (error) {
				fail(error);
			}
		}
	};

	window.addEventListener('error', (event) => fail(event.error ?? event.message));
	window.addEventListener('unhandledrejection', (event) => fail(event.reason));
	// A page going to the background sends what it holds: it may never get another frame.
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden') flush();
	});

	return {
		post,
		schedule,
		flush,
		beforeFlush: (fn) => (collectors.add(fn), () => void collectors.delete(fn)),
		setEpoch: (next, docKey) => {
			key = docKey;
			epoch = next;
		},
		get epoch() {
			return epoch;
		}
	};
};
