// The receipt is the original QA scope. Git objects, not the current checkout,
// establish what a later PR head and squash commit actually contain.
const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const versions = require('./version-files.cjs');
const oid = /^[0-9a-f]{40}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function changes(git, base, tip) {
  const raw = git('diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '-z', base, tip, '--');
  const fields = raw.split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw Error('Git 변경 경로 목록이 불완전하다.');
  const paths = new Map();
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMDT])$/.exec(fields[i]);
    const path = fields[i + 1];
    if (!match || !path || path.includes('\uFFFD') || paths.has(path)) throw Error('Git 경로·모드를 해석할 수 없다.');
    paths.set(path, { mode: match[2], blob: match[4], status: match[5], raw: fields[i], oldMode: match[1], oldBlob: match[3] });
  }
  return paths;
}

function verifyPublication(git, blob, flow, options) {
  const anchor = flow.delivery.original ?? flow.delivery;
  const c = options.candidate;
  if (![anchor.base, anchor.head, anchor.tree].every(s => oid.test(s)) ||
      !oid.test(c?.head) || c.x_base !== anchor.base || !Array.isArray(c.paths) || !c.paths.length ||
      c.fingerprint !== flow.verification.candidate) throw Error('QA 후보와 최초 게시 기준이 다르다.');
  const fingerprint = digest(JSON.stringify({ head: c.head, base: c.x_base,
    paths: c.paths.map(p => [p.path, p.status, p.mode, p.sha256]) }));
  if (fingerprint !== c.fingerprint || git('rev-parse', anchor.head + '^{tree}') !== anchor.tree ||
      git('merge-base', anchor.base, anchor.head) !== anchor.base) throw Error('최초 게시 tree·QA 지문을 검증할 수 없다.');
  const paths = changes(git, anchor.base, anchor.head);
  if (paths.size !== c.paths.length || new Set(c.paths.map(p => p.path)).size !== paths.size) throw Error('QA와 게시 경로 목록이 다르다.');
  for (const p of c.paths) {
    const entry = paths.get(p.path);
    if (!entry || (entry.status === 'D' ? p.status !== 'DELETED' || p.mode !== null || p.sha256 !== null :
      !['100644','100755','120000'].includes(entry.mode) || entry.mode !== p.mode ||
      entry.status !== p.status || digest(blob(entry.blob)) !== p.sha256)) throw Error('QA와 게시 바이트·모드·삭제 상태 불일치: ' + p.path);
  }
  // 이전 어댑터가 보내는 sensitivePaths는 무시한다. main 이동 재검증은 경로 겹침·병합 충돌·병합 결과 불일치로만 판정한다.
  return { original: { base: anchor.base, head: anchor.head, tree: anchor.tree }, paths, versionFiles: versions.files(options.versionFiles) };
}

function checkScope(git, publication, base) {
  const { original, paths } = publication;
  if (base === original.base) return [];
  if (git('merge-base', '--all', original.head, base) !== original.base) return ['기존 QA 갈림점이 변경됐다.'];
  const upstream = changes(git, original.base, base);
  const qaPaths = [...paths.keys()];
  // 선언한 버전 파일에서 main이 version 줄만 올렸으면 겹침으로 보지 않는다. 병합 직전 mergedTree가 후보 버전을 다시 올린다.
  const versionOnly = p => {
    if (!publication.versionFiles?.has(p) || paths.get(p)?.status !== 'M') return false;
    const e = versions.edit(git, upstream.get(p));
    return e !== null && e.step >= 0 && e.before.body === e.after.body;
  };
  const overlap = [...upstream.keys()].filter(p => !versionOnly(p) && qaPaths.some(q => {
    const a = p.toLowerCase(), b = q.toLowerCase();
    return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
  }));
  return overlap.map(p => 'QA 경로 겹침: ' + p);
}

// main과 head의 예상 병합 tree. 버전 파일이 없으면 git merge-tree 결과 그대로다. 있으면 후보 내용에 다시 정한 version을 넣은 tree이고,
// 서버의 일반 병합 결과와 다르면 bumped=true다(동기화 커밋이 필요하다). 같은 입력에는 항상 같은 tree가 나와 사후 증명이 다시 계산할 수 있다.
// plumb(args, options)은 {code, text, bytes}를 돌려주는 git 실행기다. 실제 index·작업 파일은 바꾸지 않는다.
function mergedTree(git, plumb, publication, main, head) {
  const targets = [];
  for (const [path, change] of publication.paths) {
    if (!publication.versionFiles?.has(path)) continue;
    const qa = versions.edit(git, change);
    if (!qa) continue;
    const [ours, theirs] = [head, main].map(ref => {
      const r = plumb(['rev-parse', '--verify', '-q', ref + ':' + path], { allow: true });
      const value = r.code === 0 ? versions.parse(git('show', r.text)) : null;
      return value && { ...value, oid: r.text };
    });
    if (!ours || !theirs) continue;
    targets.push({ path, mode: change.mode, ours, version: versions.next(ours.version, theirs.version, qa.step > 0) });
  }
  if (!targets.length) {
    const r = plumb(['merge-tree', '--write-tree', main, head], { allow: true });
    return { code: r.code, tree: r.text, bumped: false };
  }
  const r = plumb(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', main, head], { allow: true });
  if (![0, 1].includes(r.code)) return { code: r.code, tree: '', bumped: false };
  const [tree, ...conflicts] = r.text.split('\0').filter(Boolean);
  if (conflicts.some(p => !targets.some(t => t.path === p))) return { code: 1, tree: '', bumped: false };
  const wrong = targets.filter(t => conflicts.includes(t.path) || versions.parse(git('show', tree + ':' + t.path))?.version !== t.version);
  if (!wrong.length) return { code: 0, tree, bumped: false };
  const scratch = mkdtempSync(join(tmpdir(), 'herdr-version-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
    plumb(['read-tree', tree], { env });
    for (const t of wrong) {
      const text = plumb(['cat-file', 'blob', t.ours.oid], {}).bytes.toString('utf8');
      const file = join(scratch, 'blob');
      writeFileSync(file, versions.withVersion(text, t.version));
      const oid = t.version === t.ours.version ? t.ours.oid : plumb(['hash-object', '-w', '--no-filters', file], {}).text;
      plumb(['update-index', '--add', '--cacheinfo', `${t.mode},${oid},${t.path}`], { env });
    }
    return { code: 0, tree: plumb(['write-tree'], { env }).text, bumped: true };
  } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

function syncHistory(git, publication, head, base, plumb) {
  if (!oid.test(base) || !oid.test(head)) throw Error('PR head/base SHA 오류');
  const { original } = publication;
  const heads = new Set([head]);
  let cursor = head, newerBase = base;
  while (cursor !== original.head) {
    const parents = git('show', '-s', '--format=%P', cursor).split(' ');
    if (parents.length !== 2 || !parents.every(s => oid.test(s))) return { reasons: ['게시 이후 일반 커밋 또는 rebase가 있다.'] };
    const [previous, syncBase] = parents;
    if (git('merge-base', newerBase, syncBase) !== syncBase) return { reasons: ['동기화 부모가 main 계보와 다르다.'] };
    const reasons = checkScope(git, publication, syncBase);
    if (reasons.length) return { reasons };
    const expected = plumb ? mergedTree(git, plumb, publication, syncBase, previous) : { code: 0, tree: git('merge-tree', '--write-tree', previous, syncBase) };
    if (expected.code !== 0 || expected.tree !== git('rev-parse', cursor + '^{tree}')) return { reasons: ['동기화 커밋에 예상 밖의 변경이 있다.'] };
    heads.add(previous);
    cursor = previous;
    newerBase = syncBase;
  }
  return { heads, reasons: checkScope(git, publication, base) };
}

function candidateInTree(git, publication, base, tree) {
  const actual = changes(git, base, tree);
  return actual.size === publication.paths.size &&
    [...publication.paths].every(([p, expected]) => actual.get(p)?.raw === expected.raw || sameButVersion(git, publication, p, actual.get(p), expected));
}
// 버전 파일은 version을 뺀 앞뒤 내용이 QA 후보와 같고, 후보가 올린 버전이 병합 대상 main보다도 높아야 같은 변경으로 본다.
function sameButVersion(git, publication, p, actual, expected) {
  if (!publication.versionFiles?.has(p) || actual?.mode !== expected.mode || actual.oldMode !== expected.oldMode) return false;
  const [a, e] = [actual, expected].map(c => versions.edit(git, c));
  return a !== null && e !== null && versions.row(a) === versions.row(e);
}

function checksAtHead(gh, repo, head, required, configured) {
  if (!required.length || !required.every(c => c.bucket === 'pass' && c.state === 'SUCCESS')) return false;
  if (!configured.length || !configured.every(c => required.some(r => r.name === c.context))) return false;
  const pages = JSON.parse(gh('api','--paginate','--slurp',`repos/${repo}/commits/${head}/check-runs?filter=latest&per_page=100`));
  const runs = pages.flatMap(p => p.check_runs);
  const missing = required.filter(c => !runs.some(r => r.head_sha === head && r.name === c.name &&
    configured.every(rule => rule.context !== c.name || !rule.app || rule.app === r.app?.id) &&
    r.status === 'completed' && r.conclusion === 'success' && c.link && [r.details_url,r.html_url].includes(c.link)));
  if (!missing.length) return true;
  if (missing.some(c => configured.some(rule => rule.context === c.name && rule.app))) return false;
  const status = JSON.parse(gh('api',`repos/${repo}/commits/${head}/status?per_page=100`));
  return status.sha === head && missing.every(c => {
    const latest = status.statuses.find(s => s.context === c.name);
    return latest?.state === 'success' && (latest.target_url || '') === (c.link || '');
  });
}

module.exports = { verifyPublication, checkScope, syncHistory, mergedTree, candidateInTree, checksAtHead, changes };
