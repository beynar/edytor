import { callEach, getOr } from '../utils.js';

type Listeners = { on?(e: string, f: () => void): void; off?(e: string, f: () => void): void };
export type PageEvents = {
	addEventListener?(e: string, f: (event: { persisted?: boolean }) => void): void;
	removeEventListener?(e: string, f: (event: { persisted?: boolean }) => void): void;
};
/** When a subscriber of {@link onPageLeave} runs: a session's last writes, then the transports. */
export type PageLeavePhase = 'write' | 'transport';
type Departure = { leaving: Record<PageLeavePhase, Set<() => void>>; uninstall: () => void };

const departures = new WeakMap<object, Departure>();
const leave = (d: Departure) => {
	for (const phase of ['write', 'transport'] as const)
		callEach(`[edytor] page leave (${phase})`, [...d.leaving[phase]]);
};

/**
 * Be told when the page leaves for good: a `pagehide` of a page the
 * back/forward cache keeps nothing of, or in Node, the process's `exit`.
 */
export const onPageLeave = (fn: () => void, phase: PageLeavePhase): (() => void) => {
	const page = globalThis as PageEvents;
	const proc = (globalThis as { process?: Listeners }).process ?? {};
	const key: object = page.addEventListener ?? proc;
	const own = getOr(departures, key, () => {
		const created: Departure = {
			leaving: { write: new Set(), transport: new Set() },
			uninstall: () => {}
		};
		if (page.addEventListener) {
			const hide = (e: { persisted?: boolean }) => void (e.persisted || leave(created));
			const remove = page.removeEventListener;
			page.addEventListener('pagehide', hide);
			created.uninstall = () => remove?.call(page, 'pagehide', hide);
		} else {
			const exit = () => leave(created);
			proc.on?.('exit', exit);
			created.uninstall = () => proc.off?.('exit', exit);
		}
		return created;
	});
	own.leaving[phase].add(fn);
	return () => {
		own.leaving[phase].delete(fn);
		if (own.leaving.write.size + own.leaving.transport.size === 0 && departures.get(key) === own) {
			own.uninstall();
			departures.delete(key);
		}
	};
};
