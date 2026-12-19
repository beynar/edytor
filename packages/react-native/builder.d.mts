export type SurfaceBuildMeta = {
	readonly mode: 'core' | 'full';
	readonly edytor: string;
	readonly bytes: number;
	readonly gzipBytes: number;
	readonly scriptBytes: number;
	readonly styleBytes: number;
};

export type BuildCustomSurfaceOptions = {
	/** Entry module importing `@edytor/react-native/surface` and calling `bootSurface({ ... })`. */
	readonly entry: string;
	readonly mode?: 'core' | 'full';
	/** Optional extra CSS file path or raw CSS string inlined into the surface `<style>`. */
	readonly css?: string;
	/** Optional output `.ts` file path to write `export const <exportName>` + `<exportName>_META`. */
	readonly outFile?: string;
	/** Exported constant name when `outFile` is given. Default `SURFACE_HTML`. */
	readonly exportName?: string;
	/** Working directory for resolving `entry`, `css`, and `outFile`. Default `process.cwd()`. */
	readonly cwd?: string;
	/** Optional path to `edytor`'s built `dist/` directory. */
	readonly edytorDist?: string;
	/** Optional custom Content-Security-Policy header value. */
	readonly csp?: string;
	readonly version?: string;
};

export declare const DEFAULT_SURFACE_CSP: string;

export declare function buildCustomSurface(
	options: BuildCustomSurfaceOptions
): Promise<{ readonly html: string; readonly meta: SurfaceBuildMeta }>;
