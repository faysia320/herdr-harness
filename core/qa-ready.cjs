// QA를 띄우기 전에 반드시 무효가 될 회차를 걸러낸다. 대장·작업 파일·원격은 바꾸지 않고 최신 main 객체만 받는다.
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { checkScope } = require('./dev14.cjs');
const { files } = require('./version-files.cjs');

function run(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 64 << 20 });
  if (r.error || r.status !== 0) throw Error(`QA 시작 점검 Git 실패(${args[0]}): ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout.includes('\0') ? r.stdout : r.stdout.trim();
}
function heavyFree() {
  const { slotRoot, status } = require('./heavy-slots.mjs');
  const { resources } = JSON.parse(readFileSync(join(__dirname, '../policy/execution.json'), 'utf8'));
  return status(slotRoot(), resources.heavy_slots).some(s => s.free || s.alive === false);
}
// candidate: 대장 후보(x_base 또는 base, paths). versionFiles: 버전만 겹치면 넘어갈 파일. running: 이 저장소에서 실행 중인 QA 업무 ID.
// since: QA 대기를 시작한 시각. 구현 검사가 이어져 슬롯이 계속 차 있어도 maxWaitMinutes가 지나면 빈 슬롯을 더 기다리지 않는다.
// main은 다시 구현으로 보내 최신 main을 반영할 이유, wait는 기다리면 풀리는 이유다. 둘 다 비면 ready다.
function qaReady({ cwd, candidate, versionFiles, running = [], since, maxWaitMinutes = 30, remote = 'origin', branch = 'main' }, { git = (...args) => run(cwd, args), slotFree = heavyFree, now = Date.now } = {}) {
  const base = candidate?.x_base ?? candidate?.base;
  if (!/^[0-9a-f]{40}$/.test(base ?? '') || !Array.isArray(candidate.paths) || !candidate.paths.length) throw Error('QA 시작 점검에는 후보의 기준 커밋과 경로 목록이 필요하다.');
  const main = git('ls-remote', remote, 'refs/heads/' + branch).split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(main)) throw Error('main SHA 조회 실패');
  git('fetch', '--no-write-fetch-head', '--no-tags', remote, main);
  const publication = { original: { base, head: base }, paths: new Map(candidate.paths.map(p => [p.path, p])), versionFiles: files(versionFiles) };
  const reasons = checkScope(git, publication, main).map(r => r.replace(/^QA 경로 겹침/, '최신 main과 후보 경로 겹침'));
  const wait = [];
  if (running.length) wait.push('실행 중인 QA: ' + running.join(', '));
  const waited = now() - Date.parse(since ?? '');
  if (!(waited >= maxWaitMinutes * 60000) && !slotFree()) wait.push('공용 검사 슬롯이 모두 사용 중');
  return { ready: !reasons.length && !wait.length, base: main, main: reasons, wait };
}
module.exports = { qaReady };
