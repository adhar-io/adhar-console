import { assertEquals } from 'jsr:@std/assert@^1';
import type { AppSummary, CommitTrace, EnvView, FlowApp, RunView, TraceStep } from './value-stream.ts';
import {
  boardCounts,
  boardCsv,
  boardEnvNames,
  boardRow,
  changeCounts,
  changesCsv,
  changeState,
  filterBoard,
  filterChanges,
  furthestEnv,
  railMove,
  resolveLookup,
  shortVersion,
  toCsv,
} from './flow-board.ts';

const SHA1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const D1 = `sha256:${'1'.repeat(64)}`;

const app = (name: string, project = 'shop'): FlowApp => ({ key: `${project}/${name}`, project, name, from: ['xr'], argoApps: [] });
const run = (o: Partial<RunView> = {}): RunView => ({ name: 'r1', namespace: 'adhar-system', state: 'succeeded', trigger: 'push', gate: 'passed', commit: SHA1, ...o });
const env = (name: string, health?: string, tag?: string): EnvView =>
  ({
    name,
    order: 0,
    guardrails: [],
    promotions: [],
    ...(health ? { argoApp: { status: { health: { status: health } } } } : {}),
    ...(tag ? { freight: { id: 'f', project: 'shop', images: [{ repoURL: 'r/shop/web', tag }], created: '' } } : {}),
  }) as unknown as EnvView;
const summary = (o: Partial<AppSummary> = {}): AppSummary => ({ furthest: 'prod', furthestLabel: 'in prod', health: 'healthy', ...o });
const row = (name: string, c: { envs?: EnvView[]; runs?: RunView[]; summary?: Partial<AppSummary> }) =>
  boardRow(app(name), { envs: c.envs ?? [], runs: c.runs ?? [], freight: [], summary: summary(c.summary) });

Deno.test('shortVersion shortens commit tags and leaves the rest', () => {
  assertEquals(shortVersion(SHA1), '1111111');
  assertEquals(shortVersion('v1.4.2'), 'v1.4.2');
  assertEquals(shortVersion(undefined), undefined);
});

Deno.test('board row: state and reason come from the build, the gate and environment health', () => {
  assertEquals(row('a', { runs: [run({ state: 'failed', reason: 'TaskRunFailed' })] }).reason, 'Build failed — TaskRunFailed');
  assertEquals(row('a', { runs: [run({ state: 'failed', reason: 'Failed' })] }).reason, 'Build failed');
  assertEquals(row('a', { runs: [run({ gate: 'awaiting' })] }).state, 'attention');
  assertEquals(row('a', { runs: [run({ gate: 'rejected' })] }).reason, 'Scan findings were rejected in review');
  const bad = row('a', { runs: [run()], envs: [env('dev', 'Healthy', SHA1), env('prod', 'Degraded', SHA1)] });
  assertEquals([bad.state, bad.reason], ['attention', 'Unhealthy in prod']);
  assertEquals(row('a', { runs: [run({ state: 'running' })] }).state, 'progress');
  assertEquals(row('a', { runs: [run()], envs: [env('dev', 'Progressing', SHA1)] }).reason, 'Rolling out in dev');
  assertEquals(row('a', { summary: { furthest: 'code', furthestLabel: 'code only' } }).state, 'idle');
  const behind = row('a', { runs: [run()], envs: [env('dev', 'Healthy', SHA1), env('prod')] });
  assertEquals([behind.state, behind.reason], ['clear', 'Not yet in prod']);
  assertEquals(row('a', { runs: [run()], envs: [env('dev', 'Healthy', SHA1), env('prod', 'Healthy', 'v2')] }).reason, '');
});

Deno.test('board row: each environment carries its status and a readable version', () => {
  const r = row('a', { envs: [env('dev', 'Healthy', SHA1), env('test', undefined, 'v2'), env('prod')] });
  assertEquals(r.envs, [
    { name: 'dev', tone: 'done', status: 'Healthy', version: '1111111' },
    { name: 'test', tone: 'none', status: 'Promoted', version: 'v2' },
    { name: 'prod', tone: 'none', status: 'Not deployed' },
  ]);
});

Deno.test('board filter: state, text over names / reasons / versions; attention first', () => {
  const rows = [
    row('zeta', { runs: [run()], envs: [env('dev', 'Healthy', 'v9')] }),
    row('alpha', { runs: [run({ state: 'failed' })] }),
    row('beta', { runs: [run({ state: 'running' })] }),
    row('idle', { summary: { furthest: 'nothing', furthestLabel: 'not started' } }),
  ];
  assertEquals(filterBoard(rows, {}).map((r) => r.name), ['alpha', 'beta', 'zeta', 'idle']);
  assertEquals(filterBoard(rows, { state: 'progress' }).map((r) => r.name), ['beta']);
  assertEquals(filterBoard(rows, { q: 'v9' }).map((r) => r.name), ['zeta']);
  assertEquals(filterBoard(rows, { q: 'build failed' }).map((r) => r.name), ['alpha']);
  assertEquals(filterBoard(rows, { q: 'shop zeta' }).map((r) => r.name), ['zeta']);
  assertEquals(boardCounts(rows), { all: 4, attention: 1, progress: 1, clear: 1, idle: 1 });
  assertEquals(boardEnvNames(rows), ['dev']);
});

const step = (id: string, tone: TraceStep['tone'], at?: string): TraceStep => ({ id, label: id, tone, ...(at ? { at } : {}) });
const trace = (o: Partial<CommitTrace>): CommitTrace => ({ sha: SHA1, short: '1111111', steps: [], reached: [], headline: '', kind: 'build', ...o });

Deno.test('change state: failed beats delivered beats in flight beats waiting', () => {
  assertEquals(changeState(trace({ steps: [step('build', 'failed')], reached: ['prod'] }), 'prod'), 'failed');
  assertEquals(changeState(trace({ steps: [step('scan', 'blocked')] }), 'prod'), 'failed');
  assertEquals(changeState(trace({ reached: ['dev', 'prod'] }), 'prod'), 'delivered');
  assertEquals(changeState(trace({ reached: ['dev'] }), 'prod'), 'inflight');
  assertEquals(changeState(trace({ steps: [step('build', 'running')] }), 'prod'), 'inflight');
  assertEquals(changeState(trace({ run: run() }), 'prod'), 'inflight');
  assertEquals(changeState(trace({}), 'prod'), 'waiting');
  assertEquals(changeState(trace({ reached: ['dev'] }), undefined), 'inflight');
  assertEquals(furthestEnv(trace({ reached: ['dev', 'test'] }), ['dev', 'test', 'prod']), 'test');
  assertEquals(furthestEnv(trace({}), ['dev']), undefined);
});

Deno.test('changes filter and counts', () => {
  const ts = [
    trace({ sha: SHA1, subject: 'Fix checkout', author: 'ana', reached: ['dev', 'prod'] }),
    trace({ sha: SHA2, subject: 'Scale web', author: 'ben', kind: 'config' }),
  ];
  assertEquals(filterChanges(ts, { state: 'delivered' }, 'prod').map((t) => t.sha), [SHA1]);
  assertEquals(filterChanges(ts, { q: 'ben' }, 'prod').map((t) => t.sha), [SHA2]);
  assertEquals(filterChanges(ts, { q: '2222222' }, 'prod').map((t) => t.sha), [SHA2]);
  assertEquals(filterChanges(ts, { q: 'config' }, 'prod').map((t) => t.sha), [SHA2]);
  assertEquals(changeCounts(ts, 'prod'), { all: 2, delivered: 1, inflight: 0, failed: 0, waiting: 1 });
});

Deno.test('lookup: SHA, pull request, digest, tag and full image reference', () => {
  const i = {
    commits: [{ sha: SHA1 }],
    pulls: [{ number: 12, title: 'x', head: { ref: 'feat', sha: SHA2 } }, { number: 13, title: 'y', head: { ref: 'f2' } }],
    runs: [{ commit: SHA1, image: 'harbor.local/shop/web:v1.4.2', digest: D1 }],
    artifacts: [{ digest: D1, tags: [{ name: 'v1.4.2' }, { name: 'stable' }] }, { digest: 'sha256:' + '9'.repeat(64), tags: [{ name: 'orphan' }] }],
  } as unknown as Parameters<typeof resolveLookup>[1];
  assertEquals(resolveLookup(' 1111111 ', i), { sha: SHA1, via: 'commit' });
  assertEquals(resolveLookup('abcdef1', i), { sha: 'abcdef1', via: 'commit' });
  assertEquals(resolveLookup('#12', i), { sha: SHA2, via: 'pull request #12' });
  assertEquals(resolveLookup('PR 12', i), { sha: SHA2, via: 'pull request #12' });
  assertEquals('error' in resolveLookup('#13', i), true);
  assertEquals('error' in resolveLookup('#99', i), true);
  assertEquals(resolveLookup(D1, i), { sha: SHA1, via: 'the build that produced this digest' });
  assertEquals(resolveLookup(`harbor.local/shop/web@${D1}`, i), { sha: SHA1, via: 'the build that produced this digest' });
  assertEquals(resolveLookup('v1.4.2', i), { sha: SHA1, via: 'the build that pushed tag v1.4.2' });
  assertEquals(resolveLookup('harbor.local:5000/shop/web:v1.4.2', i), { sha: SHA1, via: 'the build that pushed tag v1.4.2' });
  assertEquals(resolveLookup('stable', i), { sha: SHA1, via: 'the build behind tag stable' });
  assertEquals('error' in resolveLookup('orphan', i), true);
  assertEquals('error' in resolveLookup('nope', i), true);
  assertEquals('error' in resolveLookup('  ', i), true);
});

Deno.test('rail keys move within bounds', () => {
  assertEquals(railMove('ArrowRight', 0, 3), 1);
  assertEquals(railMove('ArrowRight', 2, 3), 2);
  assertEquals(railMove('ArrowLeft', 0, 3), 0);
  assertEquals(railMove('End', 0, 3), 2);
  assertEquals(railMove('Home', 2, 3), 0);
  assertEquals(railMove('a', 1, 3), undefined);
  assertEquals(railMove('End', 0, 0), undefined);
});

Deno.test('CSV: quoting, formula guard, board and changes exports', () => {
  assertEquals(toCsv([['a,b', '=1+1'], ['say "hi"', null]]), '\uFEFF"a,b",\'=1+1\r\n"say ""hi""",');
  const b = boardCsv([row('web', { runs: [run()], envs: [env('dev', 'Healthy', SHA1)] })]).split('\r\n');
  assertEquals(b[0].endsWith('dev status,dev version'), true);
  assertEquals(b[1].startsWith('web,shop,Clear,healthy,in prod,'), true);
  assertEquals(b[1].endsWith('Healthy,1111111'), true);
  const c = changesCsv([trace({ subject: 'Fix', reached: ['dev'], steps: [step('env:dev', 'done', '2026-01-01T00:00:00Z')] })], ['dev', 'prod']).split('\r\n');
  assertEquals(c[0].includes('Reached dev at,Reached prod at'), true);
  assertEquals(c[1].includes('In flight'), true);
  assertEquals(c[1].includes('2026-01-01T00:00:00Z'), true);
});
