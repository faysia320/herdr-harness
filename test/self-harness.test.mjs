import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { build, root } from '../scripts/build.mjs';
import { adapter, git, samePath } from '../.agents/harness/repository.mjs';
import { archiveKeep } from '../.agents/harness/cleanup.mjs';
import { closeTerminal, reclaimTerminals } from '../.agents/harness/terminals.mjs';
import { atomic } from '../.agents/harness/ledger.mjs';

const frozenRelease = process.env.HH_TEST_PINNED_RELEASE;
const built = frozenRelease ? { release: frozenRelease, manifestHash: frozenRelease.split(/[\\/]/).at(-1) } : build();
const prefix = ['.agents/harness', 'adapters/runtime.cjs', '.gitignore', 'package.json', 'bin/harness.mjs',
  'core/process.js', 'core/preparation.mjs', 'core/metrics.mjs', 'core/dev14.cjs', 'core/version-files.cjs'];
// 검증 계획 실행 위치 분류·해소 결정 주입 표지. HH_TEST_PINNED_RELEASE가 이전 release면 기존 계획 형식으로 분기한다.
const scopedRelease = createRequire(import.meta.url)(join(built.release, 'core/workflow.cjs')).planScopeVersion === 1;
// QA 보고서 limitations(남는 한계)를 남은 검증에 싣는 release인지. 이전 release는 계획 항목만 돌려준다.
const limitsRelease = createRequire(import.meta.url)(join(built.release, 'core/workflow.cjs')).remainingVerification?.length >= 2;
// HH 자체 QA의 바뀐 파일 시험 행. 전체 suite·QA runner 전용 hh-suite 행은 더 이상 선언하지 않는다.
const focusedRow = (criteria = ['AC1']) => ({ id: 'hh-focused', location: 'independent-qa', executor: 'node-test', command: 'node --test test/tracked.test.mjs', criteria });
const focusedPlan = run => ({ run, version: 2, criteria: ['AC1'], checks: ['hh-focused'], ...(scopedRelease ? { checkScopes: [focusedRow()] } : {}) });
const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

// 기능 일부를 뺀 release 사본. manifest를 다시 만들어 binding 검증은 통과한다.
function patchedRelease(t, change) {
  const dir = mkdtempSync(join(tmpdir(), 'hh-legacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  cpSync(built.release, dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  change(dir, manifest);
  const raw = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(join(dir, 'manifest.json'), raw);
  return { release: dir, manifestHash: adapter.hash(raw) };
}
// 정리 모듈이 없는 release(현재 고정 설치본과 같은 상태).
const legacyRelease = t => patchedRelease(t, (dir, manifest) => {
  rmSync(join(dir, 'core/worktree-cleanup.cjs'), { force: true });
  delete manifest.files['core/worktree-cleanup.cjs'];
});
// 실행 위치 분류·해소 결정 조회가 없는 release. 표지와 새 진입점을 지우고, 결정함은 새 조회를 모르는 쓰기 명령으로 받아 거부한다.
// 표지만 지운 사본과 달리 어댑터가 새 조회를 부르면 위임이 실패하므로 «호출하지 않음»을 증명한다.
const preScopeRelease = t => patchedRelease(t, (dir, manifest) => {
  const edit = (file, change) => {
    const bytes = Buffer.from(change(readFileSync(join(dir, file), 'utf8')));
    writeFileSync(join(dir, file), bytes);
    manifest.files[file] = adapter.hash(bytes);
  };
  edit('core/workflow.cjs', text => text + "\nfor (const name of ['planScopeVersion', 'freezePlan', 'remainingVerification', 'missingRemaining']) delete module.exports[name];\n");
  edit('core/decision-store.js', text => text.replaceAll("action === 'resolved-for-task'", "action === 'pre-scope'"));
  // 보정 전송 도구 이전 release다.
  rmSync(join(dir, 'bin/send.mjs'), { force: true });
  delete manifest.files['bin/send.mjs'];
});
const refExists = (repo, branch) => spawnSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/' + branch], { cwd: repo }).status === 0;

// 임시 저장소에 자체 어댑터를 복사하고 가짜 Herdr로 Lead·위임 터미널을 흉내 낸다. 실제 삭제는 이 저장소 안에서만 일어난다.
async function setup(t) {
  const fixture = {};
  const repo = mkdtempSync(join(tmpdir(), 'hh-flow-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const relative of prefix) {
    const dest = join(repo, relative);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(root, relative), dest, { recursive: true });
  }
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'HH fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/faysia320/herdr-harness.git');
  writeFileSync(join(repo, 'tracked.txt'), 'base\n');
  git(repo, 'add', '--', ...prefix, 'tracked.txt');
  git(repo, 'commit', '-m', 'fixture base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/main', base);
  const state = join(repo, '.local/hh-harness'), binding = join(state, 'harness-binding.json');
  const cliPath = join(repo, '.agents/harness/hh.mjs');
  writeJson(binding, { version: 1, project: 'herdr-harness', release: built.release, manifestHash: built.manifestHash, cwd: repo,
    command: [process.execPath, cliPath], adapterConfig: join(repo, '.agents/harness/config.json') });
  const { main } = await import(pathToFileURL(cliPath));
  const sessions = new Map([['t-lead', { state: 'live' }], ['t-other', { state: 'live' }]]);
  const launches = [], kills = [], removes = [];
  function herdr(cwd, args) {
    assert.ok(samePath(cwd, repo));
    if (args[0] === 'get') {
      const failure = fixture.lookupFails?.(args[1]);
      if (failure) throw new Error(typeof failure === 'string' ? failure : 'fixture hc unavailable');
      return sessions.get(args[1]) ?? null;
    }
    if (args[0] === 'kill') {
      kills.push(args[1]);
      const session = sessions.get(args[1]);
      if (!session.keep) session.state = 'finished';
      return session;
    }
    if (args[0] === 'rm') {
      removes.push(args[1]);
      const session = sessions.get(args[1]);
      assert.notEqual(session?.state, 'live');
      for (const [key, value] of sessions) if (value === session) sessions.delete(key);
      return {};
    }
    assert.equal(args[0], 'run');
    launches.push(args);
    const labels = Object.fromEntries(args.filter(a => /^harness\./.test(a)).map(a => a.split('=')));
    const address = 'stage-' + launches.length;
    const session = { address, state: 'live', labels };
    sessions.set(address, session);
    sessions.set(args[args.indexOf('--name') + 1], session);
    return session;
  }
  const run = (args, terminal = 't-lead', options = {}) => main(args.split(' '), { cwd: repo, terminal, herdr, ...options });
  const ledgerFile = join(state, 'ledger.json'), eventsFile = join(state, 'events.jsonl');
  const stored = () => [readFileSync(ledgerFile, 'utf8'), readFileSync(eventsFile, 'utf8')];
  const close = (id, evidence, terminal = 't-lead') => main(['flow-close', id, ...(evidence === undefined ? [] : ['--evidence', evidence])],
    { cwd: repo, terminal, herdr });
  const refused = async (action, pattern) => {
    const before = stored();
    await assert.rejects(action, pattern);
    assert.deepEqual(stored(), before);
  };
  const launcher = join(repo, '.agents/harness/launch.mjs');
  const viaLauncher = (...args) => spawnSync(process.execPath, [launcher, '--binding', binding, ...args],
    { cwd: repo, encoding: 'utf8', windowsHide: true });
  return Object.assign(fixture, { repo, base, state, binding, main, sessions, launches, kills, removes, herdr, run, ledgerFile, eventsFile, stored, close, refused,
    launcher, viaLauncher, ledger: () => JSON.parse(readFileSync(ledgerFile, 'utf8')),
    edit: change => { const value = JSON.parse(readFileSync(ledgerFile, 'utf8')); change(value); writeFileSync(ledgerFile, JSON.stringify(value, null, 2) + '\n'); } });
}

test('HH fixture: launcher, Lead ownership, stage collection, frozen QA, commit and decision gates', async t => {
  const fixture = await setup(t);
  const { repo, base, state, binding, main, sessions, launches, herdr, run, ledgerFile, stored, close, refused, launcher, viaLauncher } = fixture;
  const who = viaLauncher('whoami');
  assert.equal(who.status, 0, who.stderr);
  assert.equal(JSON.parse(who.stdout).releaseHash, built.manifestHash);
  const foreign = join(repo, '.local/foreign/harness-binding.json');
  writeJson(foreign, { ...JSON.parse(readFileSync(binding)), project: 'foreign' });
  const launchForeign = spawnSync(process.execPath, [launcher, '--binding', foreign, 'whoami'], { cwd: repo, encoding: 'utf8' });
  assert.equal(launchForeign.status, 2);
  const rawForeign = spawnSync(process.execPath, [join(built.release, 'bin/harness.mjs'), '--binding', foreign, 'whoami'],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, HERDR_HARNESS_ENTRY_BINDING: binding, HERDR_HARNESS_ENTRY_PID: String(process.pid) } });
  assert.equal(rawForeign.status, 2);
  const foreignThroughCommon = spawnSync(process.execPath, [join(repo, 'bin/harness.mjs'), '--binding', foreign, 'whoami'],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, HERDR_HARNESS_ENTRY_BINDING: binding, HERDR_HARNESS_ENTRY_PID: String(process.pid) } });
  assert.equal(foreignThroughCommon.status, 2);
  await run('recover');
  assert.equal(viaLauncher('decision', 'list').status, 0);
  await assert.rejects(run('recover', 't-other'), /기존 Lead/);
  fixture.lookupFails = address => address === 't-lead';
  await assert.rejects(run('recover', 't-other'), /unavailable/);
  fixture.lookupFails = null;
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Update the fixture accurately.\n');
  const add = ['add','--title','Fixture','--desc-file',request,'--workflow','v2','--kind','feature','--slug','fixture','--authorization','Fixture authorization'];
  await assert.rejects(main(add, { cwd: repo, terminal: 't-other', herdr }), /살아 있는 Lead/);
  const task = await main(add, { cwd: repo, terminal: 't-lead', herdr });
  assert.equal(task.state, 'QUEUED');
  assert.equal(task.base, base);
  await assert.rejects(main(add, { cwd: repo, terminal: 't-lead', herdr }), /동일|같은 업무/);
  assert.equal(viaLauncher('publisher-command', task.id).status, 2);
  const research = (await run('next --go')).run;
  assert.equal(research.model, 'gpt-6.2-astra');
  await assert.rejects(run('dispatch ' + task.id), /위임 가능한/);
  await assert.rejects(run('collect ' + task.id), /아직 실행 중/);
  writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'fixture AC1 and suite', planned_files: ['tracked.txt'] });
  const plan = focusedPlan(research.token);
  writeJson(join(research.dir, 'verification-plan.json'), { ...plan, checks: ['hh-focused','hh-focused'] });
  await assert.rejects(run('collect ' + task.id), /필수 검사 ID/);
  if (scopedRelease) {
    // 새 release의 동결은 실행 위치 분류가 없는 기존 형식 계획을 받지 않는다.
    const { checkScopes, ...legacyPlan } = plan;
    writeJson(join(research.dir, 'verification-plan.json'), legacyPlan);
    await refused(() => run('collect ' + task.id), /실행 위치 분류/);
  }
  writeJson(join(research.dir, 'verification-plan.json'), plan);
  assert.equal((await run('collect ' + task.id)).state, 'READY_TO_IMPLEMENT');
  // 정상 수집 뒤 그 회차의 위임 터미널을 닫고 finished를 확인하면 hc rm으로 목록에서도 지운다.
  const closedResearch = fixture.ledger().tasks[task.id].runs[0].x_terminal;
  assert.deepEqual([sessions.has(research.terminal), closedResearch.outcome, closedResearch.after, closedResearch.removed], [false, 'killed', 'finished', true]);
  assert.deepEqual(fixture.removes, [research.terminal]);
  await refused(() => close(task.id, 'fixture exception'), /게시 대기/);
  const implementation = (await run('dispatch ' + task.id)).run;
  assert.equal(implementation.model, 'claude-opus-5-5');
  // 구현·수리 지시서는 바뀐 파일 시험만 요구하고 전체 suite를 요구하지 않는다.
  assert.match(promptOf(implementation), /changed-file tests only: run node --test with the literal test files that cover the changed modules/);
  assert.match(promptOf(implementation), /Never run the full suite, a wildcard, heavy\.mjs, Docker or the QA receipt issuer\. If no test covers the change, run a Git read command/);
  const target = join(task.worktree, 'tracked.txt');
  writeFileSync(target, 'candidate\n');
  writeFileSync(join(task.worktree, 'outside.txt'), 'out of scope\n');
  writeJson(join(implementation.dir, 'implement.json'), { run: implementation.token, verdict: 'DONE', summary: 'fixture implementation',
    checks: [{ command: 'fixture validation', exit: 0 }, { command: 'for QA', exit: null }] });
  await assert.rejects(run('collect ' + task.id), /예정 경로 밖/);
  rmSync(join(task.worktree, 'outside.txt'));
  // 산출물을 쓴 뒤에도 턴을 이어 가는 에이전트는 수집해도 닫지 않는다.
  sessions.get(implementation.terminal).status = { state: 'working' };
  const implemented = await run('collect ' + task.id);
  const kept = implemented.runs[1].x_terminal;
  assert.deepEqual([kept.outcome, sessions.get(implementation.terminal).state], ['kept', 'live']);
  assert.match(kept.reason, /작업 중/);
  // kill로 끝나지 않는 터미널(keep 등)은 다음 위임 때 다시 닫아도 still-live로 남는다.
  sessions.get(implementation.terminal).keep = true;
  await refused(() => close(task.id, 'fixture exception'), /게시 대기/);
  writeJson(join(research.dir, 'verification-plan.json'), { ...plan, criteria: ['replaced'] });
  const qa = (await run('dispatch ' + task.id)).run;
  assert.equal(qa.model, 'gpt-6.2-sol');
  // QA 지시서에는 QA runner·영수증 발급 명령이 없고, 동결한 명령을 Windows 후보에서 그대로 실행하게 한다.
  assert.doesNotMatch(promptOf(qa), /QA runner:|verify\.mjs/);
  assert.match(promptOf(qa), /run every frozen independent-QA command exactly as written in the candidate worktree on this Windows host/);
  assert.match(promptOf(qa), /No QA receipt, hh-suite log or Docker Linux run is required/);
  assert.notEqual(qa.terminal, implementation.terminal);
  assert.equal(fixture.ledger().tasks[task.id].runs[1].x_terminal.outcome, 'still-live');
  assert.ok(fixture.kills.includes(implementation.terminal));
  await refused(() => close(task.id, 'fixture exception'), /게시 대기/);
  const reportFile = join(qa.dir, 'verification.json');
  const report = { run: qa.token, version: 2, verdict: 'PASS', candidate: implemented.candidate.fingerprint, findings: [],
    criteria: [{ id: 'AC1', status: 'passed', evidence: 'fixture contents' }],
    checks: [{ id: 'hh-focused', command: 'node --test test/tracked.test.mjs', status: 'passed', evidence: 'fixture log' }] };
  writeJson(reportFile, { ...report, criteria: [{ ...report.criteria[0], id: 'replaced' }] });
  await assert.rejects(run('collect ' + task.id), /검증 누락/);
  writeJson(reportFile, { ...report, checks: [report.checks[0], report.checks[0]] });
  await assert.rejects(run('collect ' + task.id), /중복/);
  // 실패한 바뀐 파일 시험은 PASS로 수집하지 않는다.
  writeJson(reportFile, { ...report, checks: [{ ...report.checks[0], status: 'failed' }] });
  await assert.rejects(run('collect ' + task.id), /실패|failed|PASS/);
  writeJson(reportFile, report);
  writeFileSync(target, 'changed after dispatch\n');
  await assert.rejects(run('collect ' + task.id), /후보가 변경/);
  writeFileSync(target, 'candidate\n');
  // QA 실행 영수증·hh-suite 로그·envelope 없이 PASS를 수집한다.
  const collected = await run('collect ' + task.id);
  assert.equal(collected.x_flow.phase, 'publish');
  assert.equal(collected.x_flow.runner, undefined);
  assert.deepEqual([existsSync(join(qa.dir, 'hh-suite.log')), existsSync(join(task.worktree, 'target/hh-verify'))], [false, false]);
  assert.equal(sessions.has(qa.terminal), false);
  assert.ok((await main(['--help'])).commands.includes('flow-close'));
  assert.ok((await main(['--help'])).commands.includes('cleanup-worktree'));
  await refused(() => main(['flow-close', '--evidence', 'fixture exception'], { cwd: repo, terminal: 't-lead', herdr }), /위치 인자/);
  await refused(() => main(['flow-close', task.id, task.id, '--evidence', 'x'], { cwd: repo, terminal: 't-lead', herdr }), /위치 인자/);
  await refused(() => close(task.id, 'fixture exception', 't-other'), /살아 있는 Lead/);
  assert.equal(viaLauncher('flow-close', task.id, '--evidence', 'fixture exception').status, 2);
  await refused(() => close('HH-999', 'fixture exception'), /업무 ID/);
  await refused(() => close(task.id), /--evidence/);
  await refused(() => close(task.id, '   '), /--evidence/);
  writeFileSync(target, 'changed after QA\n');
  await refused(() => close(task.id, 'fixture exception'), /QA 이후 후보/);
  writeFileSync(target, 'candidate\n');
  const verifiedLedger = readFileSync(ledgerFile, 'utf8');
  const forged = [
    [t => { t.x_flow.delivery = { pr: 7 }; }, /PR이 연결되지 않은/],
    [t => { t.x_flow.phase = 'ci'; }, /PR이 연결되지 않은/],
    [t => { t.state = 'BLOCKED'; t.x_flow.phase = 'delivery-blocked'; }, /PR이 연결되지 않은/],
    [t => { t.pending = 'qa'; }, /PR이 연결되지 않은/],
    [t => { t.x_flow.verification.verdict = 'FAIL'; }, /독립 QA PASS/],
    [t => { t.x_flow.verification.candidate = 'other'; }, /독립 QA PASS/],
    [t => { delete t.candidate.tree; }, /독립 QA PASS/],
  ];
  for (const [change, pattern] of forged) {
    const ledger = JSON.parse(verifiedLedger);
    change(ledger.tasks[task.id]);
    writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2) + '\n');
    await refused(() => close(task.id, 'fixture exception'), pattern);
  }
  writeFileSync(ledgerFile, verifiedLedger);
  assert.equal(JSON.parse(viaLauncher('publisher-command', task.id).stdout).model, 'gpt-6-luna');
  const question = join(repo, '.local/question.json');
  writeJson(question, { task: task.id.toLowerCase(), question: 'Fixture decision?', source: 'isolated fixture' });
  await main(['decision','request','fixture','--file',question], { cwd: repo, terminal: 't-lead', herdr });
  await refused(() => close(task.id, 'fixture exception'), /미해소/);
  await assert.rejects(run('publish-check ' + task.id, 't-other'), /미해소/);
  const answer = join(repo, '.local/answer.json');
  writeJson(answer, { quote: 'Fixture answer', source: 'isolated fixture input' });
  await main(['decision','resolve','fixture','--file',answer,'--revision','1'], { cwd: repo, terminal: 't-lead', herdr });
  // PASS한 QA 지시서에 없던 결정이다. Lead가 계획 영향 없음을 기록하기 전에는 게시·예외 종결하지 않는다.
  await assert.rejects(run('publish-check ' + task.id, 't-other'), /QA 이후 해소된 결정의 계획 영향을 판정하지 않았다: fixture revision 2/);
  await refused(() => close(task.id, 'fixture exception'), /QA 이후 해소된 결정/);
  const reviewed = await run('flow-resume ' + task.id + ' --decision fixture --revision 2 --evidence no-plan-impact');
  assert.deepEqual([reviewed.state, reviewed.phase, reviewed.reviewed.id, reviewed.reviewed.revision], ['QA', 'publish', 'fixture', 2]);
  const allowed = await run('publish-check ' + task.id, 't-other');
  // HH는 QA 실행 영수증을 쓰지 않으므로 envelope 줄을 돌려주지 않는다.
  assert.deepEqual([allowed.allowed, allowed.qaReceipt], [true, undefined]);
  git(task.worktree, 'add', '--', 'tracked.txt');
  git(task.worktree, 'commit', '-m', 'verified candidate');
  const proof = await run('publish-check ' + task.id + ' --committed', 't-other');
  assert.equal(proof.committed.tree, implemented.candidate.tree);
  git(task.worktree, 'update-index', '--chmod=+x', 'tracked.txt');
  git(task.worktree, 'commit', '-m', 'different mode');
  await assert.rejects(run('publish-check ' + task.id + ' --committed', 't-other'), /tree와 독립 QA|미커밋|mode/);
  git(task.worktree, 'reset', '--hard', base);
  writeFileSync(target, 'candidate\n');
  await refused(() => run('cleanup-worktree ' + task.id), /DONE 업무만/);
  // 정리 모듈이 없는 옛 release로 종결해도 DONE과 예외 근거는 남고, 정리 실패 사유와 재시도 명령을 돌려준다.
  const pinned = readFileSync(binding, 'utf8');
  writeJson(binding, { ...JSON.parse(pinned), ...legacyRelease(t) });
  const events = stored()[1].split('\n').length;
  // DONE 직후 자동 정리와 Lead 재시도가 공통 정리에 넘기는 내용 확인 한도를 기록한다.
  const { adapter: used } = await import(pathToFileURL(join(repo, '.agents/harness/repository.mjs')));
  const limits = [], forward = used.worktreeCleanup;
  used.worktreeCleanup = (file, input) => { limits.push(input.task.limits); return forward(file, input); };
  t.after(() => { used.worktreeCleanup = forward; });
  const closed = await close(task.id, '  사용자 승인 fixture: PR 없는 검증 업무  ');
  const saved = JSON.parse(readFileSync(ledgerFile, 'utf8')).tasks[task.id];
  const last = saved.history.at(-1);
  assert.deepEqual(closed.closure, { kind: 'policy-exception', at: last.at, terminal: 't-lead',
    evidence: '사용자 승인 fixture: PR 없는 검증 업무', previousPhase: 'publish', qaVerdict: 'PASS' });
  assert.deepEqual([saved.state, saved.pending, saved.awaiting, saved.x_flow.phase], ['DONE', null, null, 'closed']);
  assert.deepEqual([last.from, last.to, last.why], ['QA', 'DONE', '정책 예외 종결: 사용자 승인 fixture: PR 없는 검증 업무']);
  assert.deepEqual(saved.x_flow.closure, closed.closure);
  assert.deepEqual(last.closure, closed.closure);
  assert.equal(saved.x_flow.delivery ?? null, null);
  assert.equal(saved.x_flow.runner, undefined);
  const retry = 'node .agents/harness/launch.mjs cleanup-worktree ' + task.id;
  assert.deepEqual([closed.cleanup.status, closed.cleanup.retry, saved.x_cleanup.status], ['failed', retry, 'failed']);
  assert.match(closed.cleanup.reasons.join('\n'), /지원하지 않는다/);
  assert.ok(existsSync(task.worktree));
  assert.equal(stored()[1].split('\n').length, events + 2);
  assert.ok(archiveKeep(Object.values(fixture.ledger().tasks), new Set()).includes(task.id));
  writeFileSync(binding, pinned);
  // 종결 뒤 다시 닫아도 살아 있는 구현 회차의 터미널이 있으면 아무것도 지우지 않고 사유를 남긴다.
  const blocked = (await run('cleanup-worktree ' + task.id)).cleanup;
  assert.deepEqual([blocked.status, blocked.retry, fixture.ledger().tasks[task.id].x_cleanup.status], ['refused', retry, 'refused']);
  assert.match(blocked.reasons.join('\n'), new RegExp('살아 있는 위임 터미널.*' + implementation.terminal));
  assert.equal(readFileSync(target, 'utf8'), 'candidate\n');
  // 터미널 조회가 실패하면 상태를 알 수 없으므로 지우지 않는다.
  fixture.lookupFails = address => address === implementation.terminal;
  const unknown = (await run('cleanup-worktree ' + task.id)).cleanup;
  assert.equal(unknown.status, 'refused');
  assert.match(unknown.reasons.join('\n'), /확인하지 못했다.*unavailable/);
  assert.equal(readFileSync(target, 'utf8'), 'candidate\n');
  // hc가 제거된 터미널을 not_found로 알리면 없는 터미널로 본다.
  fixture.lookupFails = address => address === implementation.terminal && '{"error":{"kind":"not_found","message":"' + address + ' was removed"}}';
  // stat 정보(크기·mtime 초)가 같아 status가 숨긴 같은 길이 수정은 내용 해시로 찾아 지우지 않는다.
  const hidden = join(task.worktree, 'core/metrics.mjs'), original = readFileSync(hidden), stamp = new Date('2020-01-02T03:04:05.000Z');
  git(task.worktree, 'config', 'core.trustctime', 'false');
  git(task.worktree, 'config', 'core.checkStat', 'minimal');
  utimesSync(hidden, stamp, stamp);
  git(task.worktree, 'update-index', '-q', '--refresh');
  const changed = Buffer.from(original);
  changed[0] ^= 1;
  writeFileSync(hidden, changed);
  utimesSync(hidden, stamp, stamp);
  assert.equal(git(task.worktree, 'status', '--porcelain', '--', 'core/metrics.mjs'), '');
  const unseen = (await run('cleanup-worktree ' + task.id)).cleanup;
  assert.deepEqual([unseen.status, unseen.retry, fixture.ledger().tasks[task.id].x_cleanup.status], ['refused', retry, 'refused']);
  assert.match(unseen.reasons.join('\n'), /status에 나오지 않은 작업 사본 변경.*core\/metrics\.mjs/);
  assert.deepEqual([readFileSync(hidden), readFileSync(target, 'utf8')], [changed, 'candidate\n']);
  writeFileSync(hidden, original);
  utimesSync(hidden, stamp, stamp);
  // 재시도는 후보를 patch로 보존한 뒤 worktree를 지우고 예외 종결 브랜치는 남긴다.
  const cleaned = (await run('cleanup-worktree ' + task.id)).cleanup;
  fixture.lookupFails = null;
  sessions.get(implementation.terminal).state = 'finished';
  assert.equal(cleaned.status, 'done', cleaned.reasons.join('\n'));
  assert.equal(existsSync(task.worktree), false);
  assert.ok(refExists(repo, task.branch));
  assert.deepEqual([cleaned.branch.state, cleaned.patch.paths, cleaned.patch.tree], ['kept', ['tracked.txt'], implemented.candidate.tree]);
  assert.equal(adapter.hash(readFileSync(join(state, cleaned.patch.file))), cleaned.patch.sha256);
  // HH QA는 영수증(target/hh-verify/)을 남기지 않으므로 보관할 무시 파일이 없다.
  assert.deepEqual(Object.keys(cleaned.preserved.files), []);
  assert.equal(fixture.ledger().tasks[task.id].x_cleanup.status, 'done');
  assert.equal(archiveKeep(Object.values(fixture.ledger().tasks), new Set()).includes(task.id), false);
  const settled = stored();
  assert.deepEqual((await run('cleanup-worktree ' + task.id)).cleanup, cleaned);
  assert.deepEqual(stored(), settled);
  // 자동 정리는 watch-delivery 한 회(180초) 안에 들어가는 한도, Lead 재시도는 더 긴 한도다.
  assert.deepEqual(limits, [{ contentMs: 60000 }, ...Array(limits.length - 1).fill({ contentMs: 600000 })]);
  assert.equal(limits.length, 6);
  assert.equal((await run('flow-status ' + task.id, 't-other')).flow.closure.kind, 'policy-exception');
  await refused(() => close(task.id, 'fixture exception'), /게시 대기/);
  assert.equal(launches.length, 3);
  assert.equal(JSON.parse(readFileSync(binding)).project, 'herdr-harness');
});

test('수집 뒤 터미널 종료: 대장에 기록된 그 회차의 레이블이 맞는 터미널만 닫고 나머지는 사유를 남긴다', () => {
  const task = { id: 'HH-001' }, run = { terminal: 't-run', token: 'tok' }, ledger = { lead: { terminal: 't-lead' } };
  const labels = { 'harness.project': 'herdr-harness', 'harness.task': 'HH-001', 'harness.run': 'tok' };
  const calls = [];
  // kill 응답(kill)과 kill 뒤 재조회(after)를 따로 정한다. Error는 hc 실패로 던진다.
  const ctx = (session, { kill, after } = {}) => {
    let killed = false;
    return { herdr: args => {
      calls.push(args);
      const value = args[0] === 'kill' ? kill ?? { ...session, state: 'finished' } : killed ? after ?? { ...session, state: 'finished' } : session;
      killed ||= args[0] === 'kill';
      if (value instanceof Error) throw value;
      return value;
    } };
  };
  const close = (session, r = run, replies) => closeTerminal(ctx(session, replies), ledger, task, r);
  assert.deepEqual([close({ state: 'live', labels }).outcome, close({ state: 'live', labels }).after], ['killed', 'finished']);
  assert.deepEqual(calls.slice(0, 3).map(c => c.join(' ')), ['get t-run', 'kill t-run', 'get t-run']);
  // hc가 제거된 터미널을 not_found로 알리면 kill 실패여도 다시 조회해 제거를 확인한다.
  const removed = new Error('{"error":{"kind":"not_found","message":"t-run was removed"}}');
  const gone = close({ state: 'live', labels }, run, { kill: removed, after: removed });
  assert.deepEqual([gone.outcome, gone.after, gone.kill], ['killed', 'removed', removed.message]);
  assert.equal(close(removed).outcome, 'absent');
  // kill 뒤에도 살아 있거나 상태를 확인하지 못하면 killed로 보고하지 않는다.
  const stuck = close({ state: 'live', labels }, run, { kill: { state: 'live', labels }, after: { state: 'live', labels } });
  assert.equal(stuck.outcome, 'still-live');
  assert.match(stuck.reason, /살아 있다/);
  const refusedKill = close({ state: 'live', labels }, run, { kill: new Error('fixture kill refused'), after: { state: 'live', labels } });
  assert.deepEqual([refusedKill.outcome, refusedKill.kill], ['still-live', 'fixture kill refused']);
  const unknown = close({ state: 'live', labels }, run, { after: new Error('fixture hc unavailable') });
  assert.equal(unknown.outcome, 'unknown');
  assert.match(unknown.reason, /확인하지 못했다.*unavailable/);
  calls.length = 0;
  for (const [session, r, pattern] of [
    [{ state: 'live', labels }, { ...run, terminal: 't-lead' }, /Lead 터미널/],
    [{ state: 'live', labels: { ...labels, 'harness.task': 'HH-002' } }, run, /레이블/],
    [{ state: 'live', labels: { ...labels, 'harness.run': 'other' } }, run, /레이블/],
    [{ state: 'live' }, run, /레이블/],
    [new Error('fixture hc unavailable'), run, /unavailable/],
    [{ state: 'live', labels, status: { state: 'working' } }, run, /작업 중/],
    [{ state: 'live', labels }, { token: 'tok' }, /주소가 없다/],
  ]) {
    const result = close(session, r);
    assert.equal(result.outcome, 'kept');
    assert.match(result.reason, pattern);
  }
  assert.equal(calls.some(c => c[0] === 'kill'), false);
  assert.equal(close(null).outcome, 'absent');
  assert.equal(close({ state: 'finished', labels }).outcome, 'finished');
});

test('남겨 둔 위임 터미널 재회수: 다음 위임 직전과 FAILED 뒤 이전 회차의 kept 터미널을 닫고 지운 뒤 회차에 기록한다', async t => {
  const fixture = await setup(t);
  const { repo, main, herdr, run, sessions } = fixture;
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Reclaim kept terminals.\n');
  const task = await main(['add','--title','Reclaim','--desc-file',request,'--workflow','v2','--kind','bug-fix','--slug','reclaim','--authorization','fixture'],
    { cwd: repo, terminal: 't-lead', herdr });
  const research = (await run('next --go')).run;
  writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'fixture', planned_files: ['tracked.txt'] });
  writeJson(join(research.dir, 'verification-plan.json'), focusedPlan(research.token));
  sessions.get(research.terminal).status = { state: 'working' };
  await run('collect ' + task.id);
  assert.equal(fixture.ledger().tasks[task.id].runs[0].x_terminal.outcome, 'kept');
  assert.deepEqual([fixture.kills, fixture.removes], [[], []]);
  // 다음 위임 직전에는 그 회차가 끝났으므로 working이어도 닫고 hc rm으로 지운다.
  const implementation = (await run('next --go')).run;
  const reclaimed = fixture.ledger().tasks[task.id].runs[0].x_terminal;
  assert.deepEqual([reclaimed.outcome, reclaimed.after, reclaimed.removed, sessions.has(research.terminal)], ['killed', 'finished', true, false]);
  assert.deepEqual([fixture.kills, fixture.removes], [[research.terminal], [research.terminal]]);
  assert.equal(sessions.get(implementation.terminal).state, 'live');
  // FAILED로 끝난 업무의 남은 터미널은 다음 Lead 명령에서 닫는다. 레이블이 다른 터미널과 Lead는 닫지 않는다.
  sessions.set('t-foreign', { address: 't-foreign', state: 'live', labels: { 'harness.project': 'herdr-harness', 'harness.task': task.id, 'harness.run': 'other' } });
  fixture.edit(ledger => {
    const t = ledger.tasks[task.id], r = t.runs[1];
    Object.assign(r, { status: 'ended', outcome: 'BLOCKED', ended: r.started, x_terminal: { address: r.terminal, at: r.started, outcome: 'kept', reason: 'fixture' } });
    t.runs.push({ ...r, token: 'foreign', terminal: 't-foreign' }, { ...r, token: 'lead', terminal: 't-lead' });
    t.current = null;
    t.history.push({ at: r.started, from: t.state, to: 'FAILED', why: 'fixture' });
    t.state = 'FAILED';
  });
  await run('recover');
  const [failedRun, foreign, lead] = fixture.ledger().tasks[task.id].runs.slice(1).map(r => r.x_terminal);
  assert.deepEqual([failedRun.outcome, failedRun.removed, sessions.has(implementation.terminal)], ['killed', true, false]);
  assert.deepEqual([foreign.outcome, lead.outcome], ['kept', 'kept']);
  assert.match(foreign.reason, /레이블/);
  assert.match(lead.reason, /Lead 터미널/);
  assert.deepEqual([sessions.get('t-foreign').state, sessions.get('t-lead').state], ['live', 'live']);
  assert.deepEqual(fixture.kills, [research.terminal, implementation.terminal]);
  assert.ok(existsSync(task.worktree));
});

test('재회수 대상: 끝난 회차의 kept·still-live·unknown·rm 실패만 다시 닫고 레이블이 다르면 kill·rm을 보내지 않는다', () => {
  const ledger = { lead: { terminal: 't-lead' } };
  const labels = token => ({ 'harness.project': 'herdr-harness', 'harness.task': 'HH-001', 'harness.run': token });
  const sessions = new Map(), calls = [];
  const ctx = { stateDir: mkdtempSync(join(tmpdir(), 'hh-reclaim-')), herdr: args => {
    calls.push(args.join(' '));
    const session = sessions.get(args[1]);
    if (args[0] === 'kill') session.state = 'finished';
    if (args[0] === 'rm') sessions.delete(args[1]);
    return args[0] === 'get' ? session ?? null : {};
  } };
  const ended = (token, x_terminal) => ({ token, terminal: 't-' + token, status: 'ended', x_terminal: { address: 't-' + token, at: 'then', ...x_terminal } });
  for (const [token, extra] of [['kept', {}], ['live', {}], ['unknown', {}], ['rm', { state: 'finished' }], ['foreign', {}], ['done', {}], ['active', {}]])
    sessions.set('t-' + token, { state: 'live', status: { state: 'working' }, labels: labels(token === 'foreign' ? 'other' : token), ...extra });
  const task = { id: 'HH-001', current: { run: 6 }, runs: [
    ended('kept', { outcome: 'kept' }), ended('live', { outcome: 'still-live' }), ended('unknown', { outcome: 'unknown' }),
    ended('rm', { outcome: 'finished', removed: false, rm: 'fixture' }), ended('foreign', { outcome: 'kept', reason: '터미널의 업무·회차 레이블이 이 회차와 다르다.' }),
    ended('done', { outcome: 'killed', after: 'finished', removed: true }), { ...ended('active', { outcome: 'kept' }), status: 'running' }] };
  const changed = reclaimTerminals(ctx, ledger, task);
  rmSync(ctx.stateDir, { recursive: true, force: true });
  assert.deepEqual(changed.map(c => [c.token, c.outcome, c.removed]),
    [['kept', 'killed', true], ['live', 'killed', true], ['unknown', 'killed', true], ['rm', 'finished', true]]);
  assert.deepEqual(task.runs.map(r => r.x_terminal.outcome), ['killed', 'killed', 'killed', 'finished', 'kept', 'killed', 'kept']);
  assert.match(task.runs[4].x_terminal.reason, /레이블/);
  // 결과가 같으면(시각 제외) 기록을 바꾸지 않는다.
  assert.equal(task.runs[4].x_terminal.at, 'then');
  assert.equal(calls.some(c => / t-(foreign|done|active)$/.test(c) && !c.startsWith('get')), false);
  assert.deepEqual([...sessions.keys()], ['t-foreign', 't-done', 't-active']);
});

test('로컬 업무 종결: 권한 없는 QA PASS 업무는 게시를 거부하고 flow-close-local로 게시·병합 없음을 남긴다', async t => {
  const fixture = await setup(t);
  const { repo, main, herdr, run, refused } = fixture;
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Local only.\n');
  const task = await main(['add', '--title', 'Local', '--desc-file', request, '--workflow', 'v2', '--kind', 'bug-fix', '--slug', 'local-only'],
    { cwd: repo, terminal: 't-lead', herdr });
  assert.equal(task.x_flow.authorization, null);
  const closeLocal = (terminal = 't-lead', evidence = 'local QA') => main(['flow-close-local', task.id, '--evidence', evidence], { cwd: repo, terminal, herdr });
  await refused(() => closeLocal(), /QA 통과 대기/);
  const { context, candidate, verifyCommit } = await import(pathToFileURL(join(repo, '.agents/harness/repository.mjs')));
  const ctx = context(repo, herdr), target = join(task.worktree, 'tracked.txt');
  writeFileSync(target, 'local\n');
  const current = candidate(ctx, task);
  const { run: _, ...plan } = focusedPlan('fixture');
  fixture.edit(ledger => Object.assign(ledger.tasks[task.id], { state: 'QA', pending: null, candidate: current,
    x_flow: { ...task.x_flow, plan, phase: 'publish', verification: { verdict: 'PASS', candidate: current.fingerprint } } }));
  for (const name of ['publish-check ', 'direct-publish ']) await refused(() => run(name + task.id), /권한이 없는 로컬 업무/);
  await refused(() => fixture.close(task.id, 'exception'), /권한이 없는 로컬 업무/);
  await refused(() => closeLocal('t-other'), /살아 있는 Lead/);
  await refused(() => closeLocal('t-lead', ' '), /--evidence/);
  writeFileSync(target, 'changed after QA\n');
  await refused(() => closeLocal(), /QA 이후 후보/);
  writeFileSync(target, 'local\n');
  // 커밋 후보가 QA와 같아도 권한이 없으면 PR을 연결하지 않는다.
  git(task.worktree, 'commit', '-am', 'local candidate');
  assert.ok(verifyCommit(ctx, fixture.ledger().tasks[task.id]));
  await refused(() => run('flow-attach-pr ' + task.id + ' --pr 7', 't-lead', { prView: () => assert.fail('PR을 조회하지 않는다') }), /권한이 없는 로컬 업무/);
  git(task.worktree, 'reset', '--mixed', fixture.base);
  const closed = await closeLocal();
  const saved = fixture.ledger().tasks[task.id];
  assert.deepEqual([saved.state, saved.x_flow.phase, saved.x_flow.delivery, saved.x_flow.closure], ['DONE', 'closed', null, closed.closure]);
  assert.deepEqual([closed.closure.kind, closed.closure.published, closed.closure.merged, saved.history.at(-1).why],
    ['local-only', false, false, '로컬 종결(게시·병합 없음): local QA']);
  assert.equal(closed.cleanup.status, 'done', closed.cleanup.reasons?.join('\n'));
  assert.deepEqual([closed.cleanup.branch.state, closed.cleanup.patch.paths, existsSync(task.worktree)], ['kept', ['tracked.txt'], false]);
  await refused(() => closeLocal(), /QA 통과 대기/);
});

test('병합 증명 경로: flow-deliver --apply·flow-prove-merged 직후 공통 정리를 부르고, 증명과 다른 브랜치는 지우지 않는다', async t => {
  const fixture = await setup(t);
  const { repo, base, main, herdr, run } = fixture;
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Merged fixture.\n');
  const { context, candidate } = await import(pathToFileURL(join(repo, '.agents/harness/repository.mjs')));
  const ctx = context(repo, herdr);
  // 원격 GitHub 대신 QA PASS 뒤 PR이 연결된 상태를 대장 편집으로 만든다. 병합 결과는 main의 프로세스 내 주입으로만 바꾼다.
  const publish = async slug => {
    const task = await main(['add', '--title', slug, '--desc-file', request, '--workflow', 'v2', '--kind', 'feature', '--slug', slug,
      '--authorization', 'Fixture authorization'], { cwd: repo, terminal: 't-lead', herdr });
    writeFileSync(join(task.worktree, 'tracked.txt'), slug + '\n');
    git(task.worktree, 'add', '--', 'tracked.txt');
    git(task.worktree, 'commit', '-m', slug);
    const current = candidate(ctx, task);
    const anchor = { head: current.head, base, tree: current.tree };
    fixture.edit(ledger => Object.assign(ledger.tasks[task.id], { state: 'QA', pending: null, candidate: current,
      x_flow: { ...ledger.tasks[task.id].x_flow, phase: 'ci', verification: { verdict: 'PASS', candidate: current.fingerprint },
        delivery: { pr: 9, url: 'https://github.com/faysia320/herdr-harness/pull/9', ...anchor, original: anchor } } }));
    return { ...task, anchor };
  };
  const proof = (task, extra = {}) => ({ phase: 'merged', pr: 9, url: 'https://github.com/faysia320/herdr-harness/pull/9', head: task.anchor.head,
    branch: task.branch, merge: base, base, tree: task.anchor.tree, original: task.anchor, ...extra });
  // DEV-14 동기화로 PR head가 앞서도 로컬 tip이 최초 게시 anchor면 증명과 일치한다. squash 브랜치는 -d 거부 뒤 -D로 지운다.
  const a = await publish('merged-apply');
  const synced = git(repo, 'commit-tree', a.anchor.tree, '-p', a.anchor.head, '-m', 'sync main');
  const inputs = [];
  const applied = await run('flow-deliver ' + a.id + ' --apply', 't-lead', { delivery: input => { inputs.push(input); return proof(a, { head: synced }); } });
  assert.equal(inputs[0].apply, true);
  assert.deepEqual([applied.phase, applied.cleanup.status, applied.cleanup.branch.state, applied.cleanup.branch.method, applied.cleanup.branch.tip],
    ['merged', 'done', 'deleted', '-D', a.anchor.head]);
  assert.equal(existsSync(a.worktree), false);
  assert.equal(refExists(repo, a.branch), false);
  const savedA = fixture.ledger().tasks[a.id];
  assert.deepEqual([savedA.state, savedA.x_flow.delivery.branch, savedA.x_flow.delivery.head, savedA.x_cleanup.status], ['DONE', a.branch, synced, 'done']);
  // 브랜치 이름이 없는 옛 증명은 DONE을 유지하고 정리를 거부한다.
  const b = await publish('merged-proof');
  const legacy = await run('flow-prove-merged ' + b.id, 't-lead', { delivery: () => { const { branch, ...rest } = proof(b); return rest; } });
  assert.deepEqual([legacy.phase, fixture.ledger().tasks[b.id].state, legacy.cleanup.status], ['merged', 'DONE', 'refused']);
  assert.match(legacy.cleanup.reasons.join('\n'), /브랜치 이름이 없다/);
  assert.ok(existsSync(b.worktree) && refExists(repo, b.branch));
  // 증명 뒤 업무 브랜치에 다른 커밋이 생기면 -D 조건(tip=증명 head)이 깨져 worktree도 브랜치도 지우지 않는다.
  writeFileSync(join(b.worktree, 'tracked.txt'), 'after merge\n');
  git(b.worktree, 'commit', '-am', 'after merge');
  const moved = await run('flow-prove-merged ' + b.id, 't-lead', { delivery: () => proof(b) });
  assert.equal(moved.cleanup.status, 'refused');
  assert.match(moved.cleanup.reasons.join('\n'), /병합 증명의 head와 다르다/);
  assert.ok(existsSync(b.worktree) && refExists(repo, b.branch));
  assert.ok(archiveKeep(Object.values(fixture.ledger().tasks), new Set()).includes(b.id));
  git(b.worktree, 'reset', '--hard', b.anchor.head);
  const retried = (await run('cleanup-worktree ' + b.id)).cleanup;
  assert.deepEqual([retried.status, retried.branch.method, retried.branch.tip], ['done', '-D', b.anchor.head]);
  assert.equal(existsSync(b.worktree), false);
  assert.equal(refExists(repo, b.branch), false);
  assert.equal(archiveKeep(Object.values(fixture.ledger().tasks), new Set()).includes(b.id), false);
});

test('사용자 승인 병합 종결: flow-accept-merged는 Lead만 실행해 DONE·closure·정리를 남기고, 미병합·main 미포함·비Lead·재종결은 대장을 바꾸지 않는다', async t => {
  const fixture = await setup(t);
  const { repo, base, main, herdr, run, refused, sessions } = fixture;
  await run('recover');
  assert.ok((await main(['--help'])).commands.includes('flow-accept-merged'));
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Accepted fixture.\n');
  const add = async slug => {
    const task = await main(['add', '--title', slug, '--desc-file', request, '--workflow', 'v2', '--kind', 'feature', '--slug', slug,
      '--authorization', 'Fixture authorization'], { cwd: repo, terminal: 't-lead', herdr });
    writeFileSync(join(task.worktree, 'tracked.txt'), slug + '\n');
    git(task.worktree, 'commit', '-am', slug);
    return { ...task, head: git(task.worktree, 'rev-parse', 'HEAD') };
  };
  const quote = ['--evidence', '병합된 블록 정리해', '--source', 'Lead t244 2026-11-21'];
  // 고정 release에 기능이 없으면(HH_TEST_PINNED_RELEASE가 이전 release) 대장을 바꾸지 않고 지원하지 않음을 알린다.
  if (!existsSync(join(built.release, 'core/merged-closure.cjs'))) {
    const old = await add('accepted-legacy');
    await refused(() => main(['flow-accept-merged', old.id, '--pr', '9', ...quote], { cwd: repo, terminal: 't-lead', herdr }), /지원하지 않는다/);
    return;
  }
  // 원격 GitHub 대신 PR·main 조회만 바꾼다. DONE 기록은 build한 release의 공통 판정(accept)이 만든다.
  const api = createRequire(import.meta.url)(join(built.release, 'core/merged-closure.cjs'));
  const remote = { 9: { state: 'MERGED', onMain: true }, 10: { state: 'OPEN' }, 11: { state: 'MERGED', onMain: false } };
  const calls = [];
  const acceptMerged = input => {
    calls.push(input);
    const pr = remote[input.pr];
    if (pr.state !== 'MERGED') throw new Error(`PR #${input.pr}가 병합되지 않았다(${pr.state}).`);
    if (!pr.onMain) throw new Error(`PR #${input.pr}의 병합 커밋이 현재 원격 main에 없다.`);
    return api.accept(input.task, input, { pr: input.pr, url: 'https://github.com/faysia320/herdr-harness/pull/' + input.pr, merge: base, main: base,
      branch: 'hh/elsewhere', mergedAt: null }, { now: input.now });
  };
  const accept = (id, args, terminal = 't-lead') => main(['flow-accept-merged', id, ...args], { cwd: repo, terminal, herdr, acceptMerged });
  // a: 병합 증명이 막힌 BLOCKED 업무. 업무 브랜치가 main에 병합돼 있어 -d로 지운다.
  const a = await add('accepted-blocked');
  fixture.edit(ledger => Object.assign(ledger.tasks[a.id], { state: 'BLOCKED', pending: null, awaiting: 'flow-delivery-blocked',
    x_flow: { ...ledger.tasks[a.id].x_flow, phase: 'delivery-blocked', verification: { verdict: 'PASS' }, delivery: { pr: 9 } } }));
  git(repo, 'merge', '--no-ff', '-m', 'merge ' + a.branch, a.branch);
  // b: 최초 게시 기록 없이 repair 중 진행 회차가 있는 업무. squash로 병합돼 로컬 tip은 미병합이다.
  const b = await add('accepted-repair');
  sessions.set('stage-b', { state: 'finished', labels: {} });
  fixture.edit(ledger => Object.assign(ledger.tasks[b.id], { state: 'IMPLEMENTING', pending: null, current: { run: 0, stage: 'implement' },
    runs: [{ stage: 'implement', token: 'tok-b', terminal: 'stage-b', status: 'running', dir: join(repo, '.local/run-b') }],
    x_flow: { ...ledger.tasks[b.id].x_flow, phase: 'repair', verification: null } }));
  // 거부는 대장·사건·worktree를 바꾸지 않는다.
  await refused(() => accept(a.id, ['--pr', '9', ...quote], 't-other'), /살아 있는 Lead/);
  await refused(() => accept(a.id, ['--pr', '10', ...quote]), /병합되지 않았다\(OPEN\)/);
  await refused(() => accept(a.id, ['--pr', '11', ...quote]), /현재 원격 main에 없다/);
  await refused(() => accept(a.id, quote), /--pr/);
  await refused(() => accept(a.id, ['--pr', '9', '--evidence', '병합된 블록 정리해']), /--source/);
  // 주입 없이 CLI 경로는 고정 release의 runtime 판정을 부른다. gh 대역이 실패하면 저장 전에 거부한다(네트워크를 쓰지 않는다).
  const savedGh = process.env.HERDR_HARNESS_GH;
  process.env.HERDR_HARNESS_GH = JSON.stringify([process.execPath, '-e', 'process.exit(1)']);
  try { await refused(() => main(['flow-accept-merged', a.id, '--pr', '9', ...quote], { cwd: repo, terminal: 't-lead', herdr }), /gh pr view 9 실패/); }
  finally { if (savedGh === undefined) delete process.env.HERDR_HARNESS_GH; else process.env.HERDR_HARNESS_GH = savedGh; }
  assert.ok(existsSync(a.worktree) && refExists(repo, a.branch));
  const closedA = await accept(a.id, ['--pr', '9', ...quote]);
  assert.equal(calls.at(-1).explicit, true);
  assert.equal(calls.at(-1).terminal, 't-lead');
  assert.deepEqual([closedA.state, closedA.phase, closedA.cleanup.status, closedA.cleanup.branch.state, closedA.cleanup.branch.method], ['DONE', 'closed', 'done', 'deleted', '-d']);
  assert.equal(existsSync(a.worktree), false);
  assert.equal(refExists(repo, a.branch), false);
  const savedA = fixture.ledger().tasks[a.id];
  assert.deepEqual(savedA.x_flow.closure, { kind: 'merged-accepted', pr: 9, url: 'https://github.com/faysia320/herdr-harness/pull/9', merge: base, main: base,
    branch: 'hh/elsewhere', explicit: true, at: savedA.updated, terminal: 't-lead', evidence: { quote: '병합된 블록 정리해', source: 'Lead t244 2026-11-21' },
    previousState: 'BLOCKED', previousPhase: 'delivery-blocked' });
  assert.deepEqual([savedA.state, savedA.awaiting, savedA.history.at(-1).from, savedA.history.at(-1).to, savedA.x_cleanup.status], ['DONE', null, 'BLOCKED', 'DONE', 'done']);
  assert.deepEqual(savedA.x_flow.delivery, { pr: 9 });
  const events = readFileSync(fixture.eventsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(e => e.event === 'x_flow' && e.task === a.id && e.closure === 'merged-accepted' && e.pr === 9 && e.merge === base));
  // 재호출은 기존 종결 근거·history를 덮어쓰지 않는다.
  await refused(() => accept(a.id, ['--pr', '9', ...quote]), /이미 DONE/);
  const closedB = await accept(b.id, ['--pr', '9', ...quote]);
  assert.deepEqual([closedB.state, closedB.closure.previousState, closedB.closure.previousPhase, closedB.cleanup.status], ['DONE', 'IMPLEMENTING', 'repair', 'done']);
  assert.deepEqual([closedB.cleanup.branch.state, closedB.cleanup.branch.tip], ['kept', b.head]);
  assert.equal(existsSync(b.worktree), false);
  assert.equal(git(repo, 'rev-parse', 'refs/heads/' + b.branch), b.head);
  const savedB = fixture.ledger().tasks[b.id];
  assert.deepEqual([savedB.current, savedB.runs[0].status, savedB.runs[0].outcome], [null, 'ended', 'closed']);
  // 진행하던 회차의 늦은 수집은 DONE을 바꾸지 못한다.
  await refused(() => run('collect ' + b.id), /수집할 실행이 없다/);
});

const promptOf = run => readFileSync(join(run.dir, 'prompt.txt'), 'utf8');
// 지시서의 해소 결정 JSON 줄. 결정 주입이 없으면 null이다.
const injected = run => {
  const line = promptOf(run).split('\n').find(l => l.startsWith('해소 결정: '));
  return line ? JSON.parse(line.slice('해소 결정: '.length)) : null;
};

test('HH 검증 계획 실행 위치·해소 결정 인계: 결정 충돌 → 재조사·재동결 → 새 QA → PR 본문 남은 검증', async t => {
  // 고정 release에 기능이 없으면(HH_TEST_PINNED_RELEASE가 이전 release) 아래 기존 동작 시험이 이 경계를 확인한다.
  if (!scopedRelease) return;
  const fixture = await setup(t);
  const { repo, main, herdr, run, refused } = fixture;
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Copy the title exactly.\n');
  const add = slug => main(['add', '--title', slug, '--desc-file', request, '--workflow', 'v2', '--kind', 'feature', '--slug', slug,
    '--authorization', 'Fixture authorization'], { cwd: repo, terminal: 't-lead', herdr });
  const task = await add('scope'), other = await add('other');
  const lead = { cwd: repo, terminal: 't-lead', herdr };
  const ask = (key, question) => { writeJson(join(repo, '.local/q.json'), question); return main(['decision', 'request', key, '--file', join(repo, '.local/q.json')], lead); };
  const answer = (key, value, revision = 1) => { writeJson(join(repo, '.local/a.json'), value);
    return main(['decision', 'resolve', key, '--file', join(repo, '.local/a.json'), '--revision', String(revision)], lead); };
  // 전역 질문과 다른 업무의 해소 결정은 이 업무의 지시서에 들어가지 않는다. 업무 ID는 소문자 기록도 인식한다.
  await ask('global-note', { question: 'Global?', source: 'fixture' });
  await answer('global-note', { quote: 'global answer', source: 'fixture user' });
  await ask('other-task', { task: other.id, question: 'Other?', source: 'fixture' });
  await answer('other-task', { quote: 'other answer', source: 'fixture user' });
  await ask('scope-early', { task: task.id.toLowerCase(), question: '범위를 좁힐까요?', source: 'fixture 질문' });
  await answer('scope-early', { quote: '네, 제목만 "복사"\n본문은 제외', source: 'fixture 사용자 답변' });
  const early = { id: 'scope-early', task: task.id.toLowerCase(), question: '범위를 좁힐까요?', selection: null, quote: '네, 제목만 "복사"\n본문은 제외',
    source: 'fixture 사용자 답변', revision: 2 };
  const projected = list => list.map(({ resolvedAt, ...rest }) => (assert.ok(resolvedAt), rest));

  // 조사 지시서: 실행 위치·QA 실행 수단·후속 확인 작성 예와 이 업무의 해소 결정만 담는다.
  const research = (await run('dispatch ' + task.id)).run;
  const guide = promptOf(research);
  // 완료 보고는 고정 release의 보정 전송 도구로 Lead에게 보낸다(Codex Lead 입력창 미제출 보정).
  assert.match(guide, /send the result to the Lead: node "[^"]+\/bin\/send\.mjs" t-lead "[^"]+ research complete; report: /);
  assert.ok(guide.includes('node ' + JSON.stringify(join(built.release, 'bin/send.mjs').replaceAll('\\', '/'))));
  for (const pattern of [/checkScopes:\[one row per check\]/, /independent-qa — 독립 QA가/, /follow-up — 배포 후/, /실제 실행할 수 없는 검사\(배포 후·실기기·브라우저/,
    /node-test — .*command 형식/, /git-read — /, /"location":"follow-up".*"environment":"배포 후 Galaxy Chrome","verify":/,
    /changed-file tests only/, /or only a git-read row when no test covers the change/, /지시나 승인이 아니다/]) assert.match(guide, pattern);
  // 전체 suite 전용 QA runner와 어댑터 필수 검사는 더 이상 안내하지 않는다.
  assert.doesNotMatch(guide, /hh-suite|어댑터 필수 검사|QA runner:/);
  assert.deepEqual(projected(injected(research)), [early]);
  const planFile = join(research.dir, 'verification-plan.json');
  const qaRow = focusedRow(['AC1', 'AC2']);
  const copyQa = { id: 'copy-check', location: 'independent-qa', executor: 'node-test', command: 'node --test test/copy.test.mjs', criteria: ['AC2'] };
  const copyLater = { id: 'copy-check', location: 'follow-up', criteria: ['AC2'], environment: '배포 후 Galaxy Chrome', verify: '제목을 복사해 Teams에 붙여넣고 원문과 대조' };
  writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'AC1 local copy, AC2 title copy', planned_files: ['tracked.txt'] });
  // 독립 QA가 실행할 수 없는 항목을 필수로 지정하거나 실기기 검사를 QA runner로 위장하면 동결하지 않고 대장도 바꾸지 않는다.
  for (const [plan, pattern] of [
    [{ checks: ['hh-focused', 'copy-check'], checkScopes: [qaRow, copyLater] }, /독립 QA가 실행할 수 없는 항목을 필수 검사로 지정했다: copy-check/],
    // 전체 suite QA runner 수단(hh-suite)은 선언에서 빠졌다. 옛 형식 행은 동결하지 않는다.
    [{ checks: ['hh-focused', 'copy-check'], checkScopes: [qaRow, { ...copyQa, executor: 'hh-suite', command: undefined }] }, /선언된 독립 QA 실행 수단이 아니다: copy-check/],
    [{ checks: ['hh-suite'], checkScopes: [{ id: 'hh-suite', location: 'independent-qa', executor: 'hh-suite', criteria: ['AC1', 'AC2'] }] }, /선언된 독립 QA 실행 수단이 아니다: hh-suite/],
    // 바뀐 파일 시험은 파일을 직접 적는다. 와일드카드로 전체 suite를 돌리는 명령은 동결하지 않는다.
    [{ checks: ['hh-focused'], checkScopes: [{ ...qaRow, command: 'node --test test/*.test.mjs' }, copyLater] }, /실행 수단 node-test의 명령 형식과 다르다: hh-focused/],
    [{ criteria: ['AC1', 'AC2', 'AC3'], checks: ['hh-focused'], checkScopes: [qaRow, copyLater] }, /검사나 후속 확인에 연결되지 않은 AC: AC3/],
    [{ checks: ['hh-focused'], checkScopes: [qaRow, { ...copyLater, location: ['follow-up'] }] }, /지원하지 않는 실행 위치: copy-check/],
    // 후보를 그대로 두어야 하는 QA 수단으로 후보 파일을 쓰는 Git 명령을 필수 검사에 넣을 수 없다.
    [{ checks: ['hh-focused', 'copy-check'], checkScopes: [qaRow, { ...copyQa, executor: 'git-read', command: 'git diff --output=tracked.txt' }] },
      /실행 수단 git-read의 명령 형식과 다르다: copy-check/],
    // 바뀐 파일 시험 행에 배포 사이트를 여는 명령을 적으면 동결하지 않는다.
    [{ checks: ['hh-focused'], checkScopes: [{ ...qaRow, command: 'chrome https://example.com/deployed/mobile-copy' }, copyLater] },
      /실행 수단 node-test의 명령 형식과 다르다: hh-focused/],
    // 후속 확인 방법이 빈 링크의 title에만 있으면 PR 화면에 보이지 않는다. 마크다운·HTML 문법 없는 일반 문장만 동결한다.
    [{ checks: ['hh-focused'], checkScopes: [qaRow, { ...copyLater, verify: '[](https://example.com "Copy the title and compare it against the clipboard")' }] },
      /후속 확인 verify에 링크·이미지 대괄호.*일반 문장만 받는다.*: copy-check/],
  ]) {
    writeJson(planFile, { run: research.token, version: 2, criteria: ['AC1', 'AC2'], ...plan });
    const runs = readdirSync(join(fixture.state, 'tasks', task.id, 'runs')).length;
    await refused(() => run('collect ' + task.id), pattern);
    assert.equal(readdirSync(join(fixture.state, 'tasks', task.id, 'runs')).length, runs);
  }
  writeJson(planFile, { run: research.token, version: 2, criteria: ['AC1', 'AC2'], checks: ['hh-focused', 'copy-check'], checkScopes: [qaRow, copyQa] });
  assert.equal((await run('collect ' + task.id)).state, 'READY_TO_IMPLEMENT');
  assert.deepEqual(fixture.ledger().tasks[task.id].x_flow.plan,
    { version: 2, criteria: ['AC1', 'AC2'], checks: ['hh-focused', 'copy-check'], checkScopes: [qaRow, copyQa] });

  const implement = async decisions => {
    const implementation = (await run('dispatch ' + task.id)).run;
    assert.deepEqual(projected(injected(implementation)).map(d => d.id), decisions);
    writeFileSync(join(task.worktree, 'tracked.txt'), 'title copy\n');
    writeJson(join(implementation.dir, 'implement.json'), { run: implementation.token, verdict: 'DONE', summary: 'copy title', checks: [{ command: 'node --test test/copy.test.mjs', exit: 0 }] });
    return run('collect ' + task.id);
  };
  await implement(['scope-early']);
  // 열린 결정이 있으면 QA를 위임하지 않는다. 해소 뒤 위임한 QA 지시서에는 선택·답변 원문·출처·revision이 그대로 들어간다.
  await ask('browser-check', { task: task.id, question: '제목 복사 브라우저 확인은 언제 할까요?', source: 'QA BLOCKED 보고',
    options: [{ label: '배포 후 실기기 확인', impact: 'QA PASS를 막지 않고 PR 남은 검증으로 넘긴다' }, { label: 'QA에서 브라우저 실행', impact: '' }] });
  const runsBefore = readdirSync(join(fixture.state, 'tasks', task.id, 'runs')).length;
  await refused(() => run('dispatch ' + task.id), /미해소/);
  assert.equal(readdirSync(join(fixture.state, 'tasks', task.id, 'runs')).length, runsBefore);
  await assert.rejects(answer('browser-check', { quote: 'x', source: 'fixture', selection: '추측한 선택' }), /selection/);
  const said = '[사용자 결정 · Herdr 하네스 모드] 질문 browser-check(revision 1)의 답: "배포 후 실기기 확인"';
  await answer('browser-check', { quote: said, source: 'Herdr 하네스 모드 사용자 선택', selection: '배포 후 실기기 확인' });
  const browser = { id: 'browser-check', task: task.id, question: '제목 복사 브라우저 확인은 언제 할까요?', selection: '배포 후 실기기 확인', quote: said,
    source: 'Herdr 하네스 모드 사용자 선택', revision: 2 };
  const qa1 = (await run('dispatch ' + task.id)).run;
  assert.deepEqual(projected(injected(qa1)), [browser, early]);
  assert.match(promptOf(qa1), /충돌한 필수 검사를 blocked로 적고 kind=decision finding/);
  const candidate = fixture.ledger().tasks[task.id].candidate;
  const verdict = (verdict, checks, findings = []) => ({ version: 2, verdict, candidate: candidate.fingerprint, findings,
    criteria: [{ id: 'AC1', status: 'passed', evidence: 'local copy' }, { id: 'AC2', status: verdict === 'PASS' ? 'passed' : 'unverified', evidence: 'title copy' }],
    checks: checks.map(([id, status]) => ({ id, command: id === 'hh-focused' ? qaRow.command : 'node --test test/copy.test.mjs', status, evidence: 'fixture log' })) });
  const conflict = { id: 'D1', kind: 'decision', signature: 'browser-check-r2', evidence: '결정 browser-check revision 2가 copy-check를 배포 후 실기기 확인으로 옮긴다',
    next: '재조사로 copy-check를 후속 확인으로 옮겨 다시 동결한다' };
  writeJson(join(qa1.dir, 'verification.json'), { ...verdict('BLOCKED', [['hh-focused', 'passed'], ['copy-check', 'blocked']], [conflict]), run: qa1.token });
  assert.equal((await run('collect ' + task.id)).state, 'BLOCKED');

  // 결정 근거로 재조사한다. 기존 회차·계획 파일은 남고, 새 조사 지시서에 두 결정이 들어간다.
  const resumed = await run('flow-resume ' + task.id + ' --stage research --evidence browser-check-r2:copy-check-after-deploy');
  assert.deepEqual([resumed.state, resumed.pending, fixture.ledger().tasks[task.id].x_flow.plan], ['RESEARCHING', 'research', null]);
  assert.ok(existsSync(planFile));
  const research2 = (await run('dispatch ' + task.id)).run;
  assert.deepEqual(projected(injected(research2)), [browser, early]);
  assert.match(promptOf(research2), /조사는 결정을 계획에 반영/);
  writeJson(join(research2.dir, 'research.json'), { run: research2.token, summary: 'browser-check r2: copy-check → follow-up', planned_files: ['tracked.txt'] });
  writeJson(join(research2.dir, 'verification-plan.json'), { run: research2.token, version: 2, criteria: ['AC1', 'AC2'], checks: ['hh-focused'], checkScopes: [qaRow, copyLater] });
  assert.equal((await run('collect ' + task.id)).state, 'READY_TO_IMPLEMENT');
  assert.deepEqual(fixture.ledger().tasks[task.id].x_flow.plan.checkScopes, [qaRow, copyLater]);
  await implement(['browser-check', 'scope-early']);

  // 새 QA는 후속 확인을 실행·기록하지 않는다. 보고에 넣으면 상태와 무관하게 수집을 거부한다.
  const qa2 = (await run('dispatch ' + task.id)).run;
  assert.match(promptOf(qa2), /후속 확인 항목은 실행하지도 checks에 적지도 않는다: copy-check/);
  assert.deepEqual(projected(injected(qa2)), [browser, early]);
  for (const status of ['passed', 'blocked']) {
    writeJson(join(qa2.dir, 'verification.json'), { ...verdict(status === 'passed' ? 'PASS' : 'BLOCKED', [['hh-focused', 'passed'], ['copy-check', status]],
      status === 'passed' ? [] : [conflict]), run: qa2.token });
    await refused(() => run('collect ' + task.id), /후속 확인은 QA가 실행하거나 checks에 기록하지 않는다: copy-check/);
  }
  // 운영 위험이 아닌 Medium 결함은 QA 보고서 limitations로 남기고 PASS한다.
  const limitation = { id: 'L1', kind: 'limitation', severity: 'Medium', note: '긴 제목이 두 줄로 보인다' };
  writeJson(join(qa2.dir, 'verification.json'), { ...verdict('PASS', [['hh-focused', 'passed']]), ...(limitsRelease ? { limitations: [limitation] } : {}), run: qa2.token });
  const passed = await run('collect ' + task.id);
  assert.equal(passed.x_flow.phase, 'publish');
  assert.match(passed.runs.at(-1).note, limitsRelease ? /남은 검증 2건/ : /남은 검증 1건/);

  // 게시 인계: publish-check와 flow-status가 남은 검증 줄과 이 업무의 결정을 돌려준다.
  const line = 'copy-check (AC2) | 환경: 배포 후 Galaxy Chrome | 확인: 제목을 복사해 Teams에 붙여넣고 원문과 대조';
  const remainingItem = { id: 'copy-check', criteria: ['AC2'], environment: '배포 후 Galaxy Chrome', verify: '제목을 복사해 Teams에 붙여넣고 원문과 대조', line };
  const limitLine = 'L1 | 남는 한계 Medium: 긴 제목이 두 줄로 보인다';
  const leftItems = limitsRelease ? [remainingItem, { ...limitation, source: 'qa', line: limitLine }] : [remainingItem];
  // HH는 QA 실행 영수증을 쓰지 않는다. 게시 인계에 envelope 줄이 없다.
  const check = await run('publish-check ' + task.id, 't-other');
  assert.equal(check.qaReceipt, undefined);
  assert.deepEqual(check.remainingVerification, leftItems);
  assert.deepEqual(projected(check.decisions), [browser, early]);
  assert.deepEqual((await run('flow-status ' + task.id, 't-other')).remainingVerification, leftItems);
  const published = readFileSync(fixture.ledgerFile, 'utf8');

  // PR 연결: 실제 PR 조회 본문에 남은 검증 줄이 모두 있어야 한다. 환경·방법 하나라도 빠지면 대장을 바꾸지 않고 빠진 줄을 알려 준다.
  git(task.worktree, 'add', '--', 'tracked.txt');
  git(task.worktree, 'commit', '-m', 'verified candidate');
  const head = git(task.worktree, 'rev-parse', 'HEAD');
  const pr = body => () => ({ number: 5, url: 'https://github.com/faysia320/herdr-harness/pull/5', state: 'OPEN', isCrossRepository: false, isDraft: false,
    headRefName: task.branch, headRefOid: head, baseRefName: 'main', body });
  const attach = body => main(['flow-attach-pr', task.id, '--pr', '5'], { ...lead, prView: pr(body) });
  for (const body of [null, '', '## 남은 검증\n- copy-check (AC2) | 확인: 제목을 복사해 Teams에 붙여넣고 원문과 대조',
    '## 남은 검증\n- copy-check (AC2) | 환경: 배포 후 Galaxy Chrome', 'mobile-copy-check copy-check',
    // 정상 후속 확인을 지우고 템플릿 HTML 주석의 예시만 남긴 본문은 PR 화면에 남은 검증이 보이지 않는다.
    '## 남은 검증\n<!-- 예시:\n- [ ] copy-check (AC2) | 환경: 배포 후 Galaxy Chrome | 확인: 제목을 복사해 Teams에 붙여넣고 원문과 대조\n-->\n',
    // HTML 속성 안에만 있는 줄도 화면에 보이지 않는다.
    '## 남은 검증\n<div title="internal fixture\n- [ ] ' + line + '\n">Template</div>\n'])
    await refused(() => attach(body), new RegExp('남은 검증.*' + line.replace(/[|()]/g, '\\$&') + '.*목록 항목'));
  // 정상 게시 예: 인라인 코드의 리터럴 주석 표식은 주석이 아니므로 뒤의 목록 줄이 그대로 보인다.
  const listed = '## 검증\r\nQA PASS. 템플릿 표식 `<!--`는 지웠다.\r\n\r\n## 남은 검증\r\n- [ ] copy-check (AC2) | 환경: 배포 후  Galaxy Chrome | 확인: 제목을 복사해 Teams에 붙여넣고 원문과 대조\r\n';
  // QA가 남긴 한계 줄이 빠져도 연결하지 않는다.
  if (limitsRelease) await refused(() => attach(listed), new RegExp('남은 검증.*' + limitLine.replace(/[|()]/g, '\\$&')));
  // PR 본문에는 남은 검증 줄만 있으면 된다(영수증 줄 요구 없음).
  const attached = await attach(listed + (limitsRelease ? '- [ ] ' + limitLine + '\r\n' : ''));
  assert.deepEqual([attached.phase, attached.pr], ['ci', 5]);
  // 병합 판정에는 동결 계획이 그대로 넘어가 공통 delivery가 병합 직전 본문을 다시 대조한다.
  const inputs = [];
  await run('flow-deliver ' + task.id, 't-lead', { delivery: input => { inputs.push(input); return { phase: 'ci', ready: false, reasons: ['fixture'] }; } });
  assert.deepEqual(inputs[0].flow.plan.checkScopes, [qaRow, copyLater]);

  // PR 없이 예외 종결하면 남은 검증이 종결 기록에 남는다.
  writeFileSync(fixture.ledgerFile, published);
  git(task.worktree, 'reset', '--hard', fixture.base);
  writeFileSync(join(task.worktree, 'tracked.txt'), 'title copy\n');
  const closed = await fixture.close(task.id, 'fixture: PR 없는 검증 업무');
  assert.deepEqual(closed.closure.remainingVerification, leftItems);
  assert.deepEqual(fixture.ledger().tasks[task.id].x_flow.closure.remainingVerification, leftItems);
});

test('HH direct-publish: QA 후보만 커밋·push·PR 생성해 ci로 연결하고, 어긋나면 다음 쓰기 없이 멈춘 뒤 확인된 커밋을 재사용한다', async t => {
  if (!existsSync(join(built.release, 'core/direct-publish.cjs'))) return;
  const load = createRequire(import.meta.url);
  const { publish, execute } = load(join(built.release, 'core/direct-publish.cjs'));
  const receipts = load(join(built.release, 'core/qa-receipt-policy.cjs'));
  const fixture = await setup(t);
  const { repo, main, herdr, run, refused, binding } = fixture;
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Publish directly.\n');
  const task = await main(['add', '--title', 'feat: 게시  제목', '--desc-file', request, '--workflow', 'v2', '--kind', 'feature', '--slug', 'direct',
    '--authorization', 'Fixture authorization'], { cwd: repo, terminal: 't-lead', herdr });
  const research = (await run('dispatch ' + task.id)).run;
  writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'direct', planned_files: ['tracked.txt', 'package.json', 'added/'] });
  const later = { id: 'live', location: 'follow-up', criteria: ['AC1'], environment: '배포 후', verify: '화면의 herdr-qa-receipt:v2 대조' };
  writeJson(join(research.dir, 'verification-plan.json'), { ...focusedPlan(research.token), checkScopes: [focusedRow(), later] });
  await run('collect ' + task.id);
  const implementation = (await run('dispatch ' + task.id)).run;
  const target = join(task.worktree, 'tracked.txt');
  writeFileSync(target, 'candidate\n');
  mkdirSync(join(task.worktree, 'added'));
  writeFileSync(join(task.worktree, 'added/공백 [1].txt'), 'literal\n');
  rmSync(join(task.worktree, 'package.json'));
  // 요약의 HTML·코드 울타리·멘션은 뒤의 «남은 검증»을 가리지 않고, 봉투 표기 설명은 봉투 줄로 세지 않는다.
  writeJson(join(implementation.dir, 'implement.json'), { run: implementation.token, verdict: 'DONE', summary: '```\n<details> @someone <!-- 요약\nPR 본문 봉투(<!-- herdr-qa-receipt:v2 base64url --> 한 줄 주석)', checks: [{ command: 'x', exit: 0 }] });
  const { candidate } = await run('collect ' + task.id);
  const qa = (await run('dispatch ' + task.id)).run;
  writeJson(join(qa.dir, 'verification.json'), { run: qa.token, version: 2, verdict: 'PASS', candidate: candidate.fingerprint, findings: [],
    criteria: [{ id: 'AC1', status: 'passed', evidence: 'contents' }],
    checks: [{ id: 'hh-focused', command: focusedRow().command, status: 'passed', evidence: 'exit 0' }],
    limitations: [{ id: 'L1', kind: 'limitation', severity: 'Low', note: '한계 하나' }] });
  await run('collect ' + task.id);

  // push는 로컬 bare 저장소에 실제로 보낸다. 사용자의 followTags 설정과 미게시 주석 태그가 있어도 업무 브랜치만 올라가야 한다.
  const bare = join(repo, '.local/origin.git');
  git(repo, 'init', '-q', '--bare', bare);
  git(repo, 'config', 'push.followTags', 'true');
  git(repo, 'tag', '-a', 'unpublished', '-m', 'unpublished', fixture.base);
  const remote = [];
  let pushFails = false, open = [], created = null;
  const head = () => git(task.worktree, 'rev-parse', 'HEAD');
  const exec = (cwd, file, args, options) => {
    // 새 PR 경로의 원격 업무 브랜치 조회도 같은 bare 저장소로 보낸다.
    if (args[0] === 'ls-remote' || args[0] === 'fetch') return execute(cwd, file, args.map(a => /^https:\/\/github\.com\//.test(a) ? bare : a), options);
    if (file !== 'gh' && args[0] !== 'push') return execute(cwd, file, args, options);
    remote.push(file === 'gh' ? args.slice(0, 2).join(' ') : args.join(' '));
    if (file !== 'gh') {
      if (pushFails) throw new Error('fixture push rejected');
      return execute(cwd, file, args.map(a => a === 'origin' ? bare : a), options);
    }
    if (args[1] === 'list') return JSON.stringify(open);
    if (args[1] === 'edit') { created = { ...created, body: readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') }; return ''; }
    created = { args, title: args.find(a => a.startsWith('--title=')).slice(8), body: readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') };
    return 'https://github.com/faysia320/herdr-harness/pull/9\n';
  };
  const prView = number => ({ number, url: 'https://github.com/faysia320/herdr-harness/pull/9', state: 'OPEN', isCrossRepository: false, isDraft: false,
    headRefName: task.branch, headRefOid: head(), baseRefName: 'main', body: created?.body ?? null });
  const direct = (terminal = 't-lead') => run('direct-publish ' + task.id, terminal, { publishExec: exec, prView });
  const untouched = () => assert.deepEqual([head(), git(task.worktree, 'diff', '--cached', '--name-only'), remote.length], [fixture.base, '', 0]);

  // 게시 자격·후보·기존 stage가 어긋나면 커밋도 원격 쓰기도 없다.
  await refused(() => direct('t-other'), /살아 있는 Lead/);
  const saved = readFileSync(fixture.ledgerFile, 'utf8');
  fixture.edit(l => { l.tasks[task.id].x_flow.authorization = ' '; });
  await refused(direct, /게시 중단\(게시 자격\).*게시 승인/);
  writeFileSync(fixture.ledgerFile, saved);
  writeFileSync(target, 'changed\n');
  await refused(direct, /게시 중단\(후보 대조\).*QA 이후 후보/);
  writeFileSync(target, 'candidate\n');
  const pinned = readFileSync(binding, 'utf8');
  writeJson(binding, { ...JSON.parse(pinned), ...patchedRelease(t, (dir, manifest) => {
    rmSync(join(dir, 'core/direct-publish.cjs'));
    delete manifest.files['core/direct-publish.cjs'];
  }) });
  await refused(direct, /direct-publish를 지원하지 않는다/);
  writeFileSync(binding, pinned);
  untouched();
  writeFileSync(target, 'partial\n');
  git(task.worktree, 'add', '--', 'tracked.txt');
  writeFileSync(target, 'candidate\n');
  await refused(direct, /일부만 stage된 경로가 있다: tracked\.txt/);
  assert.equal(git(task.worktree, 'show', ':tracked.txt'), 'partial');
  git(task.worktree, 'reset', '-q');
  untouched();
  // 봉투가 필수인 저장소: 없거나 다른 회차면 Git을 쓰기 전에 멈춘다.
  const value = fixture.ledger().tasks[task.id];
  value.x_flow.verification.checks[0].command += ' herdr-qa-receipt:v2';
  const enveloped = envelope => publish(value, { repository: 'faysia320/herdr-harness', envelope: 'required' },
    { checkCandidate() {}, checkCommitted() {}, envelope: () => envelope }, exec);
  const { digest, count } = receipts.candidateBinding((...args) => git(task.worktree, ...args), task.base, task.base, candidate.tree);
  const envelope = change => receipts.encodeEnvelope({ kind: receipts.kind, version: 2, run: qa.token, base: task.base, candidate: { digest, count }, ...change });
  assert.throws(() => enveloped(''), /게시 중단\(QA 영수증 봉투\)/);
  assert.throws(() => enveloped(envelope({ run: 'other' })), /승인된 QA 회차/);
  untouched();

  // push 실패는 PR을 만들지 않고 커밋 SHA를 알린다.
  pushFails = true;
  await refused(direct, /게시 중단\(push\): fixture push rejected \[커밋 [0-9a-f]{40}\]/);
  const commit = head();
  assert.equal(git(task.worktree, 'rev-parse', 'HEAD^{tree}'), candidate.tree);
  assert.deepEqual(git(task.worktree, 'log', '-1', '--format=%s|%(trailers:key=Published-by,valueonly,separator=)').split('|'), ['feat: 게시 제목', 'herdr-harness']);
  assert.deepEqual(remote, ['pr list', 'push --no-follow-tags origin ' + commit + ':refs/heads/' + task.branch]);
  pushFails = false;
  // 최종 tree가 후보와 같아도 QA 뒤 끼인 커밋·다른 부모·다른 메시지면 PR 조회·push 전에 멈춘다. push는 조상까지 공개한다.
  const commitTree = (tree, message, ...parents) => git(task.worktree, 'commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', message);
  const message = git(task.worktree, 'log', '-1', '--format=%B', commit);
  writeFileSync(join(task.worktree, 'local-only.txt'), 'private\n');
  git(task.worktree, 'add', '-f', '--', 'local-only.txt');
  const stray = commitTree(git(task.worktree, 'write-tree'), 'stray', fixture.base);
  git(task.worktree, 'rm', '-q', '-f', '--', 'local-only.txt');
  for (const unapproved of [commitTree(candidate.tree, message, stray), commitTree(candidate.tree, message, fixture.base, stray), commitTree(candidate.tree, 'other', fixture.base)]) {
    git(task.worktree, 'reset', '-q', '--soft', unapproved);
    await refused(direct, /게시 중단\(커밋 대조\).*부모·커밋 메시지 불일치/);
    assert.equal(head(), unapproved);
  }
  git(task.worktree, 'reset', '-q', '--soft', commit);
  assert.equal(remote.length, 2);
  // 같은 브랜치에 head가 다른 열린 PR이 있으면 push 전에 멈춘다.
  open = [{ number: 8, isCrossRepository: false, isDraft: false, headRefOid: 'f'.repeat(40), baseRefName: 'main', body: 'other' }];
  await refused(direct, /게시 중단\(기존 PR 조회\).*#8/);
  assert.equal(remote.length, 3);
  open = [];
  // 봉투 저장소는 다른 후보의 봉투를 원격 쓰기 전에 거부하고, 맞는 한 줄을 남은 검증 뒤에 싣는다.
  assert.throws(() => enveloped(envelope({ candidate: { digest: '0'.repeat(64), count } })), /봉투의 후보 지문/);
  assert.equal(remote.length, 3);
  assert.equal(enveloped(envelope()).reusedCommit, true);
  assert.equal(git(bare, 'for-each-ref', '--format=%(objectname) %(refname)'), commit + ' refs/heads/' + task.branch);
  assert.ok(created.body.endsWith('- [ ] L1 | 남는 한계 Low: 한계 하나\n\n' + envelope() + '\n'));
  assert.equal(receipts.decodeEnvelope(created.body).run, qa.token);
  assert.ok(created.body.includes(focusedRow().command + ' herdr-qa-receipt`&#58;`v2`'));

  // 재실행은 확인된 커밋을 재사용해 PR을 만들고 ci로 연결한다.
  const result = await direct();
  assert.deepEqual([result.pr, result.head, result.reusedCommit, result.reusedPr, result.attached.phase], [9, commit, true, false, 'ci']);
  assert.deepEqual([created.title, created.args[created.args.indexOf('--base') + 1], created.args[created.args.indexOf('--head') + 1]], ['feat: 게시 제목', 'main', task.branch]);
  for (const text of ['- 판정: PASS (1회차, `' + qa.token + '`)', candidate.fingerprint, '- hh-focused passed: `' + focusedRow().command + '` — exit 0', '- L1 (Low): 한계 하나',
    '## 남은 검증\n\n- [ ] live (AC1) | 환경: 배포 후 | 확인: 화면의 herdr-qa-receipt<!-- -->:v2 대조\n- [ ] L1 | 남는 한계 Low: 한계 하나\n', '&lt;details> @&#8203;someone',
    '(&lt;!-- herdr-qa-receipt<!-- -->:v2 base64url --> 한 줄 주석)']) assert.ok(created.body.includes(text), text + '\n' + created.body);
  assert.throws(() => receipts.decodeEnvelope(created.body), /영수증\(herdr-qa-receipt:v2\)이 없다/);
  const published = fixture.ledger().tasks[task.id].x_flow;
  assert.deepEqual([published.phase, published.delivery.pr, published.delivery.original], ['ci', 9, { head: commit, base: task.base, tree: candidate.tree }]);
  await refused(direct, /게시 대기 업무만/);
  // PR 생성 뒤 연결만 실패한 재시도는 같은 head·본문의 열린 PR을 재사용한다.
  writeFileSync(fixture.ledgerFile, saved);
  open = [{ number: 9, url: result.url, isCrossRepository: false, isDraft: false, headRefOid: commit, baseRefName: 'main', body: created.body.replaceAll('\n', '\r\n') }];
  const writes = remote.length, again = await direct();
  assert.deepEqual([again.reusedPr, again.attached.phase, remote.slice(writes)], [true, 'ci', ['pr list']]);
  // 같은 head의 열린 PR 본문만 다르면(재시도 사이 실행 증거 갱신) push 없이 본문을 갱신해 연결한다.
  writeFileSync(fixture.ledgerFile, saved);
  const body = created.body;
  open = [{ number: 9, url: result.url, isCrossRepository: false, isDraft: false, headRefOid: commit, baseRefName: 'main', body: 'stale evidence' }];
  const before = remote.length, third = await direct();
  assert.deepEqual([third.reusedPr, third.attached.phase, remote.slice(before), created.body], [true, 'ci', ['pr list', 'pr edit'], body]);
});

test('HH direct-publish 브랜치 재사용: 원격 main에 병합된 앞 업무 tip만 조회한 OID lease로 덮어쓰고, 미병합·경합·열린 PR은 보존한다', async t => {
  const load = createRequire(import.meta.url);
  const { publish, execute } = load(join(built.release, 'core/direct-publish.cjs'));
  if (!/force-with-lease/.test(publish.toString())) return;
  const repo = mkdtempSync(join(tmpdir(), 'hh-reuse-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const bare = join(repo, '.git', 'origin.git'), url = 'https://github.com/fixture/hh.git', branch = 'feat/SW-0227', ref = 'refs/heads/' + branch;
  git(repo, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'HH fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(repo, 'config', k, v);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'init', '-q', '--bare', bare);
  git(repo, 'remote', 'add', 'origin', url);
  git(repo, 'push', '-q', bare, 'main');
  // 앞 업무 커밋은 원격에만 있다(로컬에 없는 객체도 원격 main을 받아 판정하는지 본다).
  const tree = git(bare, 'rev-parse', base + '^{tree}');
  const remoteCommit = (message, ...parents) => git(bare, 'commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', message);
  const previous = remoteCommit('previous task', base), merged = remoteCommit('merge previous', base, previous), stray = remoteCommit('unmerged', base);
  git(bare, 'update-ref', 'refs/heads/main', merged);
  git(repo, 'switch', '-qc', branch, base);
  const bytes = Buffer.from('second task\n');
  writeFileSync(join(repo, 'candidate.txt'), bytes);
  git(repo, 'add', 'candidate.txt');
  git(repo, 'commit', '-qm', 'candidate');
  const head = git(repo, 'rev-parse', 'HEAD');
  const tip = () => git(bare, 'rev-parse', ref);
  let open = [], calls = [], beforePush = null, attached = [];
  const exec = (cwd, file, args, options) => {
    if (file === 'gh') {
      calls.push(args.slice(0, 2).join(' '));
      return args[1] === 'list' ? JSON.stringify(open) : 'https://github.com/fixture/hh/pull/1\n';
    }
    if (args[0] === 'remote' && args[1] === 'get-url') return url + '\n';
    if (args[0] === 'ls-remote' || args[0] === 'push') calls.push(args.join(' '));
    if (args[0] === 'push') beforePush?.();
    return execute(cwd, file, args.map(a => a === url || a === 'origin' ? bare : a), options);
  };
  const task = { id: 'HH-031', title: 'Second task', worktree: repo, branch, base,
    candidate: { head, fingerprint: 'fixture', paths: [{ path: 'candidate.txt', mode: '100644', status: 'A', sha256: createHash('sha256').update(bytes).digest('hex') }] },
    x_flow: { version: 2, phase: 'publish', authorization: 'fixture', plan: {}, verification: { verdict: 'PASS', candidate: 'fixture', criteria: [], checks: [] } } };
  const go = (remoteTip, prs = []) => {
    if (remoteTip) git(bare, 'update-ref', ref, remoteTip); else spawnSync('git', ['update-ref', '-d', ref], { cwd: bare });
    open = prs; calls = []; attached = [];
    return publish(task, { repository: 'fixture/hh', envelope: 'none', summary: 'Second task', qa: { token: 'fixture' } },
      { checkCandidate() {}, checkCommitted() {}, attach: n => { attached.push(n); } }, exec);
  };
  const plain = 'push --no-follow-tags origin ' + head + ':' + ref;
  const lsRemote = 'ls-remote ' + url + ' ' + ref + ' refs/heads/main';

  // AC1: 열린 PR이 없고 앞 업무 tip이 원격 main에 병합됐으면 조회한 OID lease로 덮어쓰고 새 PR을 만든다.
  assert.throws(() => git(repo, 'cat-file', '-e', previous));
  assert.equal(go(previous).pr, 1);
  assert.deepEqual([calls, tip(), attached], [['pr list', lsRemote,
    'push --no-follow-tags --force-with-lease=' + ref + ':' + previous + ' origin ' + head + ':' + ref, 'pr create'], head, [1]]);
  // AC2: 병합되지 않은 tip은 덮어쓰지 않고 원인을 알리며 PR을 만들지 않는다.
  assert.throws(() => go(stray), new RegExp('게시 중단\\(원격 업무 브랜치 조회\\): .*tip ' + stray + '이 원격 main에 병합되지 않아 덮어쓰지 않는다'));
  assert.deepEqual([calls, tip(), attached], [['pr list', lsRemote], stray, []]);
  // AC2: 재사용할 수 없는 열린 PR(draft)이 있으면 조회·push 전에 PR 번호와 함께 멈춘다.
  assert.throws(() => go(previous, [{ number: 7, isCrossRepository: false, isDraft: true, headRefOid: previous, baseRefName: 'main', body: 'x' }]), /게시 중단\(기존 PR 조회\).*#7/);
  assert.deepEqual([calls, tip()], [['pr list'], previous]);
  // AC3: 조회 뒤 push 직전에 ref가 제3의 커밋으로 움직이면 lease가 거절되고 그 커밋은 보존되며 PR 생성·연결이 없다.
  const third = remoteCommit('third', previous);
  beforePush = () => git(bare, 'update-ref', ref, third);
  assert.throws(() => go(previous), /게시 중단\(push\)/);
  beforePush = null;
  assert.deepEqual([calls.filter(c => c.startsWith('pr ')), tip(), attached], [['pr list'], third, []]);
  // AC4: 원격 브랜치가 없는 최초 게시와 같은 SHA 재시도는 일반 push다.
  go(null);
  assert.deepEqual([calls, tip()], [['pr list', lsRemote, plain, 'pr create'], head]);
  go(head);
  assert.deepEqual([calls, tip()], [['pr list', lsRemote, plain, 'pr create'], head]);
  // AC4: 기존 열린 PR 재사용(이미 커밋된 후보)은 조회 없이 일반 push하고 본문을 갱신한다.
  const reused = go(base, [{ number: 5, url: 'https://github.com/fixture/hh/pull/5', isCrossRepository: false, isDraft: false, headRefOid: base, baseRefName: 'main', body: 'old' }]);
  assert.deepEqual([reused.reusedPr, calls, attached], [true, ['pr list', plain, 'pr edit'], [5]]);
  assert.equal(tip(), head);
});

test('HH revalidate 재구현: 병합한 main으로 기준을 옮겨 수집하고, 이미 커밋된 후보를 기존 PR에 push·본문 갱신·연결한다', async t => {
  const load = createRequire(import.meta.url);
  if (!load(join(built.release, 'core/workflow.cjs')).mergedBase) return;
  const { execute } = load(join(built.release, 'core/direct-publish.cjs'));
  const fixture = await setup(t);
  const { repo, base, main, herdr, run, refused } = fixture;
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Revalidate.\n');
  const { id, worktree, branch } = await main(['add', '--title', 'Revalidate', '--desc-file', request, '--workflow', 'v2', '--kind', 'bug-fix', '--slug', 'revalidate',
    '--authorization', 'Fixture authorization'], { cwd: repo, terminal: 't-lead', herdr });
  const dispatch = async () => (await run('dispatch ' + id)).run;
  const report = (r, verdict = 'DONE') => writeJson(join(r.dir, 'implement.json'), { run: r.token, verdict, summary: 'fixture', checks: [{ command: 'x', exit: 0 }] });
  const pass = async () => {
    const qa = await dispatch();
    writeJson(join(qa.dir, 'verification.json'), { run: qa.token, version: 2, verdict: 'PASS', candidate: fixture.ledger().tasks[id].candidate.fingerprint, findings: [],
      criteria: [{ id: 'AC1', status: 'passed', evidence: 'contents' }], checks: [{ id: 'hh-focused', command: focusedRow().command, status: 'passed', evidence: 'exit 0' }] });
    await run('collect ' + id);
    return qa;
  };
  const research = await dispatch();
  writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'fixture', planned_files: ['tracked.txt'] });
  writeJson(join(research.dir, 'verification-plan.json'), focusedPlan(research.token));
  await run('collect ' + id);
  const first = await dispatch();
  assert.doesNotMatch(promptOf(first), /main 이동 재구현/);
  writeFileSync(join(worktree, 'tracked.txt'), 'candidate\n');
  git(worktree, 'commit', '-qam', 'candidate');
  const published = git(worktree, 'rev-parse', 'HEAD');
  report(first);
  await run('collect ' + id);
  await pass();
  const prView = number => ({ number, url: 'https://github.com/faysia320/herdr-harness/pull/9', state: 'OPEN', isCrossRepository: false, isDraft: false,
    headRefName: branch, headRefOid: git(worktree, 'rev-parse', 'HEAD'), baseRefName: 'main', body: 'old body' });
  await run('flow-attach-pr ' + id + ' --pr 9', 't-lead', { prView });

  // CI 대기 중 DEV-14가 먼저 움직인 main을 동기화한 커밋은 원격 업무 브랜치에만 있다. 로컬 업무 브랜치는 최초 게시 커밋에 남는다.
  const bare = join(repo, '.local/origin.git');
  git(repo, 'init', '-q', '--bare', bare);
  writeFileSync(join(repo, 'synced.txt'), 'synced\n');
  git(repo, 'add', '--', 'synced.txt');
  git(repo, 'commit', '-qm', 'synced');
  const firstMove = git(repo, 'rev-parse', 'HEAD');
  const sync = git(repo, 'commit-tree', git(repo, 'merge-tree', '--write-tree', firstMove, published), '-p', published, '-p', firstMove, '-m', 'Sync main for PR #9 (DEV-14)');
  git(repo, 'push', '-q', bare, sync + ':refs/heads/' + branch);

  // main이 후보 경로까지 옮겨 revalidate가 나온다. 재구현이 병합하면 새 main을 기준으로 후보를 잡는다.
  writeFileSync(join(repo, 'tracked.txt'), 'upstream\n');
  writeFileSync(join(repo, 'upstream-only.txt'), 'upstream\n');
  git(repo, 'add', '--', 'tracked.txt', 'upstream-only.txt');
  git(repo, 'commit', '-qm', 'upstream');
  const moved = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', bare, moved + ':refs/heads/main');
  git(repo, 'update-ref', 'refs/remotes/origin/main', moved);
  await run('flow-deliver ' + id + ' --apply', 't-lead', { delivery: () => ({ phase: 'revalidate', reasons: ['QA 경로 겹침: tracked.txt'] }) });
  await run('flow-resume ' + id + ' --stage implement --evidence main-moved');
  let again = await dispatch();
  assert.match(promptOf(again), /main 이동 재구현: .*git merge origin\/<업무 브랜치>로 .*이어서 git merge origin\/main/);
  assert.equal(git(worktree, 'branch', '--show-current'), branch);
  git(worktree, '-c', 'url.' + bare + '.insteadOf=' + git(repo, 'remote', 'get-url', 'origin'), 'fetch', '-q', 'origin', branch, 'main');
  git(worktree, 'merge', '-q', '--no-edit', 'origin/' + branch);
  git(worktree, 'merge', '-q', '--no-edit', '-X', 'ours', 'origin/main');
  // 병합 뒤 origin/main이 더 움직여도 병합된 지점까지만 옮긴다.
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'later');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  report(again);
  writeFileSync(join(worktree, 'outside.txt'), 'outside\n');
  await refused(() => run('collect ' + id), /예정 경로 밖/);
  rmSync(join(worktree, 'outside.txt'));
  // BLOCKED 회차는 기준을 저장하지 않고, 재개한 다음 회차가 이어서 옮긴다.
  report(again, 'BLOCKED');
  assert.equal((await run('collect ' + id)).base, base);
  await run('flow-resume ' + id + ' --evidence retry');
  again = await dispatch();
  report(again);
  const task = await run('collect ' + id);
  assert.deepEqual([task.base, task.candidate.x_base, task.candidate.paths.map(p => p.path), task.x_flow.recovery.revalidate], [moved, moved, ['tracked.txt'], undefined]);
  assert.deepEqual(task.history.at(-1).base, { from: base, to: moved });
  const event = fixture.stored()[1].trim().split('\n').map(line => JSON.parse(line)).findLast(e => e.event === 'collect');
  assert.deepEqual([event.stage, event.base], ['implement', { from: base, to: moved }]);
  const qa = await pass();
  assert.match(promptOf(qa), new RegExp('Base: ' + moved));

  // 이미 커밋된 후보: 커밋 없이 검증한 HEAD를 원격 동기화 커밋 위에 일반 push하고 기존 PR의 본문을 갱신해 연결한다.
  const head = git(worktree, 'rev-parse', 'HEAD');
  assert.equal(git(worktree, 'merge-base', sync, head), sync);
  const open = { number: 9, url: 'https://github.com/faysia320/herdr-harness/pull/9', isCrossRepository: false, isDraft: false, headRefOid: sync, baseRefName: 'main', body: 'old body' };
  const calls = [];
  let failing = null, body = null;
  const exec = (cwd, file, args, options) => {
    assert.notEqual(args[0], 'commit');
    const name = file === 'gh' ? args.slice(0, 2).join(' ') : args[0];
    if (file !== 'gh' && name !== 'push') return execute(cwd, file, args, options);
    calls.push(name);
    if (failing === name) throw new Error('fixture ' + name + ' failed');
    if (name === 'push') return execute(cwd, file, args.map(a => a === 'origin' ? bare : a), options);
    if (name === 'pr list') return JSON.stringify([open]);
    assert.deepEqual([name, args[2]], ['pr edit', '9']);
    body = readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
    return '';
  };
  const direct = () => run('direct-publish ' + id, 't-lead', { publishExec: exec, prView });
  failing = 'push';
  await refused(direct, /게시 중단\(push\).*\[PR #9\]/);
  failing = 'pr edit';
  await refused(direct, /게시 중단\(PR 본문 갱신\)/);
  failing = null;
  calls.length = 0;
  const result = await direct();
  assert.deepEqual([result.pr, result.head, result.reusedCommit, result.reusedPr, result.attached.phase, calls], [9, head, true, true, 'ci', ['pr list', 'push', 'pr edit']]);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + branch), head);
  assert.ok(body.includes(qa.token) && body.includes(moved));
  assert.deepEqual(fixture.ledger().tasks[id].x_flow.delivery.original, { head, base: moved, tree: task.candidate.tree });
});

test('HH 게시 대기 중 계획 변경 결정: QA·게시 허가 철회 → 재조사·재동결 → 새 QA → 게시 인계', async t => {
  if (!scopedRelease) return;
  const fixture = await setup(t);
  const { repo, main, herdr, run, refused } = fixture;
  const lead = { cwd: repo, terminal: 't-lead', herdr };
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Check title copy in the correct environment.\n');
  const add = slug => main(['add', '--title', slug, '--desc-file', request, '--workflow', 'v2', '--kind', 'feature', '--slug', slug,
    '--authorization', 'fixture'], lead);
  const task = await add('late-decision'), other = await add('other');
  const ask = (key, question) => { writeJson(join(repo, '.local/q.json'), question); return main(['decision', 'request', key, '--file', join(repo, '.local/q.json')], lead); };
  const answer = (key, value) => { writeJson(join(repo, '.local/a.json'), value);
    return main(['decision', 'resolve', key, '--file', join(repo, '.local/a.json'), '--revision', '1'], lead); };
  const suiteRow = focusedRow();
  const copyQa = { id: 'copy-check', location: 'independent-qa', executor: 'git-read', command: 'git diff -- tracked.txt', criteria: ['AC1'] };
  const copyLater = { id: 'copy-check', location: 'follow-up', criteria: ['AC1'], environment: 'On device after deployment', verify: 'Copy the title and compare with the source' };
  // 조사 → 구현 → 독립 QA PASS 한 바퀴. QA는 동결 계획의 독립 QA 검사만 보고한다.
  const cycle = async checkScopes => {
    const research = (await run('dispatch ' + task.id)).run;
    const checks = checkScopes.filter(r => r.location === 'independent-qa').map(r => r.id);
    writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'title copy plan', planned_files: ['tracked.txt'] });
    writeJson(join(research.dir, 'verification-plan.json'), { run: research.token, version: 2, criteria: ['AC1'], checks, checkScopes });
    await run('collect ' + task.id);
    const implementation = (await run('dispatch ' + task.id)).run;
    writeFileSync(join(task.worktree, 'tracked.txt'), 'copied title\n');
    writeJson(join(implementation.dir, 'implement.json'), { run: implementation.token, verdict: 'DONE', summary: 'updated title',
      checks: [{ command: 'git diff -- tracked.txt', exit: 0 }] });
    const implemented = await run('collect ' + task.id);
    const qa = (await run('dispatch ' + task.id)).run;
    writeJson(join(qa.dir, 'verification.json'), { run: qa.token, version: 2, candidate: implemented.candidate.fingerprint, verdict: 'PASS',
      criteria: [{ id: 'AC1', status: 'passed', evidence: 'fixture evidence' }], findings: [],
      checks: checkScopes.filter(r => r.location === 'independent-qa').map(r => ({ id: r.id, command: r.command, status: 'passed', evidence: 'fixture evidence' })) });
    assert.equal((await run('collect ' + task.id)).x_flow.phase, 'publish');
    return { research, qa };
  };
  // 대응 시험이 없는 변경은 git-read 한 행만으로 동결·QA PASS·게시 인계한다.
  await cycle([copyQa]);
  assert.equal((await run('publish-check ' + task.id, 't-other')).allowed, true);

  // QA PASS 뒤 계획을 바꾸는 결정이 생겼다. 열린 동안은 물론 해소한 뒤에도 Lead가 판정하기 전에는 게시하지 않는다.
  await ask('copy-timing', { task: task.id, question: 'When to check copy?', source: 'publisher report',
    options: [{ label: 'On device after deployment', impact: 'follow-up' }, { label: 'In QA', impact: '' }] });
  await assert.rejects(run('publish-check ' + task.id, 't-other'), /미해소/);
  const quote = 'Move copy-check from required QA to follow-up on device after deployment.';
  await answer('copy-timing', { selection: 'On device after deployment', quote, source: 'fixture user' });
  // 다른 업무의 결정은 이 업무의 게시를 막지 않는다.
  await ask('other-late', { task: other.id, question: 'Other?', source: 'fixture' });
  await answer('other-late', { quote: 'other answer', source: 'fixture user' });
  await assert.rejects(run('publish-check ' + task.id, 't-other'), /QA 이후 해소된 결정의 계획 영향을 판정하지 않았다: copy-timing revision 2\. /);
  await refused(() => fixture.close(task.id, 'fixture exception'), /QA 이후 해소된 결정/);
  for (const [args, pattern] of [
    ['--stage research --evidence copy-timing-r2', /게시 대기 업무는 해소 결정/],
    ['--stage implement --decision copy-timing --revision 2 --evidence x', /게시 대기 업무는 해소 결정/],
    ['--stage research --decision copy-timing --revision 1 --evidence x', /copy-timing의 현재 revision은 2이다/],
    ['--stage research --decision other-late --revision 2 --evidence x', /이 업무에 연결된 해소 결정이 아니다: other-late/],
    ['--stage research --decision copy-timing --evidence x', /--revision이 함께 필요하다/],
    ['--stage research --revision 2 --evidence x', /--revision은 --decision과 함께/],
    ['--stage research --decision copy-timing --revision 2', /근거/],
  ]) await refused(() => run('flow-resume ' + task.id + ' ' + args), pattern);

  // 결정 ID·revision·변경 근거로 게시 허가를 철회하고 재조사로 되돌린다. 이전 QA·게시 허가는 남지 않는다.
  const verified = fixture.ledger().tasks[task.id].x_flow.verification.digest;
  const resumed = await run('flow-resume ' + task.id + ' --stage research --decision copy-timing --revision 2 --evidence copy-check-to-follow-up');
  assert.deepEqual([resumed.state, resumed.pending, resumed.phase], ['RESEARCHING', 'research', 'work']);
  const withdrawn = fixture.ledger().tasks[task.id];
  assert.deepEqual([withdrawn.x_flow.plan, withdrawn.x_flow.verification, withdrawn.x_flow.delivery, withdrawn.x_flow.runner], [null, null, null, undefined]);
  assert.deepEqual([withdrawn.x_flow.recovery.decision, withdrawn.x_flow.recovery.withdrawn, withdrawn.x_flow.recovery.evidence],
    [{ id: 'copy-timing', revision: 2 }, { phase: 'publish', verification: verified, pr: null }, 'copy-check-to-follow-up']);
  assert.deepEqual(withdrawn.history.slice(-2).map(h => [h.from, h.to]), [['QA', 'BLOCKED'], ['BLOCKED', 'RESEARCHING']]);
  assert.match(withdrawn.history.at(-2).why, /결정 copy-timing revision 2로 게시 대기 QA·게시 허가 철회/);
  await assert.rejects(run('publish-check ' + task.id, 't-other'), /게시 대기 업무만/);
  await refused(() => fixture.close(task.id, 'fixture exception'), /PR이 연결되지 않은/);

  // 재조사·재동결·새 QA의 지시서에 결정이 들어가고, 옮긴 검사는 QA가 실행하지 않는 후속 확인이 된다.
  const second = await cycle([suiteRow, copyLater]);
  const decision = { id: 'copy-timing', task: task.id, question: 'When to check copy?', selection: 'On device after deployment', quote, source: 'fixture user', revision: 2 };
  const projected = list => list.map(({ resolvedAt, ...rest }) => rest);
  for (const stage of [second.research, second.qa]) assert.deepEqual(projected(injected(stage)), [decision]);
  assert.match(promptOf(second.qa), /후속 확인 항목은 실행하지도 checks에 적지도 않는다: copy-check/);
  assert.deepEqual(fixture.ledger().tasks[task.id].x_flow.plan.checkScopes, [suiteRow, copyLater]);
  const line = 'copy-check (AC1) | 환경: On device after deployment | 확인: Copy the title and compare with the source';
  const handoff = await run('publish-check ' + task.id, 't-other');
  assert.equal(handoff.allowed, true);
  assert.deepEqual(projected(handoff.decisions), [decision]);
  assert.deepEqual(handoff.remainingVerification, [{ id: 'copy-check', criteria: ['AC1'], environment: 'On device after deployment',
    verify: 'Copy the title and compare with the source', line }]);

  // CI 대기 중(PR 연결 뒤)의 결정도 병합 판정 전에 막고, 철회 기록에 연결했던 PR을 남긴다.
  git(task.worktree, 'add', '--', 'tracked.txt');
  git(task.worktree, 'commit', '-m', 'verified candidate');
  const head = git(task.worktree, 'rev-parse', 'HEAD');
  let views = 0;
  const prView = () => (views++, { number: 9, url: 'https://github.com/faysia320/herdr-harness/pull/9', state: 'OPEN', isCrossRepository: false, isDraft: false,
    headRefName: task.branch, headRefOid: head, baseRefName: 'main', body: '## 남은 검증\n- [ ] ' + line + '\n' });
  assert.equal((await main(['flow-attach-pr', task.id, '--pr', '9'], { ...lead, prView })).phase, 'ci');
  await ask('ci-late', { task: task.id, question: 'Also check on tablet?', source: 'fixture' });
  await answer('ci-late', { quote: 'Yes, add a tablet follow-up.', source: 'fixture user' });
  const delivery = () => assert.fail('결정 판정 전에는 병합 판정을 부르지 않는다.');
  await refused(() => run('flow-deliver ' + task.id + ' --apply', 't-lead', { delivery }), /QA 이후 해소된 결정의 계획 영향을 판정하지 않았다: ci-late revision 2/);
  // 연결된 PR을 먼저 조회해 아직 열려 있을 때만 QA·게시 근거를 철회한다.
  views = 0;
  const fromCi = await run('flow-resume ' + task.id + ' --stage research --decision ci-late --revision 2 --evidence add-tablet-follow-up', 't-lead', { prView });
  assert.deepEqual([fromCi.state, views], ['RESEARCHING', 1]);
  const reset = fixture.ledger().tasks[task.id].x_flow;
  assert.deepEqual([reset.delivery, reset.recovery.withdrawn.phase, reset.recovery.withdrawn.pr], [null, 'ci', 9]);
});

test('HH CI 대기 중 결정 재조사: 연결 PR이 이미 병합됐거나 상태를 확정할 수 없으면 대장을 그대로 두고 병합 증명으로 안내한다', async t => {
  if (!scopedRelease) return;
  const fixture = await setup(t);
  const { repo, base, main, herdr, run, refused } = fixture;
  const lead = { cwd: repo, terminal: 't-lead', herdr };
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Check copy in the correct environment.\n');
  const task = await main(['add', '--title', 'Merge pending proof', '--desc-file', request, '--workflow', 'v2', '--kind', 'feature',
    '--slug', 'pending-proof', '--authorization', 'fixture'], lead);
  writeFileSync(join(task.worktree, 'tracked.txt'), 'copied title\n');
  git(task.worktree, 'add', '--', 'tracked.txt');
  git(task.worktree, 'commit', '-m', 'QA candidate');
  const { context, candidate } = await import(pathToFileURL(join(repo, '.agents/harness/repository.mjs')));
  const current = candidate(context(repo, herdr), task);
  const anchor = { head: current.head, base, tree: current.tree };
  const url = 'https://github.com/faysia320/herdr-harness/pull/9';
  // 병합을 요청한 뒤 증명이 대장에 닿기 전: 대장은 CI 대기(ci)지만 서버의 PR은 이미 MERGED다.
  fixture.edit(ledger => Object.assign(ledger.tasks[task.id], { state: 'QA', pending: null, candidate: current,
    x_flow: { ...ledger.tasks[task.id].x_flow, phase: 'ci', verification: { verdict: 'PASS', candidate: current.fingerprint, digest: 'fixture-qa' },
      delivery: { pr: 9, url, ...anchor, original: anchor } } }));
  writeJson(join(repo, '.local/q.json'), { task: task.id, question: 'Add a device check?', source: 'fixture' });
  await main(['decision', 'request', 'late', '--file', join(repo, '.local/q.json')], lead);
  writeJson(join(repo, '.local/a.json'), { quote: 'Add a device check after deployment.', source: 'fixture user' });
  await main(['decision', 'resolve', 'late', '--file', join(repo, '.local/a.json'), '--revision', '1'], lead);
  const merged = { number: 9, url, state: 'MERGED', isDraft: false, isCrossRepository: false, headRefName: task.branch, headRefOid: current.head,
    baseRefName: 'main', mergeCommit: { oid: current.head }, mergedAt: new Date().toISOString() };
  const resume = prView => main(['flow-resume', task.id, '--stage', 'research', '--decision', 'late', '--revision', '2', '--evidence', 'new device check'],
    { ...lead, prView });
  const next = ' QA·게시 근거는 그대로 둔다\\. 병합됐으면 flow-prove-merged ' + task.id + '로 증명하고 결정 late은 후속 업무로 다룬다\\.';
  const before = fixture.ledger().tasks[task.id];
  let views = 0;
  // 재조사 전에 연결된 PR을 조회한다. 병합됐거나 조회 실패·다른 PR·상태 없음이면 QA·게시 anchor·delivery를 지우지 않는다.
  for (const [view, pattern] of [
    [() => (views++, merged), new RegExp('연결된 PR #9이 이미 병합돼 재조사하지 않는다\\.' + next)],
    [() => { views++; throw new Error('gh: network unreachable'); }, new RegExp('연결된 PR #9의 상태를 확정할 수 없어 재조사하지 않는다\\(gh: network unreachable\\)\\.' + next)],
    [() => (views++, { ...merged, number: 10 }), new RegExp('연결된 PR #9의 상태를 확정할 수 없어 재조사하지 않는다\\.' + next)],
    [() => (views++, { ...merged, state: undefined }), /연결된 PR #9의 상태를 확정할 수 없어/],
  ]) await refused(() => resume(view), pattern);
  assert.equal(views, 4);
  assert.deepEqual(fixture.ledger().tasks[task.id], before);
  // 대장이 그대로이므로 안내대로 병합 증명을 수집할 수 있다.
  const proved = await run('flow-prove-merged ' + task.id, 't-lead', { delivery: () => ({ phase: 'merged', pr: 9, url, head: anchor.head,
    branch: task.branch, merge: base, base, tree: anchor.tree, original: anchor }) });
  assert.deepEqual([proved.phase, fixture.ledger().tasks[task.id].state], ['merged', 'DONE']);
});

test('HH git-read 실행 수단은 조회 옵션만 받고 파일 출력·외부 명령 옵션과 셸 확장을 동결에서 거부한다', () => {
  if (!scopedRelease) return;
  const { freezePlan } = createRequire(import.meta.url)(join(built.release, 'core/workflow.cjs'));
  const { qa_executors: executors } = JSON.parse(readFileSync(join(root, '.agents/harness/config.json'), 'utf8'));
  // HH는 전체 suite 수단·어댑터 필수 검사를 두지 않는다. git-read 한 행만으로 동결된다.
  assert.deepEqual(Object.keys(executors).sort(), ['git-read', 'node-test']);
  const freeze = command => freezePlan({ version: 2, criteria: ['AC1'], checks: ['docs'], checkScopes: [
    { id: 'docs', location: 'independent-qa', executor: 'git-read', command, criteria: ['AC1'] }] }, { executors });
  for (const command of ['git diff --name-only 2451c13adaf5e201e3b3d8712d16035ff11addc9', 'git ls-files --others --exclude-standard',
    'git diff --check 2451c13', 'git diff 2451c13 -- README.md .agents/harness/README.md', 'git show HEAD:README.md',
    'git log --oneline -5 origin/main..HEAD', 'git grep -n planScopeVersion -- core', 'git log --format=%H -n 1', 'git diff --diff-filter=AM --name-status main'])
    assert.equal(freeze(command).checkScopes[0].command, command);
  for (const command of ['git diff --output=README.md', 'git diff --output README.md', 'git log --output=x', 'git show --output=x HEAD',
    'git grep -O cat x', 'git grep -Ocat x', 'git grep --open-files-in-pager=cat x', 'git diff --ext-diff', 'git diff --textconv', 'git diff --no-index a b',
    "git diff '--output=README.md'", 'git diff "--output"=README.md', 'git diff {--output=README.md,x}', 'git diff [-]-output=README.md',
    'git diff x,--output=README.md', 'git diff $(x)', 'git diff a; rm b', 'git diff \\--output=x'])
    assert.throws(() => freeze(command), /실행 수단 git-read의 명령 형식과 다르다: docs/, command);
});

test('HH 이전 release: 기존 계획 형식·지시서를 유지하고 결정 주입·새 조회를 부르지 않는다', async t => {
  const fixture = await setup(t);
  const { repo, binding, main, herdr, run } = fixture;
  const legacy = preScopeRelease(t);
  writeJson(binding, { ...JSON.parse(readFileSync(binding, 'utf8')), ...legacy });
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Legacy fixture.\n');
  const lead = { cwd: repo, terminal: 't-lead', herdr };
  const task = await main(['add', '--title', 'Legacy', '--desc-file', request, '--workflow', 'v2', '--kind', 'feature', '--slug', 'legacy',
    '--authorization', 'Fixture authorization'], lead);
  writeJson(join(repo, '.local/q.json'), { task: task.id, question: 'Legacy?', source: 'fixture' });
  await main(['decision', 'request', 'legacy', '--file', join(repo, '.local/q.json')], lead);
  writeJson(join(repo, '.local/a.json'), { quote: 'LEGACY_DECISION_QUOTE', source: 'fixture user' });
  await main(['decision', 'resolve', 'legacy', '--file', join(repo, '.local/a.json'), '--revision', '1'], lead);
  // 이 release의 결정함은 새 조회를 거부한다. 아래 위임이 성공하면 어댑터가 새 조회를 부르지 않은 것이다.
  const stateDir = fixture.state, ledger = fixture.ledger();
  assert.throws(() => adapter.bridge(binding, { project: 'herdr-harness', stateDir, ledger, action: 'resolved-for-task', task: task.id }), /Lead 세션만/);
  const research = (await run('dispatch ' + task.id)).run;
  const guide = promptOf(research);
  assert.match(guide, /Write verification-plan\.json with \{run, version:2, criteria:\[IDs\], checks:\[IDs\]\}\. In summary name the exact node --test files/);
  assert.doesNotMatch(guide, /hh-suite/);
  assert.match(guide, /"checks":\["필수 검사 식별자"\]\}\./);
  assert.doesNotMatch(guide, /checkScopes|해소 결정|LEGACY_DECISION_QUOTE/);
  // 보정 전송 도구가 없는 release는 기존 hc send 완료 보고를 유지한다.
  assert.match(guide, /send the result to the Lead: hc send t-lead "/);
  writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'legacy plan', planned_files: ['tracked.txt'] });
  writeJson(join(research.dir, 'verification-plan.json'), { run: research.token, version: 2, criteria: ['AC1'], checks: ['hh-focused', 'browser'] });
  assert.equal((await run('collect ' + task.id)).state, 'READY_TO_IMPLEMENT');
  assert.deepEqual(fixture.ledger().tasks[task.id].x_flow.plan, { version: 2, criteria: ['AC1'], checks: ['hh-focused', 'browser'] });
  const implementation = (await run('dispatch ' + task.id)).run;
  assert.doesNotMatch(promptOf(implementation), /해소 결정|LEGACY_DECISION_QUOTE/);
  const status = await run('flow-status ' + task.id, 't-other');
  assert.equal(Object.hasOwn(status, 'remainingVerification'), false);
});

// fs.renameSync를 바꿔 대장 교체 실패를 주입한다. decide(to)가 오류 코드를 돌려주면 그 rename을 실패시킨다.
function injectRename(t, decide) {
  const original = fs.renameSync;
  fs.renameSync = (from, to) => {
    const code = decide(to);
    if (code) throw Object.assign(new Error('fixture rename ' + code), { code });
    return original(from, to);
  };
  syncBuiltinESMExports();
  const restore = () => { fs.renameSync = original; syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

test('대장 교체 재시도: EPERM·EACCES·EBUSY 일시 실패 뒤 성공하고, 지속 실패는 제한 횟수 뒤·다른 오류는 즉시 원본을 보존한 채 던진다', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-atomic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'ledger.json');
  let attempts = 0, failures = [];
  const restore = injectRename(t, to => to === file && ++attempts && failures.shift());
  const leftovers = () => readdirSync(dir).filter(name => name !== 'ledger.json');
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    writeFileSync(file, 'before');
    attempts = 0;
    failures = [code, code];
    atomic(file, 'after-' + code, { delay: 1 });
    assert.deepEqual([attempts, readFileSync(file, 'utf8'), leftovers()], [3, 'after-' + code, []]);
  }
  writeFileSync(file, 'before');
  attempts = 0;
  failures = Array(10).fill('EPERM');
  assert.throws(() => atomic(file, 'after', { retries: 2, delay: 1 }), { code: 'EPERM' });
  assert.deepEqual([attempts, readFileSync(file, 'utf8'), leftovers()], [3, 'before', []]);
  attempts = 0;
  failures = ['EIO'];
  assert.throws(() => atomic(file, 'after', { delay: 1 }), { code: 'EIO' });
  assert.deepEqual([attempts, readFileSync(file, 'utf8'), leftovers()], [1, 'before', []]);
  restore();
});

test('위임 직후 대장 저장 실패: dispatch·next --go는 방금 띄운 그 회차 터미널만 kill·rm하고 대장·이벤트를 위임 전으로 남긴다', async t => {
  const fixture = await setup(t);
  const { repo, main, herdr, run, sessions, launches, stored } = fixture;
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Ledger save retry.\n');
  const task = await main(['add','--title','Save','--desc-file',request,'--workflow','v2','--kind','bug-fix','--slug','save','--authorization','fixture'],
    { cwd: repo, terminal: 't-lead', herdr });
  let code = null;
  const restore = injectRename(t, to => launches.length && basename(to) === 'ledger.json' ? code : null);
  // 지속 EPERM은 기본 재시도(약 2초) 뒤 실패한다. EIO는 재시도 없이 바로 실패한다.
  for (const [command, failure] of [['dispatch ' + task.id, 'EPERM'], ['next --go', 'EIO']]) {
    const before = stored(), started = launches.length;
    code = failure;
    await assert.rejects(run(command), error => error.code === failure && /대장 저장에 실패해 위임을 되돌렸다/.test(error.message));
    code = null;
    const address = 'stage-' + launches.length;
    assert.equal(launches.length, started + 1);
    assert.deepEqual(stored(), before);
    assert.equal(fixture.kills.at(-1), address);
    assert.equal(fixture.removes.at(-1), address);
    assert.equal(sessions.has(address), false);
  }
  // 레이블이 이 회차와 다른 터미널은 저장이 실패해도 닫지 않는다.
  const before = stored(), kills = fixture.kills.length;
  const foreign = (cwd, args) => {
    const result = herdr(cwd, args);
    if (args[0] === 'run') result.labels['harness.run'] = 'other';
    return result;
  };
  code = 'EIO';
  await assert.rejects(run('dispatch ' + task.id, 't-lead', { herdr: foreign }), /"outcome":"kept"/);
  code = null;
  assert.deepEqual(stored(), before);
  assert.equal(fixture.kills.length, kills);
  assert.equal(sessions.get('stage-' + launches.length).state, 'live');
  restore();
  // 정상 위임은 주소를 담은 대장과 dispatch 이벤트를 한 번 남긴다.
  const dispatched = (await run('dispatch ' + task.id)).run;
  const saved = fixture.ledger().tasks[task.id];
  assert.deepEqual([saved.runs.length, saved.runs[0].terminal, saved.state], [1, dispatched.terminal, 'RESEARCHING']);
  const events = stored()[1].trim().split('\n').map(line => JSON.parse(line)).filter(e => e.event === 'dispatch');
  assert.deepEqual(events.map(e => [e.task, e.stage, e.round]), [[task.id, 'research', 1]]);
});

test('대장 잠금 회수: 소유 PID가 종료된 잠금만 회수하고, 살아 있는 소유자·손상된 잠금은 보존한다', async t => {
  const fixture = await setup(t);
  const { state, run, refused } = fixture;
  await run('recover');
  const lockFile = join(state, 'ledger.lock');
  const child = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  assert.equal(child.status, 0);
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  writeFileSync(lockFile, JSON.stringify({ pid: child.pid, at: new Date().toISOString() }));
  await run('recover');
  assert.deepEqual([existsSync(lockFile), existsSync(lockFile + '.reclaim')], [false, false]);
  for (const content of [JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), '', '{broken']) {
    writeFileSync(lockFile, content);
    await refused(() => run('recover'), /대장 잠금이 사용 중이다/);
    assert.equal(readFileSync(lockFile, 'utf8'), content);
    rmSync(lockFile);
  }
});

test('HH 로컬 단계 설정: launch.mjs로 show·set·reset하고 다음 위임·정책 조회가 같은 값과 지문을 기록하며 잘못된 파일이면 위임하지 않는다', async t => {
  if (!createRequire(import.meta.url)(join(built.release, 'core/execution-policy.cjs')).stageSettings) return t.skip('고정 release가 로컬 단계 설정 이전이다.');
  const fixture = await setup(t);
  const { repo, main, herdr, run, launches, stored, refused, viaLauncher } = fixture;
  const file = join(repo, '.local/store/stage-settings.json'), saved = process.env.HERDR_STAGE_SETTINGS;
  process.env.HERDR_STAGE_SETTINGS = file;
  t.after(() => { if (saved === undefined) delete process.env.HERDR_STAGE_SETTINGS; else process.env.HERDR_STAGE_SETTINGS = saved; });
  const settings = (...args) => {
    const r = viaLauncher('stage-settings', ...args);
    return { code: r.status, out: r.status === 0 || args[0] === 'show' ? JSON.parse(r.stdout) : null, stderr: r.stderr };
  };
  const shown = settings('show');
  assert.deepEqual([shown.code, shown.out.path, shown.out.exists, shown.out.stages.research.cli], [0, file, false, 'codex']);
  const set = settings('set', 'research', '--cli', 'claude', '--model', 'claude-fable-5-2');
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual([set.out.before, set.out.after, set.out.applied.after], [{}, { cli: 'claude', model: 'claude-fable-5-2' }, { cli: 'claude', model: 'claude-fable-5-2', effort: 'high', fast: false }]);
  assert.equal(settings('set', 'research', '--cli', 'codex').code, 2);
  const policy = viaLauncher('policy', '--stage', 'research');
  assert.equal(policy.status, 0, policy.stderr);
  const answered = JSON.parse(policy.stdout);
  const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
  assert.deepEqual([answered.cli, answered.model, answered.policy.stage_settings.sha256], ['claude', 'claude-fable-5-2', sha]);
  await run('recover');
  const request = join(repo, '.local/request.txt');
  writeFileSync(request, 'Local stage settings.\n');
  const task = await main(['add','--title','Stage','--desc-file',request,'--workflow','v2','--kind','feature','--slug','stage','--authorization','fixture'],
    { cwd: repo, terminal: 't-lead', herdr });
  // 잘못된 파일은 위임 터미널을 띄우지 않고 대장도 바꾸지 않는다.
  const good = readFileSync(file);
  writeFileSync(file, '{"research":{"cli":"claude"}}');
  const started = launches.length;
  await refused(() => run('dispatch ' + task.id), /로컬 단계 설정이 올바르지 않아 위임하지 않는다/);
  assert.equal(launches.length, started);
  assert.equal(viaLauncher('policy', '--stage', 'research').status, 2);
  writeFileSync(file, good);
  const research = (await run('dispatch ' + task.id)).run;
  assert.deepEqual([research.cli, research.model], ['claude', 'claude-fable-5-2']);
  const argv = launches.at(-1);
  assert.deepEqual(argv.slice(argv.indexOf('--') + 1, argv.indexOf('--') + 8), ['claude', '--model', 'claude-fable-5-2', '--effort', 'high', '--permission-mode', 'auto']);
  const record = fixture.ledger().tasks[task.id].runs[0].x_execution_policy;
  assert.deepEqual(record.stage_settings, { path: file, sha256: sha, input: { cli: 'claude', model: 'claude-fable-5-2' } });
  assert.deepEqual(record.applied, answered.policy.applied);
  assert.deepEqual({ ...record, release: undefined, fast: undefined }, { ...answered.policy, profile: record.profile, release: undefined, fast: undefined });
  // 진행 중 실행은 바뀌지 않는다. 다음 조회만 새 파일을 읽는다.
  const before = stored()[0];
  assert.equal(settings('reset', 'research').code, 0);
  assert.equal(stored()[0], before);
  assert.equal(JSON.parse(viaLauncher('policy', '--stage', 'research').stdout).cli, 'codex');
  const reset = settings('reset');
  assert.deepEqual([reset.code, reset.out.after], [0, {}]);
  // 잘못된 공유 설정 중에도 이미 시작한 회차는 수집되고, 다음 위임만 거부된다.
  writeFileSync(file, '{"qa":{"fast":"off"}}');
  writeJson(join(research.dir, 'research.json'), { run: research.token, summary: 'stage settings', planned_files: ['tracked.txt'] });
  writeJson(join(research.dir, 'verification-plan.json'), focusedPlan(research.token));
  assert.equal((await run('collect ' + task.id)).state, 'READY_TO_IMPLEMENT');
  const waiting = launches.length;
  await refused(() => run('dispatch ' + task.id), /로컬 단계 설정이 올바르지 않아 위임하지 않는다/);
  assert.equal(launches.length, waiting);
  assert.equal(settings('show').code, 2);
});
