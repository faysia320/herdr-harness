// 선언한 버전 파일(JSON)의 최상위 version 한 줄만 다른 변경을 가려낸다. main과 후보가 버전만 겹치면 재QA하지 않고 병합 직전에 다시 올린다.
// CI가 release 없이 실행하므로 Node 내장 모듈만 쓴다.
const { createHash } = require('node:crypto');
const line = /^( {2}"version"\s*:\s*")(\d+\.\d+\.\d+)(")/gm;

// 두 칸 들여쓴 x.y.z version 줄이 정확히 하나이고 그 값이 최상위 version일 때만 버전 파일로 본다. 아니면 null이고 기존처럼 바이트로 비교한다.
function parse(text) {
  const found = [...text.matchAll(line)];
  if (found.length !== 1) return null;
  try { if (JSON.parse(text).version !== found[0][2]) return null; } catch { return null; }
  return { version: found[0][2], body: text.replace(line, '$1$3').trimEnd() };
}
const withVersion = (text, version) => text.replace(line, `$1${version}$3`);
function compare(a, b) {
  const [x, y] = [a, b].map(v => v.split('.').map(Number));
  return Math.sign(x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
}
// 후보가 버전을 올렸으면 main보다 높은 값을, 올리지 않았으면 main 값을 쓴다.
function next(candidate, main, bumped) {
  if (!bumped) return main;
  if (compare(candidate, main) > 0) return candidate;
  const [major, minor, patch] = main.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}
// 수정(M) 행의 앞뒤 내용을 version을 뺀 본문으로 읽는다. 추가·삭제·형식이 다른 파일은 null이다.
function edit(git, change) {
  if (change?.status !== 'M' || change.mode !== change.oldMode) return null;
  const [before, after] = [change.oldBlob, change.blob].map(oid => parse(git('show', oid)));
  return before && after ? { before, after, step: compare(after.version, before.version) } : null;
}
const digest = value => createHash('sha256').update(value).digest('hex');
const row = e => `M ${digest(e.before.body)} ${digest(e.after.body)} ${e.step}`;
const relative = p => typeof p === 'string' && p !== '' && !/[\\:*?\x00-\x1f]/.test(p) && !p.endsWith('/') &&
  p.split('/').every(part => part && part !== '.' && part !== '..');
function files(list) {
  if (list === undefined || list === null) return new Set();
  if (!Array.isArray(list) || !list.every(relative) || new Set(list).size !== list.length) throw Error('버전 파일은 중복 없는 저장소 상대 파일 경로 목록이어야 한다.');
  return new Set(list);
}
module.exports = { parse, withVersion, compare, next, edit, row, files };
