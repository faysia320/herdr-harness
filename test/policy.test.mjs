import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from '../scripts/build.mjs';
import { run } from '../core/process.js';
const require = createRequire(import.meta.url);
const { configure, resolve } = require('../core/execution-policy.cjs');
const { executionPolicy } = require('../adapters/runtime.cjs');
const root = fileURLToPath(new URL('..', import.meta.url));
const claudeSettings = (role) => JSON.parse(role.argv[role.argv.indexOf('--settings') + 1]);
const local = () => ({ roles: Object.fromEntries(['research', 'architect', 'implement', 'qa'].map((s) => [s, { skill: `skills/${s}`, invoke: s }])), execution_overrides: {} });

test('프로젝트가 달라도 같은 단계·프로필·재작업 회차의 실제 실행 옵션이 같다', () => {
  const a = local(), b = local(); b.roles.qa.skill = 'other-qa'; b.roles.qa.invoke = '/other-qa';
  b.profile_metadata = { normal: { label: '다른 표시명', focus: ['ui'] } };
  for (const profile of Object.keys(configure(a).routing)) for (const stage of Object.keys(a.roles)) for (const rework of [0, 1, 2, 7]) {
    const x = resolve(a, { profile, rework }, stage), y = resolve(b, { profile, rework }, stage);
    assert.deepEqual(x.argv, y.argv); assert.deepEqual(x.policy, y.policy);
    assert.equal(x.fast, stage === 'qa');
    if (x.cli === 'codex') assert.ok(x.argv.includes(`service_tier="${x.fast ? 'fast' : 'default'}"`));
    else assert.equal(claudeSettings(x).fastMode, false);
  }
  assert.deepEqual(configure(a).limits, configure(b).limits);
});

test('실행 Fast·권한은 상속에 맡기지 않고 명시하며 QA도 별도 모델을 사용한다', () => {
  const impl = resolve(local(), {}, 'implement'), qa = resolve(local(), {}, 'qa'), research = resolve(local(), {}, 'research');
  assert.equal(impl.model, 'claude-opus-5-5');
  assert.deepEqual({ ...claudeSettings(impl), env: undefined }, { fastMode: false, statusLine: { type: 'command', command: '' }, env: undefined });
  assert.ok(research.argv.includes('service_tier="default"'));
  assert.equal(qa.model, 'gpt-6.2-sol'); assert.ok(qa.argv.includes('model_reasoning_effort="high"'));
  assert.ok(qa.argv.includes('service_tier="fast"'));
  assert.ok(qa.argv.includes('danger-full-access') && research.argv.includes('danger-full-access')); assert.ok(impl.argv.includes('auto'));
  assert.equal(qa.argv.includes('bypassPermissions'), false);
});

test('기존 프로필 별칭은 모든 프로젝트에서 같은 단계 구성으로 해석한다', () => {
  const c = configure(local());
  for (const name of ['high', 'architecture', 'token', 'high-risk']) assert.deepEqual(c.routing[name].stages, ['research', 'architect', 'implement', 'qa']);
  assert.equal(resolve(local(), { profile: 'ui-simple' }, 'research').effort, 'high');
  assert.equal(resolve(local(), { profile: 'shared-component' }, 'implement').effort, 'high');
  assert.throws(() => resolve(local(), { profile: 'typo' }, 'implement'), /프로필/);
  const metadata = { 'high-risk': { focus: ['tokens', 'consumers'] } };
  assert.deepEqual(configure({ ...local(), profile_metadata: metadata }).routing.high.focus, metadata['high-risk'].focus);
});

test('x_flow 없는 조회 입력도 v2 정책으로 해석하고 업무 예외는 사유를 요구한다', () => {
  for (const profile of Object.keys(configure(local()).routing)) for (const stage of ['research', 'architect', 'implement', 'qa']) for (const rework of [0, 3])
    assert.deepEqual(resolve(local(), { profile, rework }, stage), resolve(local(), { profile, rework, x_flow: { version: 2 } }, stage));
  const config = configure(local());
  for (const stage of ['research', 'architect', 'implement', 'qa']) {
    const role = resolve(local(), {}, stage);
    assert.deepEqual([role.model, role.effort], [config.roles[stage].model, config.roles[stage].effort]);
  }
  // SW swh·VDP vdh의 set --effort가 읽는 허용 목록만 남는다.
  assert.deepEqual(config.escalation, { effort_ladder: ['low', 'medium', 'high', 'xhigh', 'max'] });
  assert.equal(resolve(local(), { rework: 3, overrides: { implement: { effort: 'max', reason: '이번 업무 예외' } } }, 'implement').effort, 'max');
  assert.throws(() => resolve(local(), { overrides: { qa: { model: 'opus' } } }, 'qa'), /사유/);
});

test('v2는 재작업으로 모델 노력을 올리지 않고 고위험 별칭을 같은 정책으로 해석한다', () => {
  for (const stage of ['research', 'qa']) {
    const expected = stage === 'research' ? 'gpt-6.2-astra' : 'gpt-6.2-sol';
    const role = resolve(local(), { x_flow: { version: 2 } }, stage);
    assert.equal(role.model, expected);
    assert.deepEqual(role.argv.slice(0, 4), ['codex', '--no-daemon', '-m', expected]);
    assert.equal(role.effort, 'high');
  }
  for (const profile of ['high', 'architecture', 'token', 'high-risk']) {
    assert.equal(resolve(local(), { profile, rework: 3, x_flow: { version: 2 } }, 'implement').effort, 'xhigh');
  }
  for (const rework of [0, 1, 2, 3]) {
    assert.equal(resolve(local(), { rework, x_flow: { version: 2 } }, 'implement').effort, 'high');
    assert.equal(resolve(local(), { rework, x_flow: { version: 2 } }, 'qa').effort, 'high');
  }
});

test('v2는 workflow 기본 → 저장소 예외 → 업무 예외 순서로 model·effort를 정한다', () => {
  const c = local(), task = { x_flow: { version: 2 } };
  c.execution_overrides = { reason: 'CLI 교체', roles: { implement: { cli: 'codex', model: 'gpt-6.2-sol', effort: 'medium', sandbox: 'workspace-write' }, qa: { effort: 'low' } } };
  const pick = (stage, extra) => { const r = resolve(c, { ...task, ...extra }, stage); return [r.cli, r.model, r.effort]; };
  assert.deepEqual(pick('implement'), ['codex', 'gpt-6.2-sol', 'medium']);
  assert.deepEqual(pick('implement', { profile: 'high-risk' }), ['codex', 'gpt-6.2-sol', 'medium']);
  assert.deepEqual(resolve(c, task, 'implement').argv.slice(0, 6), ['codex', '--no-daemon', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="medium"']);
  assert.deepEqual(pick('qa'), ['codex', 'gpt-6.2-sol', 'low']);
  assert.deepEqual(pick('research'), ['codex', 'gpt-6.2-astra', 'high']);
  assert.deepEqual(pick('implement', { overrides: { implement: { effort: 'high', reason: '업무 예외' } } }), ['codex', 'gpt-6.2-sol', 'high']);
  assert.throws(() => pick('implement', { overrides: { implement: { model: 'claude-opus-5-5', reason: '업무 예외' } } }), /제공자/);
});

test('업무별 예외로 단계 CLI를 claude↔codex 전환하면 새 CLI의 실행 옵션·스킬 경로를 쓰고 Fast는 끈다', () => {
  const qa = resolve(local(), { overrides: { qa: { cli: 'claude', model: 'claude-opus-5-5', effort: 'high', reason: 'Codex 필터 차단으로 이 업무 QA만 Opus' } } }, 'qa');
  assert.deepEqual([qa.cli, qa.model, qa.effort, qa.fast, qa.permission_mode, qa.sandbox], ['claude', 'claude-opus-5-5', 'high', false, 'auto', undefined]);
  assert.deepEqual(qa.argv.slice(0, 7), ['claude', '--model', 'claude-opus-5-5', '--effort', 'high', '--permission-mode', 'auto']);
  assert.equal(JSON.parse(qa.argv[qa.argv.indexOf('--settings') + 1]).fastMode, false);
  const c = { ...local(), roles: { ...local().roles, qa: { skill: '.agents/skills/qa/SKILL.md', invoke: '$qa' } } };
  const moved = resolve(c, { overrides: { qa: { cli: 'claude', model: 'claude-opus-5-5', reason: '전환' } } }, 'qa');
  assert.deepEqual([moved.skill, moved.invoke], ['.claude/skills/qa/SKILL.md', '/qa']);
  const impl = resolve(local(), { overrides: { implement: { cli: 'codex', model: 'gpt-6.2-sol', reason: '전환' } } }, 'implement');
  assert.deepEqual([impl.cli, impl.sandbox, impl.permission_mode, impl.argv[0]], ['codex', 'danger-full-access', undefined, 'codex']);
  assert.throws(() => resolve(local(), { overrides: { qa: { cli: 'claude', reason: '모델 없음' } } }, 'qa'), /모델도 함께/);
  assert.throws(() => resolve(local(), { overrides: { qa: { cli: 'claude', model: 'gpt-6.2-sol', reason: '제공자 불일치' } } }, 'qa'), /제공자/);
  assert.throws(() => resolve(local(), { overrides: { qa: { cli: 'claude', model: 'claude-opus-5-5' } } }, 'qa'), /사유/);
  assert.throws(() => resolve(local(), { overrides: { qa: { cli: 'gemini', model: 'x', reason: 'r' } } }, 'qa'), /codex 또는 claude/);
});

test('프로젝트별 변경은 사유를 가진 실행 예외만 허용하고 기존 중복 설정은 거부한다', () => {
  const c = local(); c.execution_overrides = { reason: '명시적 비용 예외', roles: { implement: { fast: false, effort: 'medium' } } };
  assert.equal(resolve(c, {}, 'implement').fast, false);
  assert.equal(resolve(c, {}, 'implement').policy.override_reason, '명시적 비용 예외');
  assert.equal(resolve(c, { profile: 'high-risk', x_flow: { version: 2 } }, 'implement').effort, 'medium');
  assert.notEqual(configure(c).execution_policy.overrides_sha256, configure(local()).execution_policy.overrides_sha256);
  for (const patch of [{ roles: { implement: { fast: false } } }, { reason: 'x', roles: { typo: {} } }, { reason: 'x', roles: { implement: { args: ['-m', 'other'] } } }]) {
    assert.throws(() => configure({ ...local(), execution_overrides: patch }));
  }
  const legacy = local(); legacy.roles.implement.model = 'old'; assert.throws(() => configure(legacy), /공통 정책/);
  for (const [stage, model] of [['implement', 'gpt-6.1-sol'], ['qa', 'claude-opus-5-5'], ['qa', 'opus']]) {
    assert.throws(() => resolve(local(), { overrides: { [stage]: { model, reason: '과거 정책의 모델 예외' } } }, stage), /제공자/);
  }
  assert.throws(() => resolve(local(), { rework: -1 }, 'implement'), /재작업/);
});

test('binding으로 고정한 정책은 Node·Python용 JSON 진입점에서 동일하고 경계 변조를 거부한다', (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'herdr-policy-')); t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const built = build(), file = join(stateDir, 'harness-binding.json');
  writeFileSync(file, JSON.stringify({ version: 1, project: 'fixture', release: built.release, manifestHash: built.manifestHash }));
  const input = { action: 'resolve', project: 'fixture', stateDir, config: local(), task: { profile: 'complex', rework: 1 }, stage: 'implement' };
  const direct = executionPolicy(file, input);
  const r = run(process.execPath, ['adapters/runtime.cjs', file, 'policy'], { input: JSON.stringify(input) });
  assert.equal(r.code, 0, r.stderr); assert.deepEqual(JSON.parse(r.stdout), direct);
  assert.equal(direct.releaseHash, built.manifestHash);
  assert.throws(() => executionPolicy(file, { ...input, project: 'other' }), /경계/);
  assert.throws(() => executionPolicy(file, { ...input, stateDir: join(stateDir, 'other') }), /경계/);
  const b = JSON.parse(readFileSync(file, 'utf8')); b.manifestHash = 'invalid'; writeFileSync(file, JSON.stringify(b));
  assert.throws(() => executionPolicy(file, input), /지문/);
});


test('사용자 지정 모델 배치와 조사·QA high는 모든 프로필에서 유지된다', () => {
  for (const profile of Object.keys(configure(local()).routing)) {
    for (const [stage, cli, model, effort] of [
      ['research', 'codex', 'gpt-6.2-astra', 'high'],
      ['architect', 'claude', 'claude-fable-5-2', 'high'],
      ['qa', 'codex', 'gpt-6.2-sol', 'high'],
    ]) {
      const role = resolve(local(), { profile }, stage);
      assert.deepEqual([role.cli, role.model, role.effort], [cli, model, effort]);
    }
    assert.equal(resolve(local(), { profile }, 'implement').model, 'claude-opus-5-5');
  }
});

test('CLI 교체 시 스킬의 이름·인자를 보존하고 해당 제공자의 경로·호출법을 사용한다', () => {
  const config = local();
  config.roles.implement = { skill: '.agents/skills/implement/SKILL.md', invoke: '$implement --worker' };
  config.roles.qa = { skill: '.claude/skills/qa/SKILL.md', invoke: '/qa' };
  const impl = resolve(config, {}, 'implement'), qa = resolve(config, {}, 'qa');
  assert.equal(impl.skill, '.claude/skills/implement/SKILL.md'); assert.equal(impl.invoke, '/implement --worker');
  assert.equal(qa.skill, '.agents/skills/qa/SKILL.md'); assert.equal(qa.invoke, '$qa');
  config.execution_overrides = { reason: 'CLI 복귀 호환 시험', roles: { implement: { cli: 'codex', model: 'gpt-6.1-sol', sandbox: 'workspace-write' } } };
  assert.equal(resolve(config, {}, 'implement').invoke, '$implement --worker');
  config.roles.implement.skill = 'custom/skill.md';
  assert.equal(resolve(config, {}, 'implement').skill, 'custom/skill.md');
});

test('모든 단계에 병렬도 상한과 무거운 작업 슬롯 규칙을, QA에는 무관 실패·반복 금지·완료 보고 규칙을 CLI 자체 옵션으로 전달한다', () => {
  const { resources } = JSON.parse(readFileSync(new URL('../policy/execution.json', import.meta.url)));
  const heavy = join(root, 'bin/heavy.mjs').replaceAll('\\', '/');
  for (const stage of ['research', 'architect', 'implement', 'qa']) {
    const role = resolve(local(), {}, stage);
    const rules = role.cli === 'codex'
      ? JSON.parse(role.argv.find((a) => a.startsWith('developer_instructions=')).slice('developer_instructions='.length))
      : role.argv[role.argv.indexOf('--append-system-prompt') + 1];
    if (role.cli === 'codex') for (const [key, value] of Object.entries(resources.env)) assert.ok(role.argv.includes(`shell_environment_policy.set.${key}="${value}"`));
    else assert.deepEqual(claudeSettings(role).env, resources.env);
    assert.ok(rules.includes(`node ${heavy} -- <명령>`) && rules.includes(`동시 ${resources.heavy_slots}개`));
    assert.doesNotMatch(rules, /\{(?:heavy|slots|env)\}|"/);
    assert.equal(/후보와 무관한 실패/.test(rules) && /같은 조건 반복 금지/.test(rules) && /완료 보고 명령을 반드시 실행한다/.test(rules) && /herdr-proof-\* 폴더/.test(rules) && /발급기 소유 동작/.test(rules) && /HERDR_RECEIPT_PRIVATE_OBJECTS=0이면 공유/.test(rules), stage === 'qa');
  }
});

// 로컬 단계 설정(stage-settings.json). 시험마다 임시 파일을 HERDR_STAGE_SETTINGS로 지정한다.
const { stageSettings } = require('../core/execution-policy.cjs');
const { createHash } = require('node:crypto');
function settingsFile(t, content) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-stage-settings-')), file = join(dir, 'stage-settings.json'), saved = process.env.HERDR_STAGE_SETTINGS;
  process.env.HERDR_STAGE_SETTINGS = file;
  t.after(() => { if (saved === undefined) delete process.env.HERDR_STAGE_SETTINGS; else process.env.HERDR_STAGE_SETTINGS = saved; rmSync(dir, { recursive: true, force: true }); });
  if (content !== undefined) writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}
const stagesAll = ['research', 'architect', 'implement', 'qa'];
const pickRole = (r) => [r.cli, r.model, r.effort, r.fast, r.sandbox, r.permission_mode];

test('로컬 단계 설정이 없거나 비어 있으면 release 정책과 같고 읽기만으로 파일을 만들지 않는다', (t) => {
  const file = settingsFile(t), baseline = Object.fromEntries(stagesAll.map((s) => [s, resolve(local(), {}, s)]));
  assert.equal(existsSync(file), false);
  for (const s of stagesAll) assert.deepEqual(baseline[s].policy.stage_settings, { path: file, sha256: null, input: null });
  assert.deepEqual(baseline.qa.policy.applied, { cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: true });
  for (const content of ['', '  \n', '{}', '﻿{}']) {
    writeFileSync(file, content);
    for (const s of stagesAll) {
      const r = resolve(local(), {}, s);
      assert.deepEqual(r.argv, baseline[s].argv); assert.deepEqual(pickRole(r), pickRole(baseline[s]));
      assert.equal(r.policy.stage_settings.sha256, createHash('sha256').update(readFileSync(file)).digest('hex'));
    }
  }
  const shown = stageSettings('show');
  assert.deepEqual([shown.valid, shown.path, shown.stages.qa.fast, shown.stages.implement.model], [true, file, true, 'claude-opus-5-5']);
});

test('로컬 단계 설정으로 CLI를 두 방향 전환하면 실행 옵션·스킬 경로·호출 접두사·Fast를 새 CLI에 맞춘다', (t) => {
  const file = settingsFile(t, { implement: { cli: 'codex', model: 'gpt-6.2-sol' }, qa: { cli: 'claude', model: 'claude-opus-5-5', fast: true } });
  const c = local();
  c.roles.implement = { skill: '.claude/skills/implement/SKILL.md', invoke: '/implement --worker' };
  c.roles.qa = { skill: '.agents/skills/qa/SKILL.md', invoke: '$qa' };
  const impl = resolve(c, {}, 'implement'), qa = resolve(c, {}, 'qa');
  assert.deepEqual(pickRole(impl), ['codex', 'gpt-6.2-sol', 'high', false, 'danger-full-access', undefined]);
  assert.deepEqual([impl.skill, impl.invoke], ['.agents/skills/implement/SKILL.md', '$implement --worker']);
  assert.deepEqual(impl.argv.slice(0, 10), ['codex', '--no-daemon', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="high"', '-c', 'service_tier="default"', '-s', 'danger-full-access']);
  assert.deepEqual(pickRole(qa), ['claude', 'claude-opus-5-5', 'high', true, undefined, 'auto']);
  assert.deepEqual([qa.skill, qa.invoke], ['.claude/skills/qa/SKILL.md', '/qa']);
  assert.deepEqual(qa.argv.slice(0, 7), ['claude', '--model', 'claude-opus-5-5', '--effort', 'high', '--permission-mode', 'auto']);
  assert.equal(claudeSettings(qa).fastMode, true);
  assert.deepEqual(impl.policy.stage_settings, { path: file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex'), input: { cli: 'codex', model: 'gpt-6.2-sol' } });
  assert.deepEqual(impl.policy.applied, { cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false });
  // 전환 기본 Fast는 끔이다. 같은 CLI의 모델·effort만 바꾸면 나머지는 release 값을 유지한다.
  writeFileSync(file, JSON.stringify({ qa: { cli: 'claude', model: 'claude-opus-5-5' }, architect: { model: 'claude-opus-5-5', effort: 'max' } }));
  assert.equal(claudeSettings(resolve(local(), {}, 'qa')).fastMode, false);
  assert.deepEqual(pickRole(resolve(local(), {}, 'architect')), ['claude', 'claude-opus-5-5', 'max', false, undefined, 'auto']);
  assert.deepEqual(pickRole(resolve(local(), {}, 'research')), ['codex', 'gpt-6.2-astra', 'high', false, 'danger-full-access', undefined]);
});

test('로컬 Fast on/off는 codex service_tier와 claude fastMode로 명시한다', (t) => {
  const file = settingsFile(t, { qa: { fast: false }, implement: { fast: true } });
  assert.ok(resolve(local(), {}, 'qa').argv.includes('service_tier="default"'));
  assert.equal(claudeSettings(resolve(local(), {}, 'implement')).fastMode, true);
  writeFileSync(file, JSON.stringify({ qa: { fast: true }, research: { fast: true } }));
  assert.ok(resolve(local(), {}, 'qa').argv.includes('service_tier="fast"'));
  assert.ok(resolve(local(), {}, 'research').argv.includes('service_tier="fast"'));
});

test('적용 순서: release → 로컬 → 프로필 effort → 저장소 예외 → 업무 예외', (t) => {
  settingsFile(t, { implement: { cli: 'codex', model: 'gpt-6.2-sol', effort: 'low', fast: true }, qa: { effort: 'medium' } });
  const pick = (c, task, stage) => { const r = resolve(c, task, stage); return [r.cli, r.model, r.effort, r.fast]; };
  assert.deepEqual(pick(local(), {}, 'implement'), ['codex', 'gpt-6.2-sol', 'low', true]);
  // 프로필 effort는 로컬 effort를 덮는다.
  assert.deepEqual(pick(local(), { profile: 'high-risk' }, 'implement'), ['codex', 'gpt-6.2-sol', 'xhigh', true]);
  const repo = { ...local(), execution_overrides: { reason: '저장소 예외', roles: { implement: { effort: 'medium' }, qa: { fast: false } } } };
  assert.deepEqual(pick(repo, { profile: 'high-risk' }, 'implement'), ['codex', 'gpt-6.2-sol', 'medium', true]);
  assert.deepEqual(pick(repo, {}, 'qa'), ['codex', 'gpt-6.2-sol', 'medium', false]);
  assert.deepEqual(pick(repo, { overrides: { implement: { effort: 'max', reason: '업무 예외' } } }, 'implement'), ['codex', 'gpt-6.2-sol', 'max', true]);
  // 저장소가 CLI를 되돌리면 그 CLI 기본 옵션으로 다시 맞추고 Fast는 끈다.
  const back = { ...local(), execution_overrides: { reason: '되돌림', roles: { implement: { cli: 'claude', model: 'claude-opus-5-5' } } } };
  const reverted = resolve(back, {}, 'implement');
  assert.deepEqual(pickRole(reverted), ['claude', 'claude-opus-5-5', 'low', false, undefined, 'auto']);
  // 업무 예외도 로컬 전환 뒤 CLI를 되돌릴 수 있고, 모델 없이 전환하거나 제공자가 다르면 거부한다.
  const task = resolve(local(), { overrides: { implement: { cli: 'claude', model: 'claude-fable-5-2', reason: '업무 예외' } } }, 'implement');
  assert.deepEqual(pickRole(task), ['claude', 'claude-fable-5-2', 'low', false, undefined, 'auto']);
  assert.throws(() => resolve(local(), { overrides: { implement: { cli: 'claude', reason: 'r' } } }, 'implement'), /모델도 함께/);
  assert.throws(() => resolve(local(), { overrides: { implement: { model: 'claude-opus-5-5', reason: 'r' } } }, 'implement'), /제공자/);
  // 업무 예외는 여전히 Fast를 받지 않는다.
  assert.throws(() => resolve(local(), { overrides: { qa: { fast: false, reason: 'r' } } }, 'qa'), /업무별 예외 형식/);
});

test('잘못된 로컬 단계 설정은 조용히 무시하지 않고 위치와 원인을 알리며 위임을 거부한다', (t) => {
  const file = settingsFile(t);
  for (const [content, pattern] of [
    ['{', /JSON|Unexpected|Expected/], ['[]', /객체/], ['null', /객체/], [{ typo: {} }, /알 수 없는 단계: typo/], [{ qa: null }, /객체/], [{ qa: [] }, /객체/],
    [{ qa: { speed: 1 } }, /알 수 없는 키 speed/], [{ qa: { cli: 'gemini' } }, /codex 또는 claude/], [{ qa: { effort: 'huge' } }, /effort/],
    [{ qa: { fast: 'off' } }, /fast는 true 또는 false/], [{ qa: { model: '' } }, /model/], [{ qa: { model: 'claude-opus-5-5' } }, /제공자/],
    [{ qa: { cli: 'claude' } }, /모델도 함께/], [{ implement: { cli: 'codex', model: 'claude-opus-5-5' } }, /제공자/],
  ]) {
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    // 다른 단계의 잘못된 설정도 모든 단계 위임을 막는다.
    for (const stage of ['research', 'qa']) {
      assert.throws(() => resolve(local(), {}, stage), (e) => e.message.includes(file) && pattern.test(e.message) && /위임하지 않는다/.test(e.message), JSON.stringify(content));
    }
    // 기존 회차 수집·중지가 읽는 공통 설정은 실패하지 않고 release 역할·한도로 답하며 오류를 남긴다.
    const config = configure(local());
    assert.match(config.stage_settings.error, /위임하지 않는다/);
    assert.deepEqual([config.roles.qa.fast, config.roles.implement.cli, config.limits.max_parallel > 0, typeof config.routing.normal], [true, 'claude', true, 'object']);
    const shown = stageSettings('show');
    assert.equal(shown.valid, false); assert.match(shown.error, pattern);
    const before = readFileSync(file);
    assert.throws(() => stageSettings('set', 'implement', { effort: 'low' }), /위임하지 않는다/);
    assert.deepEqual(readFileSync(file), before);
  }
  // 전체 reset은 깨진 파일을 비워 복구한다.
  const reset = stageSettings('reset');
  assert.equal(typeof reset.before.invalid, 'string'); assert.deepEqual(reset.after, {});
  assert.equal(resolve(local(), {}, 'qa').fast, true);
});

test('오래된 잠금을 두 작성자가 함께 회수해도 한 작성자만 보호 구간에 들어가고 자신이 쓴 잠금만 해제한다', (t) => {
  const file = settingsFile(t), lock = `${file}.lock`;
  const { update, lock: locks } = require('../core/stage-settings.cjs');
  const { utimesSync } = require('node:fs');
  // 소유 프로세스가 없고 오래된 잠금을 A·B가 같은 내용으로 확인했다.
  const old = '999999999:dead';
  writeFileSync(lock, old); utimesSync(lock, new Date(Date.now() - 120000), new Date(Date.now() - 120000));
  // A가 먼저 회수하고 새 잠금을 얻는다.
  assert.equal(locks.reclaim(lock, old), true);
  const a = locks.acquire(lock, 0);
  // B는 이전 판정대로 회수를 시도하지만 잠금이 A의 것으로 바뀌어 지우지 않고, A가 쥔 동안 잠금을 얻지 못한다.
  assert.equal(locks.reclaim(lock, old), false);
  assert.equal(readFileSync(lock, 'utf8'), a);
  assert.throws(() => update(file, () => ({ qa: { fast: true } }), { wait: 0 }), /진행 중/);
  // 다른 작성자의 잠금은 해제하지 않는다.
  locks.release(lock, '1:other');
  assert.equal(readFileSync(lock, 'utf8'), a);
  locks.release(lock, a);
  assert.equal(existsSync(lock), false);
  // 오래된 잠금 뒤 서로 다른 단계의 변경은 모두 보존된다.
  writeFileSync(lock, old); utimesSync(lock, new Date(Date.now() - 120000), new Date(Date.now() - 120000));
  stageSettings('set', 'research', { fast: true });
  stageSettings('set', 'qa', { fast: false });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { research: { fast: true }, qa: { fast: false } });
  assert.deepEqual(readdirSync(join(file, '..')), ['stage-settings.json']);
  // 회수 보호 파일이 오래 남으면 자동으로 지우지 않고 명시적으로 실패한다.
  writeFileSync(lock, old); writeFileSync(`${lock}.reclaim`, '1');
  utimesSync(lock, new Date(Date.now() - 120000), new Date(Date.now() - 120000));
  utimesSync(`${lock}.reclaim`, new Date(Date.now() - 120000), new Date(Date.now() - 120000));
  assert.throws(() => stageSettings('set', 'qa', { fast: true }), /회수가 중단/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { research: { fast: true }, qa: { fast: false } });
});

test('stage-settings set/reset은 검증 뒤 원자 저장하고 변경 전후를 돌려주며 실패한 변경은 저장하지 않는다', (t) => {
  const file = settingsFile(t);
  assert.throws(() => stageSettings('set', 'implement', { cli: 'codex' }), /--model/);
  assert.throws(() => stageSettings('set', 'implement', { cli: 'codex', model: 'claude-opus-5-5' }), /제공자/);
  assert.throws(() => stageSettings('set', 'typo', { effort: 'low' }), /알 수 없는 단계/);
  assert.throws(() => stageSettings('set', 'qa', { speed: 'x' }), /알 수 없는 키/);
  assert.throws(() => stageSettings('set', 'qa', { effort: 'huge' }), /effort/);
  assert.throws(() => stageSettings('set', 'qa', {}), /사용법/);
  assert.equal(existsSync(file), false);
  const set = stageSettings('set', 'implement', { cli: 'codex', model: 'gpt-6.2-sol' });
  assert.deepEqual([set.path, set.before, set.after], [file, {}, { cli: 'codex', model: 'gpt-6.2-sol' }]);
  assert.deepEqual([set.applied.before.cli, set.applied.after.cli], ['claude', 'codex']);
  // 같은 CLI 안에서는 모델 없이 effort만 바꿀 수 있고, 명시한 필드만 병합한다.
  assert.deepEqual(stageSettings('set', 'implement', { effort: 'medium' }).after, { cli: 'codex', model: 'gpt-6.2-sol', effort: 'medium' });
  assert.deepEqual(stageSettings('set', 'qa', { fast: false }).applied, { before: { cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: true }, after: { cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false } });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { implement: { cli: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }, qa: { fast: false } });
  assert.equal(resolve(local(), {}, 'implement').cli, 'codex');
  const one = stageSettings('reset', 'implement');
  assert.deepEqual([one.before.cli, one.after, one.applied.after.cli], ['codex', {}, 'claude']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { qa: { fast: false } });
  assert.deepEqual(stageSettings('reset'), { action: 'reset', path: file, before: { qa: { fast: false } }, after: {} });
  assert.deepEqual(readdirSync(join(file, '..')), ['stage-settings.json']);
});

test('로컬 단계 설정은 Node·Python용 JSON 진입점과 4개 저장소 정책 조회에서 같은 결과를 준다', (t) => {
  const file = settingsFile(t, { implement: { cli: 'codex', model: 'gpt-6.2-sol' }, qa: { fast: false } });
  const stateDir = mkdtempSync(join(tmpdir(), 'herdr-policy-')); t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const built = build(), binding = join(stateDir, 'harness-binding.json');
  for (const project of ['smart-workspace', 'vms-design-platform', 'vp', 'herdr-harness']) {
    writeFileSync(binding, JSON.stringify({ version: 1, project, release: built.release, manifestHash: built.manifestHash }));
    for (const stage of ['implement', 'qa']) {
      const input = { action: 'resolve', project, stateDir, config: local(), task: {}, stage };
      const direct = executionPolicy(binding, input);
      const r = run(process.execPath, ['adapters/runtime.cjs', binding, 'policy'], { input: JSON.stringify(input) });
      assert.equal(r.code, 0, r.stderr); assert.deepEqual(JSON.parse(r.stdout), direct);
      assert.equal(direct.policy.stage_settings.path, file);
      // implement는 claude→codex 전환(Fast 끔), qa는 같은 CLI에서 Fast만 끈다.
      assert.deepEqual(direct.policy.applied, { cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false });
      assert.deepEqual(direct.policy.stage_settings.input, stage === 'implement' ? { cli: 'codex', model: 'gpt-6.2-sol' } : { fast: false });
    }
  }
  // 잘못된 공유 설정 중에도 각 저장소가 명령 전에 부르는 config(기존 회차 수집·중지)는 성공하고 resolve(새 위임)만 거부한다.
  writeFileSync(file, '{"qa":{"fast":"off"}}');
  const ask = (action) => run(process.execPath, ['adapters/runtime.cjs', binding, 'policy'],
    { input: JSON.stringify({ action, project: 'herdr-harness', stateDir, config: local(), task: {}, stage: 'qa' }) });
  const config = ask('config');
  assert.equal(config.code, 0, config.stderr);
  assert.match(JSON.parse(config.stdout).stage_settings.error, /fast는 true 또는 false/);
  const refusedResolve = ask('resolve');
  assert.notEqual(refusedResolve.code, 0); assert.match(refusedResolve.stderr, /위임하지 않는다/);
});
