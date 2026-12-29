import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from '../scripts/build.mjs';
import { run, runTree } from '../core/process.js';
import { install } from '../scripts/install.mjs';
import { createRequire } from 'node:module';
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (ok, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (ok()) return true; return ok(); };

// git worktree add 아래 reset --hard처럼 자식이 띄운 오래 걸리는 손자 프로세스를 흉내 낸다.
// Windows에서 Node 손자는 자식의 job object와 함께 끝나므로 git처럼 job을 벗어나게(detached) 띄운다.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-launcher-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'grandchild.pid'), script = join(dir, 'adapter.mjs');
  writeFileSync(script, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
if (process.argv[2] === 'quick') { process.stdout.write('{"ok":true}'); process.exit(0); }
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); setInterval(() => {}, 1000);`);
  return { dir, pidFile, script };
}

test('publisher-command는 세 저장소의 show를 읽고 v2 게시 대기 업무에서만 Luna 실행 인자를 돌려준다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-publisher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'show.mjs'), data = join(dir, 'task.json'), file = join(dir, 'harness-binding.json');
  writeFileSync(script, `import {readFileSync} from 'node:fs';
const task = JSON.parse(readFileSync(process.argv[2]));
if (process.argv.slice(3).join(' ') !== 'show ' + task.id) process.exit(7);
console.log(JSON.stringify(task));`);
  const built = build();
  const flow = { version: 2, phase: 'publish', authorization: 'PR까지', verification: { verdict: 'PASS' } };
  for (const [project, id] of [['smart-workspace', 'SW-0119'], ['vms-design-platform', 'VDP-053'], ['vp', 'VP-TASK-028']]) {
    writeFileSync(file, JSON.stringify({ version: 1, release: built.release, manifestHash: built.manifestHash, project, command: [process.execPath, script, data], cwd: dir }));
    const task = { id, project, worktree: dir, state: 'QA', x_flow: flow };
    writeFileSync(data, JSON.stringify(task));
    const args = [join(built.release, 'bin/harness.mjs'), '--binding', file, 'publisher-command'];
    const result = run(process.execPath, [...args, id]);
    assert.equal(result.code, 0, result.stderr);
    const spec = JSON.parse(result.stdout);
    assert.deepEqual([spec.id, spec.worktree, spec.releaseHash], [id, dir, built.manifestHash]);
    assert.deepEqual(spec.argv.slice(0, 6), ['codex', '--no-daemon', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="medium"']);
    assert.deepEqual(JSON.parse(readFileSync(data)), task);
    if (project !== 'vp') continue;
    for (const patch of [{ x_flow: null }, { x_flow: { ...flow, phase: 'ci' } },
      { x_flow: { ...flow, verification: { verdict: 'FAIL' } } }, { state: 'DONE' }, { project: 'other' }]) {
      writeFileSync(data, JSON.stringify({ ...task, ...patch }));
      const rejected = run(process.execPath, [...args, id]);
      assert.equal(rejected.code, 2); assert.equal(rejected.stdout, '');
    }
    assert.equal(run(process.execPath, [...args, 'UNKNOWN-98']).code, 7);
  }
});

test('시간 한도를 넘기면 자식이 띄운 손자 프로세스까지 끝내고 124로 알린다', async (t) => {
  const f = fixture(t);
  const r = await runTree(process.execPath, [f.script], { timeout: 1500 });
  assert.equal(r.code, 124); assert.match(r.stderr, /하위 프로세스까지 종료/);
  const pid = Number(readFileSync(f.pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* 종료됨 */ } });
  assert.ok(await until(() => !alive(pid)), `손자 프로세스 ${pid}가 남았다`);
  const ok = await runTree(process.execPath, [f.script, 'quick'], { timeout: 10000 });
  assert.deepEqual([ok.code, ok.stdout], [0, '{"ok":true}']);
  assert.equal((await runTree(join(f.dir, 'missing.exe'), [], { timeout: 1000 })).code, 127);
  assert.equal((await runTree(process.execPath, [f.script, 'quick'], { timeout: 2147483648 })).code, 127);
});

test('설치 계획의 연결 timeout을 binding에 쓰고 런처가 그 한도로 실행한다', async (t) => {
  const f = fixture(t), state = join(f.dir, 'state'), file = join(state, 'harness-binding.json');
  const plan = { store: join(f.dir, 'store'), modPath: join(f.dir, 'mods', 'harness'),
    bindings: [{ project: 'fixture', file, cwd: f.dir, command: [process.execPath, f.script], timeout: 1500 }] };
  for (const timeout of [-1, 0, 1.5, 2147483648]) assert.throws(() => install({ ...plan, bindings: [{ ...plan.bindings[0], timeout }] }, { check: () => {} }), /timeout/);
  assert.equal(existsSync(file), false);
  const done = install(plan, { check: () => {} });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).timeout, 1500);
  const started = Date.now();
  const r = run(process.execPath, [join(done.release, 'bin/harness.mjs'), '--binding', file, 'dispatch'], { timeout: 60000, env: { ...process.env, HERDR_PREPARATION_DIR: join(f.dir, 'prepare'), HERDR_METRICS_DIR: join(f.dir, 'metrics') } });
  assert.equal(r.code, 124, r.stderr); assert.ok(Date.now() - started < 30000);
  const metric = JSON.parse(readFileSync(join(f.dir, 'metrics', 'preparation.jsonl'), 'utf8'));
  assert.deepEqual([metric.project, metric.command, metric.acquired, metric.exit], ['fixture', 'dispatch', true, 124]);
  const pid = Number(readFileSync(f.pidFile, 'utf8'));
  assert.ok(await until(() => !alive(pid)), `손자 프로세스 ${pid}가 남았다`);
  assert.equal(run(process.execPath, [join(done.release, 'bin/harness.mjs'), '--binding', file, 'quick']).stdout, '{"ok":true}');
});

test('stage-settings: 공통 launcher로 show → set → reset을 실행하고 설치 release는 store의 같은 파일을 읽는다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-stage-launcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 위임 횟수를 세는 가짜 프로젝트 CLI. stage-settings는 프로젝트 CLI로 넘기지 않는다.
  const script = join(dir, 'adapter.mjs'), count = join(dir, 'count.txt');
  writeFileSync(script, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(count)}, 'x'); console.log('{}');`);
  const plan = { store: join(dir, 'store'), modPath: join(dir, 'mods', 'harness'),
    bindings: [{ project: 'fixture', file: join(dir, 'state', 'harness-binding.json'), cwd: dir, command: [process.execPath, script] }] };
  const done = install(plan, { check: () => {} });
  const env = { ...process.env }; delete env.HERDR_STAGE_SETTINGS;
  const cli = (...args) => run(process.execPath, [join(done.release, 'bin/harness.mjs'), '--binding', plan.bindings[0].file, 'stage-settings', ...args], { env });
  const file = join(plan.store, 'stage-settings.json');
  const shown = cli('show');
  assert.equal(shown.code, 0, shown.stderr);
  assert.deepEqual([JSON.parse(shown.stdout).path, JSON.parse(shown.stdout).exists], [file, false]);
  assert.equal(existsSync(file), false);
  const set = cli('set', 'implement', '--cli', 'codex', '--model', 'gpt-6.2-sol');
  assert.equal(set.code, 0, set.stderr);
  const out = JSON.parse(set.stdout);
  assert.deepEqual([out.path, out.before, out.after, out.applied.before.cli, out.applied.after.cli], [file, {}, { cli: 'codex', model: 'gpt-6.2-sol' }, 'claude', 'codex']);
  assert.match(out.note, /다음 위임부터/);
  for (const fast of ['off', 'on']) {
    const r = cli('set', 'qa', '--fast', fast);
    assert.equal(r.code, 0, r.stderr); assert.equal(JSON.parse(r.stdout).applied.after.fast, fast === 'on');
  }
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { implement: { cli: 'codex', model: 'gpt-6.2-sol' }, qa: { fast: true } });
  // 설치 release의 정책 조회도 store의 같은 파일을 읽는다.
  const { resolve: resolveRole } = createRequire(import.meta.url)(join(done.release, 'core/execution-policy.cjs'));
  const saved = process.env.HERDR_STAGE_SETTINGS; delete process.env.HERDR_STAGE_SETTINGS;
  try {
    const role = resolveRole({ roles: Object.fromEntries(['research', 'architect', 'implement', 'qa'].map((s) => [s, {}])) }, {}, 'implement');
    assert.deepEqual([role.cli, role.model, role.policy.stage_settings.path], ['codex', 'gpt-6.2-sol', file]);
  } finally { if (saved !== undefined) process.env.HERDR_STAGE_SETTINGS = saved; }
  // 잘못된 인자·검증 실패는 2로 끝나고 파일을 바꾸지 않는다.
  const before = readFileSync(file);
  for (const args of [['set', 'implement', '--cli', 'claude'], ['set', 'qa', '--fast', 'maybe'], ['set', 'typo', '--effort', 'low'], ['set', 'qa', '--speed', 'x'],
    ['set', 'qa', '--effort', 'huge'], ['set', 'qa', '--model', 'claude-opus-5-5'], ['unknown'], ['reset', 'qa', 'extra']]) {
    const r = cli(...args);
    assert.equal(r.code, 2, args.join(' ')); assert.notEqual(r.stderr, '');
  }
  assert.deepEqual(readFileSync(file), before);
  const resetOne = JSON.parse(cli('reset', 'implement').stdout);
  assert.deepEqual([resetOne.before, resetOne.after, resetOne.applied.after.cli], [{ cli: 'codex', model: 'gpt-6.2-sol' }, {}, 'claude']);
  writeFileSync(file, '{"qa":{"speed":1}}');
  const broken = cli('show');
  assert.equal(broken.code, 2); assert.match(JSON.parse(broken.stdout).error, /speed/);
  const resetAll = cli('reset');
  assert.equal(resetAll.code, 0, resetAll.stderr);
  assert.deepEqual(JSON.parse(resetAll.stdout).after, {});
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
  assert.equal(existsSync(count), false);
  // 사용자 파일은 release manifest에 들어가지 않는다.
  assert.equal(Object.keys(JSON.parse(readFileSync(join(done.release, 'manifest.json'), 'utf8')).files).some((f) => f.includes('stage-settings.json')), false);
  assert.ok(existsSync(join(done.release, 'core/stage-settings.cjs')));
});

test('공통 QA 시작 조건: 네 저장소 형식에서 겹침·차례를 가르고 next --go도 QA를 하나씩만 띄운다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-qa-gate-')), remote = join(dir, 'remote.git'), cwd = join(dir, 'repo');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => { const r = run('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args]); assert.equal(r.code, 0, r.stderr); return r.stdout.trim(); };
  run('git', ['init', '-q', '--bare', remote]); run('git', ['init', '-q', '-b', 'main', cwd]);
  const commit = (name, text) => { writeFileSync(join(cwd, name), text); git('add', '-A'); git('commit', '-q', '-m', name); return git('rev-parse', 'HEAD'); };
  const base = commit('a.txt', '1');
  git('remote', 'add', 'origin', remote); git('branch', 'develop'); commit('hit.txt', '1'); git('push', '-q', 'origin', 'main', 'develop');
  const file = join(dir, 'harness-binding.json'), ledger = join(dir, 'ledger.json'), config = join(dir, 'config.json'), script = join(dir, 'adapter.mjs'), log = join(dir, 'calls');
  // dispatch는 실행 중으로, requalify는 구현 대기로 대장을 바꾸는 최소 adapter다.
  writeFileSync(script, `import {readFileSync,writeFileSync,appendFileSync} from 'node:fs'; const [,,c,id,s]=process.argv; appendFileSync(${JSON.stringify(log)},[c,id,s].filter(Boolean).join(' ')+'\\n');
const f=${JSON.stringify(ledger)},l=JSON.parse(readFileSync(f)),t=l.tasks[id]; if(c==='dispatch'){t.current={stage:t.pending,run:0};t.pending=null}else if(c==='requalify'){t.pending='implement'} writeFileSync(f,JSON.stringify(l)); console.log('{}');`);
  const built = build();
  writeFileSync(file, JSON.stringify({ version: 1, release: built.release, manifestHash: built.manifestHash, project: 'fixture', command: [process.execPath, script], cwd, adapterConfig: config }));
  const task = (id, over) => ({ id, state: 'QA', pending: 'qa', current: null, awaiting: null, runs: [], priority: 0, base, x_flow: { version: 2, phase: 'work' }, candidate: { paths: [{ path: 'free.txt', status: 'M' }] }, ...over });
  const env = { ...process.env, HERDR_HEAVY_DIR: join(dir, 'heavy'), HERDR_PREPARATION_DIR: join(dir, 'prep') };
  const go = (tasks, settings, args, extra = {}) => {
    writeFileSync(ledger, JSON.stringify({ tasks: Object.fromEntries(tasks.map(v => [v.id, v])) })); writeFileSync(config, JSON.stringify(settings)); writeFileSync(log, '');
    const r = run(process.execPath, [join(built.release, 'bin/harness.mjs'), '--binding', file, ...args], { env: { ...env, ...extra } });
    return { ...r, calls: readFileSync(log, 'utf8').trim() };
  };
  const on = { qa_start: { requalify: true } }, one = ['dispatch', 'T-1', 'qa'];
  assert.equal(go([task('T-1')], on, one).calls, 'dispatch T-1 qa');
  const shapes = [
    ['SW·VDP', { candidate: { x_base: base, paths: [{ path: 'hit.txt', status: 'M' }] } }, on],
    ['VP', { candidate: { paths: ['hit.txt'] }, x_vp_candidate: { base, entries: [{ path: 'hit.txt', status: 'M' }] } }, on],
  ];
  for (const [name, over, settings] of shapes) {
    const r = go([task('T-1', over)], settings, one);
    assert.deepEqual([r.code, r.calls], [2, 'requalify T-1 --evidence'], name); assert.match(r.stderr, /QA 재구현 전환: .*hit\.txt/);
  }
  // 되돌리기를 선언하지 않은 저장소는 경고만 하고, ket은 하위 폴더 경로와 develop으로 판정한다.
  const warned = go([task('T-1', shapes[0][1])], {}, one); assert.deepEqual([warned.code, warned.calls], [0, 'dispatch T-1 qa']); assert.match(warned.stderr, /경고: .*hit\.txt/);
  assert.equal(go([task('T-1', shapes[0][1])], { ...on, project: { base: 'develop' } }, one).calls, 'dispatch T-1 qa');
  assert.equal(go([task('T-1', shapes[0][1])], { ...on, project: { subdir: 'sub' } }, one).calls, 'dispatch T-1 qa');
  const busy = task('T-2', { pending: null, current: { stage: 'qa', run: 0 } });
  const wait = go([task('T-1'), busy], on, one); assert.deepEqual([wait.code, wait.calls], [2, '']); assert.match(wait.stderr, /QA 차례 대기: 실행 중인 QA: T-2/);
  assert.equal(go([task('T-1'), busy], on, one, { HERDR_QA_GATE: 'off' }).calls, 'dispatch T-1 qa');
  assert.equal(go([task('T-1', { state: 'READY_TO_IMPLEMENT', pending: 'implement' }), busy], on, ['dispatch', 'T-1', 'implement']).calls, 'dispatch T-1 implement');
  const next = go([task('T-1'), task('T-2', { priority: 5 }), task('T-3', { state: 'QUEUED', pending: 'research' })], on, ['next', '--go']);
  assert.equal(next.code, 0, next.stderr); assert.equal(next.calls, 'dispatch T-2 qa\ndispatch T-3 research');
  assert.deepEqual(JSON.parse(next.stdout).waiting.map(w => w.id), ['T-1']);
});
