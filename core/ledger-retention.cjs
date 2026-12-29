// 프로젝트 CLI가 ledger.lock을 잡고 일반 저장과 이벤트 기록을 마친 뒤 호출한다.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { renameRetry } = require('./atomic-rename.cjs');
const policy = require('../policy/retention.json');
const archive = require('./ledger-archive.cjs');
const { join } = path;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const taskName = /^[A-Za-z0-9_-]+-\d+$/;
const check = (ok, msg) => { if (!ok) throw new Error(msg); };
const aged = (at, hours, now) => typeof at === 'string' && /^\d{4}-\d\d-\d\dT/.test(at)
  && Number.isFinite(hours) && now - Date.parse(at) >= hours * 3600000;

function expired(t, now) {
  return Object.hasOwn(policy.task_hours, t.state) && aged(t.updated, policy.task_hours[t.state], now)
    && !t.current && !(t.runs ?? []).some(r => r.status === 'running');
}

function plan(ledger, decisions, now = Date.now()) {
  check(policy.version === 1 && ledger.version === 1 && record(ledger.tasks)
    && Number.isSafeInteger(ledger.seq) && ledger.seq >= 0, '대장 형식 오류');
  const keep = new Set();
  for (const [id, t] of Object.entries(ledger.tasks)) {
    check(taskName.test(id) && t.id === id && t.project === ledger.project
      && Number(id.split('-').at(-1)) <= ledger.seq && Array.isArray(t.depends)
      && t.depends.every(d => typeof d === 'string'), '업무 형식 오류 ' + id);
    if (!expired(t, now)) keep.add(id);
  }
  check(decisions.version === 1 && decisions.project === ledger.project && record(decisions.requests), '결정함 형식 오류');
  for (const r of Object.values(decisions.requests)) {
    check(['open', 'resolved'].includes(r.status) && (r.task === null || typeof r.task === 'string'), '질문 형식 오류');
    if (r.status !== 'open') continue;
    if (r.task) keep.add(r.task.toUpperCase());
    else for (const id of Object.keys(ledger.tasks)) keep.add(id);
  }
  // 아직 진행할 업무(DONE 아님)가 의존하는 상위 업무만 남긴다. DONE 업무의 의존은 다시 확인하지 않으므로 그 상위는 보존하지 않는다
  // (끝난 업무 사슬이 오래된 업무를 붙잡아 대장이 커지는 것을 막는다). FAILED는 다시 열 수 있어 상위를 남긴다.
  // Set의 순회 중 새로 추가되는 상위 업무도 방문한다. 순환 참조는 한 번만 방문한다.
  for (const id of keep) {
    if (ledger.tasks[id]?.state === 'DONE') continue;
    for (const parent of ledger.tasks[id]?.depends ?? []) keep.add(parent.toUpperCase());
  }
  return { keep, ids: Object.keys(ledger.tasks).filter(id => !keep.has(id)) };
}

function atomic(file, bytes) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx' });
    renameRetry(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function exists(file, dir = false) {
  const s = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!s) return false;
  check(dir ? s.isDirectory() : s.isFile(), '링크 또는 잘못된 보관 경로 ' + file);
  return true;
}
function files(dir) {
  return exists(dir, true) ? fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name) : [];
}

// 만료 뒤에도 대장이 크면 끝난 업무의 상세를 archive/tasks로 옮기고 요약만 남긴다. 기한은 줄이지 않는다.
// 아직 끝난 업무의 상세가 필요한 경우(worktree가 남음·정리 미완·미해결 질문·실행 중)는 그대로 둔다. worktree를 확인하지 못해도 남긴다.
function slim(dir, ledger, decisions, now, apply) {
  const open = new Set(Object.values(decisions.requests).filter(r => r.status === 'open' && r.task).map(r => r.task.toUpperCase()));
  const gone = p => { try { return path.isAbsolute(p) && !fs.lstatSync(p, { throwIfNoEntry: false }); } catch { return false; } };
  const keep = Object.values(ledger.tasks).filter(t => open.has(t.id.toUpperCase()) || (t.worktree && !gone(t.worktree))
    || (t.x_cleanup && t.x_cleanup.status !== 'done') || (t.runs ?? []).some(r => r.status === 'running')).map(t => t.id);
  return archive.archive(ledger, dir, { now: new Date(now).toISOString(), keep, write: apply });
}

// archive/tasks의 고정 파일명과 발급된 버전 파일, 자동 생성한 전체 대장 백업만 허용한다.
// 대장 교체 직후 중단된 경우에도 보관본 자체의 프로젝트·ID·종료일을 확인해 재시도한다.
function oldFiles(dir, ledger, keep, now) {
  const archive = join(dir, 'archive'), backups = [], details = [], errors = [];
  function inspect(file) {
    try {
      const raw = fs.readFileSync(file);
      return { raw, data: JSON.parse(raw) };
    } catch (e) {
      errors.push(path.basename(file) + ' ' + (e.code ?? 'invalid JSON'));
      return {};
    }
  }
  for (const name of files(archive)) {
    const match = /^ledger-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z(?:-\d+)?\.json$/.exec(name);
    if (!match || !aged(match[1] + ':' + match[2] + ':' + match[3] + '.' + match[4] + 'Z', policy.backup_hours, now)) continue;
    const file = join(archive, name);
    const { data: copy } = inspect(file);
    if (copy?.project === ledger.project && copy.version === 1 && record(copy.tasks)) backups.push(file);
  }
  const tasks = join(archive, 'tasks');
  for (const name of files(tasks)) {
    const match = /^([A-Za-z0-9_-]+-\d+)(?:\.([a-f0-9]{12}))?\.json$/.exec(name);
    if (!match || keep.has(match[1].toUpperCase())) continue;
    const file = join(tasks, name);
    const { raw, data: t } = inspect(file);
    if (t?.project !== ledger.project || t.id !== match[1] || !expired(t, now)) continue;
    if (match[2] && !createHash('sha256').update(raw).digest('hex').startsWith(match[2])) continue;
    details.push(file);
  }
  return { backups, details, errors };
}

function sweep(dir, project, { apply = false, now = Date.now(), owner = process.pid } = {}) {
  check(path.isAbsolute(dir) && typeof project === 'string' && project.length && Number.isFinite(now), '정리 인수 오류');
  if (apply) {
    const file = join(dir, 'ledger.lock');
    check(exists(file), '대장 잠금 필요');
    const raw = fs.readFileSync(file, 'utf8').trim();
    const pid = raw.startsWith('{') ? JSON.parse(raw).pid : Number(raw.split(/\s/)[0]);
    check(pid === owner && [process.pid, process.ppid].includes(owner), '대장 잠금 소유자 불일치');
  }
  const ledgerFile = join(dir, 'ledger.json'), inbox = join(dir, 'decisions.json'), events = join(dir, 'events.jsonl');
  check(exists(ledgerFile), '대장 없음');
  const raw = fs.readFileSync(ledgerFile), ledger = JSON.parse(raw);
  check(ledger.project === project, '대장 프로젝트 불일치');
  const hasInbox = exists(inbox);
  check(hasInbox || !ledger.x_hh_decisions_initialized, '기존 결정함 누락');
  const decisions = hasInbox ? JSON.parse(fs.readFileSync(inbox, 'utf8')) : { version: 1, project, requests: {} };
  const { keep, ids } = plan(ledger, decisions, now);
  const { backups, details, errors } = oldFiles(dir, ledger, keep, now);
  let dropped = 0, eventText = '';
  if (exists(events)) {
    const lines = fs.readFileSync(events, 'utf8').split(/(?<=\n)/);
    eventText = lines.filter(line => {
      let row;
      try { row = JSON.parse(line); } catch { return true; }
      if (!record(row) || (row.project && row.project !== project) || !aged(row.at, policy.event_hours, now)) return true;
      dropped++;
      return false;
    }).join('');
  }
  for (const id of ids) delete ledger.tasks[id];
  let archived = [];
  if (Buffer.byteLength(JSON.stringify(ledger)) >= policy.compact_bytes) {
    // 보관 실패는 만료 처리를 막지 않는다. 보관 파일을 먼저 쓰므로 실패해도 대장에는 상세가 남는다.
    try {
      const slimmed = slim(dir, ledger, decisions, now, apply);
      archived = slimmed.moved; ledger.tasks = slimmed.ledger.tasks;
      const at = new Date(now).toISOString();
      if (archived.length && eventText && !eventText.endsWith('\n')) eventText += '\n';
      for (const id of archived) eventText += JSON.stringify({ at, project, task: id, event: 'set', field: 'x_archive', value: ledger.tasks[id].x_archive }) + '\n';
    } catch (e) { errors.push('상세 보관 ' + e.message); }
  }
  const next = ids.length || archived.length || raw.length >= policy.compact_bytes ? Buffer.from(JSON.stringify(ledger) + '\n') : raw;
  if (apply) {
    // 원본 대장 교체 전에는 대장이 참조할 수 있는 파일을 삭제하지 않는다.
    if (!raw.equals(next)) atomic(ledgerFile, next);
    if (dropped || archived.length) atomic(events, eventText);
    for (const file of [...details, ...backups]) {
      try { fs.unlinkSync(file); } catch (e) { errors.push(path.basename(file) + ' ' + e.code); }
    }
  }
  return { apply, ids, archived, seq: ledger.seq, remaining: Object.keys(ledger.tasks).length,
    before: raw.length, after: next.length, events: dropped, details: details.length, backups: backups.length, errors };
}

module.exports = { plan, sweep };
