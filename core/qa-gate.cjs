// 모든 저장소의 QA 위임이 지나는 공통 시작 조건. launcher가 준비 슬롯 안에서 adapter를 부르기 직전에 확인한다.
// 대장은 읽기만 한다. 상태를 바꾸는 되돌리기는 저장소 CLI의 requalify가 한다.
const { existsSync, readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { qaReady } = require('./qa-ready.cjs');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
// 대장이 아직 없으면 판정할 업무도 없다. adapter가 자기 규칙으로 답한다.
const readLedger = file => { const path = join(dirname(file), 'ledger.json'); return { tasks: {}, ...(existsSync(path) ? json(path) : {}) }; };
const closed = ['BLOCKED', 'FAILED', 'DONE'];

// 후보 기록은 저장소마다 조금씩 다르다. ket 경로는 저장소 하위 폴더 기준이고, VP 대장의 paths는 문자열이며 상세는 x_vp_candidate에 있다.
function normalize(task, project = {}) {
  const detail = task.x_vp_candidate?.entries?.length ? task.x_vp_candidate : null;
  const base = detail?.base ?? task.candidate?.x_base ?? task.base ?? task.base_sha;
  const prefix = project.subdir ? project.subdir.replace(/\/$/, '') + '/' : '';
  const paths = (detail?.entries ?? task.candidate?.paths ?? []).map(p => typeof p === 'string' ? { path: prefix + p, status: 'M' } : { ...p, path: prefix + p.path });
  return { base, paths };
}
const runningQa = (ledger, id) => Object.values(ledger.tasks).filter(t => t.id !== id && t.current &&
  (t.current.stage ?? t.runs?.[t.current.run]?.stage) === 'qa').map(t => t.id);
const waitingQa = t => t && !t.archived && !t.current && !t.awaiting && t.pending === 'qa' && !closed.includes(t.state);

// 반환 action: go(그대로 위임) | wait(QA 차례 대기) | requalify(최신 main 반영 재구현). warn은 되돌리기를 선언하지 않은 저장소의 겹침 경고다.
function qaGate(b, file, id, check = qaReady) {
  const ledger = readLedger(file), task = ledger.tasks?.[String(id).toUpperCase()];
  if (!waitingQa(task)) return { action: 'go' };
  const config = b.adapterConfig ? json(b.adapterConfig) : {};
  const { base, paths } = normalize(task, config.project);
  if (!base || !paths.length) return { action: 'go' };
  const ended = (task.runs ?? []).map(r => r.ended).filter(Boolean).sort().at(-1);
  const r = check({ cwd: b.cwd, candidate: { base, paths }, versionFiles: config.delivery?.version_files, running: runningQa(ledger, task.id),
    since: ended, branch: config.project?.base ?? 'main' });
  const overlap = r.main.length ? r.main.slice(0, 5).join('; ') + (r.main.length > 5 ? ` 외 ${r.main.length - 5}개` : '') : null;
  if (overlap && config.qa_start?.requalify === true) return { action: 'requalify', id: task.id, reason: overlap };
  if (r.wait.length) return { action: 'wait', id: task.id, reason: r.wait.join('; ') };
  return { action: 'go', ...(overlap ? { warn: overlap } : {}) };
}
// next --go를 한 건씩 위임할 순서. QA 대기 업무가 없으면 null이고 adapter의 next --go를 그대로 쓴다.
function nextPlan(file) {
  const tasks = Object.values(readLedger(file).tasks);
  if (!tasks.some(waitingQa)) return null;
  return tasks.filter(t => !t.archived && !t.current && !t.awaiting && t.pending && !closed.includes(t.state) && ['work', 'repair'].includes(t.x_flow?.phase))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id)).map(t => ({ id: t.id, stage: t.pending }));
}
module.exports = { qaGate, nextPlan, normalize };
