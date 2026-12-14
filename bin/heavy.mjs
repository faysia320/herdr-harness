import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { slotRoot, acquire, release, status, holderLabel } from '../core/heavy-slots.mjs';
import { cacheMode, contentTree, cacheKey, lookup, store } from '../core/heavy-cache.mjs';
import { tryRecordMetric, commandLabel } from '../core/metrics.mjs';

// 사용법: node heavy.mjs -- <명령>  (전체 시험·빌드를 공용 슬롯 안에서 실행)
//         node heavy.mjs status
// 같은 작업 폴더·내용·명령이 24시간 안에 통과했으면 슬롯을 잡지 않고 생략한다(HERDR_HEAVY_CACHE=0 끔, refresh 강제 실행).
const policy = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../policy/execution.json'), 'utf8'));
const slots = policy.resources.heavy_slots, dir = slotRoot();
const args = process.argv.slice(2);

if (args[0] === 'status') console.log(JSON.stringify({ dir, slots: status(dir, slots) }, null, 2));
else {
  const command = (args[0] === '--' ? args.slice(1) : args).join(' ').trim();
  if (!command) { console.error('사용법: node heavy.mjs -- <명령> | node heavy.mjs status'); process.exit(2); }
  const info = { pid: process.pid, cwd: process.cwd(), command, started: new Date().toISOString() };
  const label = commandLabel(command);
  // 명령 원문(인라인 환경변수·인증 인자 포함 가능)은 남기지 않고 작업 이름만 기록한다.
  const record = (data) => tryRecordMetric('heavy', { cwd: info.cwd, label, ...data });

  let mode = cacheMode(), key = null, tree = null, keyMs;
  if (mode !== 'off') {
    const t = Date.now();
    tree = contentTree(info.cwd);
    keyMs = Date.now() - t;
    if (tree) key = cacheKey({ cwd: info.cwd, command, tree });
    else mode = 'off';
  }
  const hit = mode === 'on' && key ? lookup(key) : null;
  if (hit) {
    const ago = Math.round((Date.now() - hit.at) / 60000);
    console.error(`[heavy] 같은 작업 폴더·내용(tree ${tree.slice(0, 12)})·명령이 ${ago}분 전 통과했다(exit 0, ${Math.round(hit.run_ms / 1000)}초). 재실행을 생략한다. 다시 돌리려면 HERDR_HEAVY_CACHE=refresh.`);
    record({ wait_ms: 0, run_ms: 0, exit: 0, cache: 'hit', key_ms: keyMs });
    process.exit(0);
  }

  const queued = Date.now();
  const slot = await acquire(dir, slots, info, {
    onWait: (waited, holders) => {
      if (waited % 60000) return;
      const busy = holders.filter((h) => !h.free).map(holderLabel).join(' / ');
      console.error(`[heavy] 슬롯 ${slots}개가 모두 사용 중이라 대기한다(${waited / 1000}초 경과): ${busy}`);
    },
  });
  console.error(`[heavy] 슬롯 ${slot.index + 1}/${slots}에서 실행: ${command}`);
  const started = Date.now();
  const child = spawn(command, { shell: true, stdio: 'inherit', windowsHide: true });
  const stop = () => child.kill();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, stop);
  const finish = (code) => {
    release(slot);
    const runMs = Date.now() - started;
    // 실행 중 내용이 바뀌었으면 어느 내용의 통과인지 알 수 없으므로 저장하지 않는다.
    if (code === 0 && key && contentTree(info.cwd) === tree) {
      try { store(key, { at: Date.now(), run_ms: runMs, label }); } catch (error) { console.error(`[heavy] 통과 캐시 저장 실패: ${error.message}`); }
    }
    record({ slot: slot.index, wait_ms: started - queued, run_ms: runMs, exit: code, cache: key ? (mode === 'refresh' ? 'refresh' : 'miss') : 'off', ...(keyMs === undefined ? {} : { key_ms: keyMs }) });
    process.exit(code);
  };
  child.on('error', (error) => { console.error(error.message); finish(1); });
  child.on('exit', (code, signal) => finish(code ?? (signal ? 1 : 0)));
}
