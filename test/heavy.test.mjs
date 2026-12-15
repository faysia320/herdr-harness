import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tryAcquire, release, status, holderLabel } from '../core/heavy-slots.mjs';
import { run } from '../core/process.js';

const heavy = fileURLToPath(new URL('../bin/heavy.mjs', import.meta.url));
const temp = (t) => { const dir = mkdtempSync(join(tmpdir(), 'herdr-heavy-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const info = (pid = process.pid) => ({ pid, cwd: 'x', command: 'test', started: new Date().toISOString() });
const deadPid = () => { const r = spawn(process.execPath, ['-e', '0']); return new Promise((resolve) => r.on('exit', () => resolve(r.pid))); };

test('대기 안내는 불완전한 슬롯과 형식이 올바른 슬롯을 구분한다', t => {
  const dir = temp(t);
  writeFileSync(join(dir, 'slot-0.json'), '{');
  writeFileSync(join(dir, 'slot-1.json'), JSON.stringify({ pid: process.pid }));
  assert.deepEqual(status(dir, 2).map(holderLabel), ['슬롯 1 · 잠금 정보 확인 필요', `pid ${process.pid}`]);
});

test('슬롯 수만큼만 점유하고 해제한 슬롯은 다시 쓴다', (t) => {
  const dir = temp(t);
  const a = tryAcquire(dir, 2, info()), b = tryAcquire(dir, 2, info());
  assert.deepEqual([a.index, b.index], [0, 1]);
  assert.equal(tryAcquire(dir, 2, info()), null);
  release(a);
  assert.equal(tryAcquire(dir, 2, info()).index, 0);
  assert.deepEqual(status(dir, 2).map((s) => s.alive), [true, true]);
});

test('점유 프로세스가 사라진 슬롯은 회수하고 남의 점유는 해제하지 않는다', async (t) => {
  const dir = temp(t);
  const stale = tryAcquire(dir, 1, info(await deadPid()));
  const mine = tryAcquire(dir, 1, info());
  assert.equal(mine.index, 0);
  release(stale);
  assert.equal(status(dir, 1)[0].pid, process.pid);
  assert.deepEqual(readdirSync(dir), ['slot-0.json']);
});

test('CLI는 슬롯이 빌 때까지 기다렸다가 명령을 실행하고 종료 코드를 그대로 돌려준 뒤 슬롯을 비운다', async (t) => {
  const dir = temp(t), metrics = temp(t), env = { ...process.env, HERDR_HEAVY_DIR: dir, HERDR_METRICS_DIR: metrics, HERDR_HEAVY_CACHE_DIR: join(dir, 'cache') };
  const held = [tryAcquire(dir, 2, info()), tryAcquire(dir, 2, info())];
  const child = spawn(process.execPath, [heavy, '--', 'node -e "process.exit(3)"'], { env, windowsHide: true });
  let stderr = ''; child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(child.exitCode, null, '두 슬롯이 모두 사용 중이면 시작하지 않는다');
  assert.match(stderr, /모두 사용 중/);
  release(held[0]);
  assert.equal(await exited, 3);
  assert.match(stderr, /슬롯 1\/2에서 실행/);
  assert.equal(existsSync(join(dir, 'slot-0.json')), false);
  // 슬롯 대기와 실행 시간을 나눠 기록한다.
  const metric = JSON.parse(readFileSync(join(metrics, 'heavy.jsonl'), 'utf8'));
  assert.deepEqual([metric.slot, metric.exit, metric.label], [0, 3, 'node']);
  assert.equal(readFileSync(join(metrics, 'heavy.jsonl'), 'utf8').includes('process.exit'), false, '명령 원문을 남기지 않는다');
  assert.ok(metric.wait_ms >= 1000, `wait_ms ${metric.wait_ms}`);
  release(held[1]);
  // 등록되지 않은 프로그램의 인자 값은 작업 이름으로 복사하지 않는다.
  assert.equal(run(process.execPath, [heavy, '--', 'echo ReviewCanary'], { env }).code, 0);
  const lines = readFileSync(join(metrics, 'heavy.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((l) => l.label), ['node', 'echo']);
  assert.equal(readFileSync(join(metrics, 'heavy.jsonl'), 'utf8').includes('ReviewCanary'), false);
  // 공백이 든 따옴표 할당의 값은 셸 종류와 무관하게 이름으로 남지 않는다(Windows 기본 셸에서는 이 명령 자체가 실패해도 기록된다).
  run(process.execPath, [heavy, '--', 'GIT_AUTHOR_NAME="First Middle Last" echo ok'], { env });
  const raw = readFileSync(join(metrics, 'heavy.jsonl'), 'utf8');
  assert.equal(JSON.parse(raw.trim().split('\n').at(-1)).label, 'unknown');
  for (const word of ['First', 'Middle', 'Last', 'GIT_AUTHOR_NAME']) assert.equal(raw.includes(word), false, word);
  // 앞쪽 리디렉션 경로와 줄 바꿈 없는 공백으로 나뉜 할당 값도 이름으로 남지 않는다. 리디렉션 파일은 임시 폴더에만 만든다.
  const work = temp(t); mkdirSync(join(work, 'reports'));
  run(process.execPath, [heavy, '--', `>reports${process.platform === 'win32' ? '\\' : '/'}ReviewOutput.log echo ok`], { env, cwd: work });
  run(process.execPath, [heavy, '--', 'GIT_AUTHOR_NAME=First Middle Last echo ok'], { env, cwd: work });
  // 할당에 붙은 리디렉션도 경로가 이름으로 남지 않는다.
  run(process.execPath, [heavy, '--', 'MODE=ci> reports/build-summary.log echo ok'], { env, cwd: work });
  const after = readFileSync(join(metrics, 'heavy.jsonl'), 'utf8');
  assert.deepEqual(after.trim().split('\n').slice(-3).map((l) => JSON.parse(l).label), ['unknown', 'unknown', 'unknown']);
  for (const word of ['ReviewOutput', 'reports', 'Middle', 'First', 'build-summary', 'MODE']) assert.equal(after.includes(word), false, word);
  assert.equal(run(process.execPath, [heavy], { env }).code, 2);
  assert.deepEqual(JSON.parse(run(process.execPath, [heavy, 'status'], { env }).stdout).slots, [{ index: 0, free: true }, { index: 1, free: true }]);
});

test('통과 캐시: 같은 작업 폴더·내용·명령의 통과는 생략하고, 내용 변경·실패·끔·refresh는 다시 실행한다', async (t) => {
  const root = temp(t), repo = join(root, 'repo'), out = join(root, 'count.txt');
  const metrics = join(root, 'metrics');
  const env = { ...process.env, HERDR_HEAVY_DIR: join(root, 'slots'), HERDR_METRICS_DIR: metrics, HERDR_HEAVY_CACHE_DIR: join(root, 'cache') };
  delete env.HERDR_HEAVY_CACHE;
  mkdirSync(repo);
  const git = (...a) => assert.equal(run('git', a, { cwd: repo }).code, 0, a.join(' '));
  git('init', '-q'); writeFileSync(join(repo, 'a.txt'), '1'); writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  // 실행할 때마다 저장소 밖 파일에 한 줄을 더해 실제 실행 횟수를 센다.
  const cmd = `node -e "require('fs').appendFileSync(process.argv[1],'x')" "${out.replaceAll('\\', '/')}"`;
  const go = (extra = {}, command = cmd) => run(process.execPath, [heavy, '--', command], { cwd: repo, env: { ...env, ...extra } });
  const count = () => (existsSync(out) ? readFileSync(out, 'utf8').length : 0);
  assert.equal(go().code, 0); assert.equal(count(), 1);
  const second = go();
  assert.equal(second.code, 0); assert.equal(count(), 1, '같은 내용·명령의 통과는 생략한다');
  assert.match(second.stderr, /재실행을 생략한다/);
  // 과정 문서와 무시된 파일은 지문에 들지 않는다.
  mkdirSync(join(repo, 'docs', 'tasks'), { recursive: true }); writeFileSync(join(repo, 'docs', 'tasks', 'r.md'), 'report');
  mkdirSync(join(repo, 'ignored')); writeFileSync(join(repo, 'ignored', 'x'), '1');
  go(); assert.equal(count(), 1);
  // 추적 파일 수정·새 파일은 다시 실행한다.
  writeFileSync(join(repo, 'a.txt'), '2'); go(); assert.equal(count(), 2);
  writeFileSync(join(repo, 'b.txt'), 'new'); go(); assert.equal(count(), 3);
  go(); assert.equal(count(), 3);
  // 끔·refresh는 실행한다. refresh의 통과는 저장한다.
  go({ HERDR_HEAVY_CACHE: '0' }); assert.equal(count(), 4);
  go({ HERDR_HEAVY_CACHE: 'refresh' }); assert.equal(count(), 5);
  go(); assert.equal(count(), 5);
  // 다른 명령은 별도이며, 실패는 저장하지 않는다.
  const fail = `${cmd} && node -e "process.exit(4)"`;
  assert.equal(go({}, fail).code, 4); assert.equal(go({}, fail).code, 4); assert.equal(count(), 7);
  const lines = readFileSync(join(metrics, 'heavy.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((l) => l.cache), ['miss', 'hit', 'hit', 'miss', 'miss', 'hit', 'off', 'refresh', 'hit', 'miss', 'miss']);
  assert.ok(lines.every((l) => l.cache === 'off' || Number.isInteger(l.key_ms)));
  assert.equal(lines[1].slot, undefined);
  // Git 작업 폴더 밖에서는 캐시를 쓰지 않는다.
  const plain = join(root, 'plain'); mkdirSync(plain);
  run(process.execPath, [heavy, '--', cmd], { cwd: plain, env }); run(process.execPath, [heavy, '--', cmd], { cwd: plain, env });
  assert.equal(count(), 9);
});
