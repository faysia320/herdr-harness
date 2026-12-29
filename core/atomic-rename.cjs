// 원자 저장의 마지막 단계(임시 파일 → 대상 rename) 공용 도우미. 임시 파일 생성·정리는 호출자가 맡는다.
// Windows에서 다른 프로세스(백신·색인·편집기)가 대상 파일을 잠시 열고 있으면 rename이 EPERM·EACCES·EBUSY로 실패한다.
// 그 경우만 100ms 간격으로 최대 20회(약 2초) 다시 시도하고, 끝내 실패하면 마지막 오류를 던진다. 다른 오류는 바로 던진다.
const fs = require('node:fs');

const transient = new Set(['EPERM', 'EACCES', 'EBUSY']);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function renameRetry(from, to, { retries = 20, delay = 100 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (e) { if (!transient.has(e.code) || attempt >= retries) throw e; pause(delay); }
  }
}

// 폴더 삭제 공용 도우미. Windows의 Node 24 rmSync는 maxRetries·retryDelay를 줘도 기다리지 않고 바로 EPERM으로 끝난다.
// 다른 프로세스가 폴더를 잠시 잡은 경우만 직접 기다리며 다시 지우고, 끝내 실패하면 마지막 오류를 던진다.
function removeRetry(dir, { retries = 100, delay = 100, remove = fs.rmSync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { remove(dir, { recursive: true, force: true }); return; }
    catch (e) { if (!(transient.has(e.code) || e.code === 'ENOTEMPTY') || attempt >= retries) throw e; pause(delay); }
  }
}

// mkdtemp로 만든 임시 폴더 정리. 이름이 매번 달라 남아도 다음 실행에 섞이지 않는다.
// 약 2초 기다려도 못 지우면 경고만 남긴다. 이미 끝난 계산·게시 결과를 정리 실패로 버리지 않는다.
function removeScratch(dir, { retries = 20, ...options } = {}) {
  try { removeRetry(dir, { retries, ...options }); return true; }
  catch (e) { console.error(`임시 폴더를 지우지 못해 남긴다(${e.code}): ${dir}`); return false; }
}

module.exports = { renameRetry, removeRetry, removeScratch };
