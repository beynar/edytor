import type { PageLoad } from './$types';

export const ssr = true;

export const load: PageLoad = ({ url }) => ({
	ssrEnabled: url.searchParams.get('ssr') !== '0'
});
