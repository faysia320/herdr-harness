// release 밖 로컬 단계 설정(stage-settings.json) 읽기·형식 검사·원자 저장.
// 설치 release는 <store>/releases/<지문>에 있으므로 같은 store의 파일 하나를 모든 저장소가 함께 읽는다.
// checkout·dist처럼 store 밖 release는 HERDR_STAGE_SETTINGS로 지정한 파일만 읽는다(시험 격리).
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { renameRetry } = require('./atomic-rename.cjs');

const stages = ['research', 'architect', 'implement', 'qa'];
const keys = ['cli', 'model', 'effort', 'fast'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function settingsPath(env = process.env) {
  if (env.HERDR_STAGE_SETTINGS) return path.resolve(env.HERDR_STAGE_SETTINGS);
  const release = path.resolve(__dirname, '..');
  return path.basename(path.dirname(release)) === 'releases' ? path.join(path.dirname(path.dirname(release)), 'stage-settings.json') : null;
}

// 단계별 필드 형식만 본다. release 역할과의 조합(모델 제공자·CLI 전환 모델 필수)은 execution-policy가 확인한다.
function shape(settings) {
  if (!object(settings)) throw new Error('최상위는 단계 이름을 키로 하는 JSON 객체여야 한다.');
  for (const [stage, value] of Object.entries(settings)) {
    if (!stages.includes(stage)) throw new Error(`알 수 없는 단계: ${stage} (허용: ${stages.join('·')})`);
    if (!object(value)) throw new Error(`${stage}: 단계 설정은 객체여야 한다.`);
    for (const [key, v] of Object.entries(value)) {
      if (!keys.includes(key)) throw new Error(`${stage}: 알 수 없는 키 ${key} (허용: ${keys.join('·')})`);
      if (key === 'cli' && !['codex', 'claude'].includes(v)) throw new Error(`${stage}: cli는 codex 또는 claude다.`);
      if (key === 'model' && (typeof v !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(v))) throw new Error(`${stage}: model은 비어 있지 않은 모델 ID 문자열이다.`);
      if (key === 'effort' && !efforts.includes(v)) throw new Error(`${stage}: effort는 ${efforts.join('·')} 중 하나다.`);
      if (key === 'fast' && typeof v !== 'boolean') throw new Error(`${stage}: fast는 true 또는 false다.`);
    }
  }
  return settings;
}

// 파일이 없거나 비어 있으면 {}(release 기본)이다. 읽기만으로 파일을 만들지 않는다.
// 깨진 내용은 조용히 무시하지 않고 위치와 원인을 담아 던진다.
function load(file = settingsPath()) {
  if (!file) return { path: null, sha256: null, settings: {} };
  let raw;
  try { raw = fs.readFileSync(file); }
  catch (e) { if (e.code === 'ENOENT') return { path: file, sha256: null, settings: {} }; throw new Error(`로컬 단계 설정을 읽지 못했다(${file}): ${e.message}`); }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const text = raw.toString('utf8').replace(/^﻿/, '');
  if (!text.trim()) return { path: file, sha256, settings: {} };
  try { return { path: file, sha256, settings: shape(JSON.parse(text)) }; }
  catch (e) { throw new Error(`로컬 단계 설정이 올바르지 않아 위임하지 않는다(${file}): ${e.message} 'stage-settings show'로 확인하고 고치거나 'stage-settings reset'으로 비운다.`); }
}

// 읽기부터 교체까지 잠금 파일로 직렬화한다. 잠금 내용은 "pid:고유값"이며 자신이 쓴 잠금만 지운다.
// 소유 프로세스가 사라졌거나 60초 넘은 잠금은 회수하되, 회수 보호 파일(.reclaim)을 잡은 한 작성자만
// 처음 본 잠금이 그대로인지 다시 확인한 뒤 지운다. 그 사이 다른 작성자가 회수해 새 잠금을 얻었으면 지우지 않고 기다린다.
const staleAfter = 60000;
function reclaim(lock, seen) {
  const guard = `${lock}.reclaim`;
  try { fs.writeFileSync(guard, String(process.pid), { flag: 'wx' }); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let age = 0;
    try { age = Date.now() - fs.statSync(guard).mtimeMs; } catch { /* 방금 풀렸다 */ }
    // 회수 보호는 읽기·삭제 한 번만 잡는다. 오래 남았으면 회수 중 비정상 종료한 것이므로 자동으로 지우지 않고 알린다.
    if (age > staleAfter) throw new Error(`단계 설정 잠금 회수가 중단된 흔적이 있다(${guard}). 다른 stage-settings 명령이 없을 때 이 파일을 지운 뒤 다시 실행한다.`);
    return false;
  }
  try {
    let current;
    try { current = fs.readFileSync(lock, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return true; throw e; }
    if (current !== seen) return false;
    fs.rmSync(lock, { force: true });
    return true;
  } finally { fs.rmSync(guard, { force: true }); }
}
function acquire(lock, wait) {
  const token = `${process.pid}:${randomUUID()}`;
  for (const end = Date.now() + wait; ;) {
    try { fs.writeFileSync(lock, token, { flag: 'wx' }); return token; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let seen = null, stale = false;
      try {
        seen = fs.readFileSync(lock, 'utf8');
        const owner = Number(seen.split(':')[0]);
        if (Number.isInteger(owner) && owner > 0) { try { process.kill(owner, 0); } catch (k) { stale = k.code === 'ESRCH'; } }
        if (Date.now() - fs.statSync(lock).mtimeMs > staleAfter) stale = true;
      } catch { /* 방금 풀렸다 */ }
      if (stale && reclaim(lock, seen)) continue;
      if (Date.now() > end) throw new Error(`다른 단계 설정 변경이 진행 중이다(${lock}). 잠시 뒤 다시 실행한다.`);
      pause(50);
    }
  }
}
function release(lock, token) {
  try { if (fs.readFileSync(lock, 'utf8') === token) fs.rmSync(lock, { force: true }); } catch { /* 이미 없다 */ }
}

// 검증한 후보를 같은 폴더의 임시 파일에 쓰고 rename으로 바꾼다. 실패하면 직전 파일을 그대로 둔다.
function update(file, change, { wait = 10000 } = {}) {
  if (!file) throw new Error('로컬 단계 설정 위치가 없다. 설치된 release의 launcher로 실행하거나 HERDR_STAGE_SETTINGS를 지정한다.');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`, token = acquire(lock, wait);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const next = change();
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    renameRetry(tmp, file);
    return next;
  } finally { fs.rmSync(tmp, { force: true }); release(lock, token); }
}

module.exports = { stages, keys, settingsPath, shape, load, update, lock: { acquire, release, reclaim } };
