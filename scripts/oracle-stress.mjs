// The PR corpus runs in the regular oracles and DOM lanes. This runner
// expands those same properties in bounded batches, logging exact replays.
import { execFileSync } from 'node:child_process';
const [profile, base = '0'] = process.argv.slice(2);
const start = Number(base);
if (!['nightly', 'weekly'].includes(profile) || !Number.isSafeInteger(start))
	throw Error('Usage: node scripts/oracle-stress.mjs nightly|weekly [first-seed]');
const weekly = profile === 'weekly';
function run(args, vars = {}) {
	const [bin, ...rest] = args.split(' ');
	console.log('$', ...Object.entries(vars).map(([k, v]) => k + '=' + v), args);
	execFileSync(bin, rest, { env: { ...process.env, ...vars }, stdio: 'inherit' });
}
const batch = weekly ? 32 : 256;
for (let i = 0; i < (weekly ? 128 : 2048); i += batch) {
	run('pnpm test:oracles hardening.oracle.test.ts -t partitioned', {
		EDYTOR_ORACLE_SEED: start + i,
		EDYTOR_ORACLE_CASES: batch,
		EDYTOR_ORACLE_STEPS: weekly ? 640 : 240
	});
}
run('pnpm test:oracles tables-collab', { ORACLE_SEED: start });
run('pnpm test:dom ime-hardening reliability-collab', { EDYTOR_IME_RUNS: weekly ? 512 : 128 });
if (weekly) {
	run('pnpm test:oracles storage-hardening endurance', {
		EDYTOR_STORAGE_ROUNDS: 64,
		EDYTOR_ENDURANCE_STEPS: 10000
	});
	run('pnpm package');
	run('node --expose-gc bench/reliability.mjs');
	run('node bench/reliability-storage.mjs');
}
