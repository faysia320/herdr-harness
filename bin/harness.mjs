#!/usr/bin/env node
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { runTree } from '../core/process.js';
import { needsPreparation, preparationStatus, withPreparation } from '../core/preparation.mjs';
import { tryRecordMetric } from '../core/metrics.mjs';
const require = createRequire(import.meta.url);
const { binding } = require('../adapters/runtime.cjs');
const { qaGate, nextPlan } = require('../core/qa-gate.cjs');
const controller = new AbortController(), stop = () => controller.abort();
const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
for (const signal of signals) process.on(signal, stop);
try {
  const [flag, file, ...args] = process.argv.slice(2);
  if (flag !== '--binding' || !file || !args.length) throw new Error('사용법: node bin/harness.mjs --binding 로컬연결.json <기존 CLI 명령>');
  const b = binding(file);
  if (!Array.isArray(b.command) || !b.command.length || !b.cwd) throw new Error('adapter 실행 설정이 없다.');
  if (b.timeout !== undefined && !(Number.isInteger(b.timeout) && b.timeout > 0 && b.timeout <= 2147483647)) throw new Error('연결 설정의 timeout은 1~2147483647 범위의 정수(ms)여야 한다.');
  if (args[0] === 'preparation-status') console.log(JSON.stringify(preparationStatus(), null, 2));
  else if (args[0] === 'stage-settings') {
    // release 밖 로컬 단계 설정. 모든 저장소가 같은 store의 파일을 읽고, 다음 위임부터 적용한다.
    const api = require(join(b.release, 'core/execution-policy.cjs'));
    if (!api.stageSettings) throw new Error('고정 release가 로컬 단계 설정을 지원하지 않는다. 새 release를 설치한 뒤 재시도한다.');
    const [, action, ...rest] = args;
    const stage = rest[0] && !rest[0].startsWith('--') ? rest.shift() : undefined;
    const patch = {};
    const flags = { '--cli': 'cli', '--model': 'model', '--effort': 'effort', '--fast': 'fast' };
    if (action !== 'set' && rest.length) throw new Error(`stage-settings ${action}은 추가 인자를 받지 않는다: ${rest.join(' ')}`);
    for (let i = 0; i < rest.length; i += 2) {
      const key = flags[rest[i]], value = rest[i + 1];
      if (!key || value === undefined || Object.hasOwn(patch, key)) throw new Error(`알 수 없거나 중복·값 없는 옵션: ${rest[i]} (허용: --cli --model --effort --fast on|off)`);
      if (key === 'fast' && !['on', 'off'].includes(value)) throw new Error('--fast는 on 또는 off다.');
      patch[key] = key === 'fast' ? value === 'on' : value;
    }
    if (action === 'show' && stage) throw new Error('stage-settings show는 단계 인자를 받지 않는다.');
    const result = api.stageSettings(action, stage, patch);
    console.log(JSON.stringify(action === 'show' ? result : { ...result, note: '다음 위임부터 적용한다. 진행 중 실행은 바뀌지 않는다.' }, null, 2));
    if (result.valid === false) process.exitCode = 2;
  } else {
    const publisher = args[0] === 'publisher-command';
    if (publisher && (args.length !== 2 || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args[1])))
      throw new Error('사용법: publisher-command <업무 ID>');
    const adapterArgs = publisher ? ['show', args[1]] : args;
    const execute = async () => {
      if (JSON.stringify(binding(file)) !== JSON.stringify(b)) throw new Error('준비 대기 중 연결 설정이 바뀌었다. 새 binding의 launcher로 다시 실행한다.');
      // 순서 대기에는 실행 한도를 소비하지 않는다. 조회·결정 명령은 준비 슬롯을 잡지 않는다.
      const env = { ...process.env, HERDR_HARNESS_ENTRY_BINDING: resolve(file), HERDR_HARNESS_ENTRY_PID: String(process.pid) };
      const call = (list) => runTree(b.command[0], [...b.command.slice(1), ...list], { cwd: b.cwd, env, timeout: b.timeout ?? 600000, signal: controller.signal });
      // HERDR_QA_GATE=off는 점검 자체가 잘못됐을 때 Lead가 한 번 우회하는 비상구다.
      if (process.env.HERDR_QA_GATE === 'off') return call(adapterArgs);
      // QA 위임은 main 겹침과 검사 차례를 먼저 본다. 준비 슬롯 안이라 두 감시기가 동시에 QA를 띄우지 못한다.
      const dispatch = async (list) => {
        const [, id, stage] = list;
        if (!id || (stage && !stage.startsWith('-') && stage !== 'qa')) return call(list);
        const gate = qaGate(b, resolve(file), id);
        if (gate.action === 'wait') return { code: 2, stdout: '', stderr: `QA 차례 대기: ${gate.reason}\n` };
        if (gate.action === 'requalify') {
          const r = await call(['requalify', gate.id, '--evidence', gate.reason]);
          return r.code === 0 ? { code: 2, stdout: '', stderr: `QA 재구현 전환: ${gate.reason}. 최신 기준 브랜치를 반영하는 구현부터 다시 한다.\n` } : r;
        }
        const r = await call(list);
        return gate.warn ? { ...r, stderr: `경고: QA를 띄웠지만 이미 겹쳐 결과를 쓰지 못할 수 있다: ${gate.warn}\n` + r.stderr } : r;
      };
      if (args[0] === 'dispatch') return dispatch(args);
      const plan = args[0] === 'next' && args.includes('--go') ? nextPlan(resolve(file)) : null;
      if (!plan) return call(adapterArgs);
      // QA 대기 업무가 있으면 한 건씩 위임해 QA가 둘 이상 함께 시작하지 않게 한다. 상한·의존성·겹침은 adapter dispatch가 그대로 판정한다.
      const dispatched = [], waiting = [];
      for (const { id, stage } of plan) {
        const r = await dispatch(b.project === 'herdr-harness' ? ['dispatch', id] : ['dispatch', id, stage]);
        if (r.code === 0) dispatched.push({ id, stage });
        else waiting.push({ id, stage, wait: (r.stderr || r.stdout).trim().slice(0, 500) });
      }
      return { code: 0, stderr: '', stdout: JSON.stringify({ dispatched, waiting, note: 'QA 대기 업무가 있어 한 건씩 위임했다. 게시 목록은 --go 없는 next로 본다.' }, null, 2) + '\n' };
    };
    let r, timing;
    try {
      r = needsPreparation(args)
        ? await withPreparation({ project: b.project, cwd: b.cwd, command: args[0] }, execute, { signal: controller.signal, onTiming: (t) => { timing = t; } })
        : await execute();
    } finally {
      // 순서 대기와 슬롯 점유를 나눠 남긴다. 결과 없이 끝나면 취소는 130, 그 밖의 예외는 null이다.
      if (timing) tryRecordMetric('preparation', { project: String(b.project ?? 'unknown'), command: args[0], ...timing, exit: r?.code ?? (controller.signal.aborted ? 130 : null) });
    }
    process.stderr.write(r.stderr);
    if (publisher && r.code === 0) {
      if (JSON.stringify(binding(file)) !== JSON.stringify(b)) throw new Error('조회 중 연결 설정이 바뀌었다. 새 launcher로 다시 실행한다.');
      const { publisherCommand } = require(join(b.release, 'core/execution-policy.cjs'));
      console.log(JSON.stringify({ ...publisherCommand(JSON.parse(r.stdout), b.project, args[1]), releaseHash: b.manifestHash }, null, 2));
    } else process.stdout.write(r.stdout);
    process.exitCode = r.code;
  }
} catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = e.name === 'AbortError' ? 130 : 2; }
finally { for (const signal of signals) process.removeListener(signal, stop); }
