import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import retention from '../core/ledger-retention.cjs';
import adapter from '../adapters/runtime.cjs';
import { build } from '../scripts/build.mjs';

const project = 'demo', now = Date.parse('2026-12-17T01:00:00Z');
const at = h => new Date(now - h * 3600000).toISOString();
const task = (id, state, hours, depends = []) => ({ project, id, state, updated: at(hours), depends });
const ledger = (...tasks) => ({ project, version: 1, seq: 99, tasks: Object.fromEntries(tasks.map(t => [t.id, t])) });
const decisions = { project, version: 1, requests: {} };
const fixture = t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = name => join(dir, name);
  const put = (name, value) => fs.writeFileSync(path(name), typeof value === 'string' ? value : JSON.stringify(value));
  const get = name => fs.readFileSync(path(name), 'utf8');
  const run = (apply = true) => retention.sweep(dir, project, { apply, now });
  fs.mkdirSync(path('archive/tasks'), { recursive: true });
  put('ledger.lock', { pid: process.pid });
  return { dir, path, put, get, run };
};

test('24h/72h 경계, 진행 중, 시간 누락, 의존성 순환과 미해결 질문', () => {
  const data = ledger(task('T-1','DONE',24), task('T-2','FAILED',72), task('T-3','FAILED',71.99),
    task('T-4','DONE',23.99), task('T-5','DONE',90,['T-6']), task('T-6','DONE',90,['T-5']),
    task('T-7','BLOCKED',90,['T-5']), task('T-8','DONE',99), { ...task('T-9','FAILED',99), updated: null },
    { ...task('T-10','DONE',99), runs: [{ status: 'running' }] }, { ...task('T-11','DONE',99), current: {} });
  const inbox = { ...decisions, requests: { q: { task: 't-8', status: 'open' } } };
  assert.deepEqual(retention.plan(data, inbox, now).ids, ['T-1','T-2','T-6']);
  inbox.requests.q.task = null;
  assert.deepEqual(retention.plan(data, inbox, now).ids, []);
  inbox.requests.q.status = 'resolved';
  assert.deepEqual(retention.plan(data, inbox, now).ids, ['T-1','T-2','T-6','T-8']);
});

test('끝난 업무의 상위는 보존하지 않고, 진행 중·FAILED 업무의 상위 사슬은 남긴다', () => {
  const data = ledger(task('T-1','DONE',90), task('T-2','DONE',90,['T-1']), task('T-3','DONE',1,['T-2']),
    task('T-4','DONE',90), task('T-5','DONE',90,['T-4']), task('T-6','QUEUED',90,['T-5']),
    task('T-7','DONE',90), task('T-8','FAILED',1,['T-7']));
  assert.deepEqual(retention.plan(data, decisions, now).ids, ['T-1','T-2','T-4']);
});

test('미리보기 후 만료한 대장 항목·상세·백업·이벤트만 삭제하고 seq 보존, 재실행 안전', t => {
  const { put, get, run, path } = fixture(t);
  const old = task('T-1','DONE',24), recent = task('T-2','FAILED',12);
  const data = ledger(old, recent);
  put('ledger.json', data);
  put('archive/tasks/T-1.json', old);
  const hash = createHash('sha256').update(JSON.stringify(old)).digest('hex').slice(0, 12);
  put('archive/tasks/T-1.' + hash + '.json', old);
  put('archive/tasks/T-2.json', { ...recent, updated: at(100) });
  put('archive/tasks/T-3.json', { ...old, id: 'T-3', project: 'other' });
  put('archive/ledger-2026-12-16T01-00-00-000Z.json', data);
  put('archive/ledger-2026-12-16T01-00-00-001Z.json', data);
  put('archive/manual.json', old);
  const fresh = JSON.stringify({ at: at(71) }) + '\r\nbroken\n';
  put('events.jsonl', JSON.stringify({ at: at(72) }) + '\n' + fresh);
  const preview = run(false);
  assert.deepEqual(preview.ids, ['T-1']);
  assert.equal(preview.details, 2);
  assert.equal(preview.backups, 1);
  assert.equal(preview.events, 1);
  assert.equal(get('ledger.json'), JSON.stringify(data));
  assert.deepEqual(run(), { ...preview, apply: true });
  assert.deepEqual(JSON.parse(get('ledger.json')), ledger(recent));
  assert.equal(get('events.jsonl'), fresh);
  assert.deepEqual(fs.readdirSync(path('archive/tasks')).sort(), ['T-2.json','T-3.json']);
  assert.ok(get('archive/manual.json'));
  assert.deepEqual(run().ids, []);
  assert.equal(run().backups, 0);
});

test('대장 잠금, 결정함, 업무 형식 오류일 때 원본 보존', t => {
  const { put, get, run } = fixture(t);
  const data = ledger(task('T-1','DONE',48));
  put('ledger.json', data);
  put('ledger.lock', { pid: -1 });
  assert.throws(() => run(), /잠금/);
  put('ledger.lock', { pid: process.pid });
  put('decisions.json', { ...decisions, project: 'other' });
  assert.throws(() => run(), /결정함/);
  put('decisions.json', decisions);
  assert.equal(get('ledger.json'), JSON.stringify(data));
  put('ledger.json', { ...data, seq: 0 });
  assert.throws(() => run(), /업무 형식/);
});

test('75% 이상에서 보존 기한을 단축하지 않고 공백만 제거한다', t => {
  const { put, run, get } = fixture(t);
  const data = ledger(task('T-1','DONE',1));
  put('ledger.json', ' '.repeat(786432) + JSON.stringify(data));
  assert.ok(run().after < 1000);
  assert.deepEqual(JSON.parse(get('ledger.json')), data);
});

test('배포본 고정 연결과 Node/Python 형식의 실제 잠금 소유자 검증', t => {
  const { put, get, dir, path } = fixture(t);
  const { manifestHash, release } = build();
  const file = path('harness-binding.json'), input = { project, stateDir: dir };
  put('harness-binding.json', { version: 1, project, release, manifestHash });
  const old = { ...task('T-1','DONE',25), updated: '2020-01-01T00:00:00Z' };
  put('ledger.json', ledger(old));
  assert.throws(() => adapter.retention(file, { ...input, project: 'other' }));
  assert.deepEqual(adapter.retention(file, input).ids, ['T-1']);
  put('ledger.json', ledger(old));
  put('ledger.lock', process.pid + ' 2026-01-01');
  const p = spawnSync(process.execPath, [join(release, 'adapters/runtime.cjs'), file, 'retention'],
    { input: JSON.stringify(input), encoding: 'utf8', windowsHide: true });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout).ids, ['T-1']);
  assert.deepEqual(JSON.parse(get('ledger.json')), ledger());
});
