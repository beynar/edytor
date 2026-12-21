declare module 'node:fs' {
	export function mkdtempSync(prefix: string): string;
	export function readFileSync(path: string, encoding: 'utf8'): string;
	export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
	export function writeFileSync(path: string, data: string): void;
}
declare module 'node:os' {
	export function tmpdir(): string;
}
declare module 'node:path' {
	const path: {
		dirname(p: string): string;
		join(...paths: string[]): string;
		resolve(...paths: string[]): string;
	};
	export default path;
}
declare module 'node:url' {
	export function fileURLToPath(url: string): string;
}
declare module 'node:buffer' {
	export const Buffer: { from(bytes: Uint8Array): Uint8Array };
}
