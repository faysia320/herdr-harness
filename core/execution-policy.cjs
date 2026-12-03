// 세 CLI가 공유하는 위임 정책. 업무 대장·스킬·승인 판정은 변경하지 않는다.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const raw = fs.readFileSync(path.join(__dirname, '../policy/execution.json'));
const defaults = JSON.parse(raw);
const workflow = require('../policy/workflow.json');
const localStages = require('./stage-settings.cjs');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const stages = ['research', 'architect', 'implement', 'qa'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const roleKeys = ['cli', 'model', 'effort', 'fast', 'sandbox', 'permission_mode'];
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
const fail = (message) => { throw new Error(message); };

function roleCheck(role) {
  if (!['codex', 'claude'].includes(role.cli) || typeof role.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(role.model)
    || !efforts.includes(role.effort) || typeof role.fast !== 'boolean') fail('지원하지 않는 모델·effort·Fast 설정이다.');
  if (role.cli === 'codex' && !['read-only', 'workspace-write', 'danger-full-access'].includes(role.sandbox)) fail('지원하지 않는 Codex sandbox다.');
  if (role.cli === 'claude' && role.permission_mode !== 'auto') fail('Claude 권한 모드는 auto여야 한다.');
  if ((role.cli === 'claude' && /^(?:gpt-|o\d)/i.test(role.model))
    || (role.cli === 'codex' && /^(?:claude-|(?:opus|fable|sonnet|haiku)(?:$|[-.]))/i.test(role.model))) fail('모델과 CLI 제공자가 다르다. 기존 모델 예외를 해제하거나 현재 CLI에 맞게 갱신한다.');
}

// 표준 스킬 경로와 명시 호출 접두사는 선택한 CLI에 맞춘다.
// 프로젝트별 스킬 이름·인자와 표준 경로 밖의 사용자 지정 경로는 보존한다.
function adapt(role) {
  const provider = role.cli === 'codex' ? '.agents' : '.claude';
  if (typeof role.skill === 'string') role.skill = role.skill.replace(/^\.(?:agents|claude)\/skills\//, `${provider}/skills/`);
  if (typeof role.invoke === 'string') role.invoke = role.invoke.replace(/^[$/]/, role.cli === 'codex' ? '$' : '/');
  return role;
}

// 한 계층(로컬 단계 설정·저장소 예외·업무 예외)을 역할에 덮는다. CLI가 바뀌면 그 CLI의 모델을 함께 요구하고,
// 반대 제공자 전용 옵션을 지운 뒤 새 CLI 기본(claude auto / codex 공통 sandbox 또는 danger-full-access)과 Fast 끔으로 시작한다.
// 같은 계층에 명시한 fast·sandbox 등은 그 뒤에 적용한다. 같은 CLI에서 생략한 필드는 아래 계층 값을 유지한다.
function layer(role, patch, stage, label) {
  const next = { ...role };
  if (patch.cli != null && patch.cli !== role.cli) {
    if (!['codex', 'claude'].includes(patch.cli)) fail(`${label} CLI는 codex 또는 claude다.`);
    if (patch.model == null) fail(`${label} CLI를 바꾸면 그 CLI의 모델도 함께 지정한다.`);
    next.cli = patch.cli;
    next.fast = false;
    if (next.cli === 'claude') { next.permission_mode = 'auto'; delete next.sandbox; }
    else { next.sandbox = defaults.roles[stage].cli === 'codex' ? defaults.roles[stage].sandbox : 'danger-full-access'; delete next.permission_mode; }
  }
  for (const key of roleKeys) if (key !== 'cli' && patch[key] != null) next[key] = patch[key];
  return next;
}

// release 공통 역할(execution.json의 CLI·Fast·권한 + workflow.json의 model·effort)에 로컬 단계 설정을 덮은 결과.
function releaseRole(stage, settings) {
  const { model, effort } = workflow.roles[stage];
  const role = layer({ ...defaults.roles[stage], model, effort }, settings[stage] ?? {}, stage, `${stage}:`);
  roleCheck(role);
  return role;
}

// 로컬 단계 설정 전체를 형식과 release 조합(모델 제공자·CLI 전환 모델)까지 검사한다. 잘못된 파일은 위임 전에 위치와 원인을 알린다.
function loadStageSettings(file) {
  const loaded = localStages.load(file);
  try { for (const stage of Object.keys(loaded.settings)) releaseRole(stage, loaded.settings); }
  catch (e) { fail(`로컬 단계 설정이 올바르지 않아 위임하지 않는다(${loaded.path}): ${e.message}`); }
  return loaded;
}

const pickApplied = (role) => ({ cli: role.cli, model: role.model, effort: role.effort, fast: role.fast });

// stage-settings show/set/reset. 쓰기는 잠금 안에서 다시 읽고 검사한 뒤 원자 저장한다. 진행 중 실행은 바꾸지 않는다.
function stageSettings(action, stage, patch = {}, file = localStages.settingsPath()) {
  const applied = (settings) => pickApplied(releaseRole(stage, settings));
  if (action === 'show') {
    // 잘못된 파일은 위임을 거부하므로 show는 위치와 원인을 valid:false로 보여 준다.
    let loaded;
    try { loaded = loadStageSettings(file); } catch (e) { return { action, path: file, valid: false, error: e.message }; }
    return { action, path: loaded.path, valid: true, exists: loaded.sha256 !== null, sha256: loaded.sha256, settings: loaded.settings,
      // 프로필·저장소·업무 예외를 적용하기 전의 단계 기본값이다.
      stages: Object.fromEntries(stages.map((s) => [s, pickApplied(releaseRole(s, loaded.settings))])) };
  }
  if (stage != null && !stages.includes(stage)) fail(`알 수 없는 단계: ${stage} (허용: ${stages.join('·')})`);
  let before;
  if (action === 'set') {
    if (stage == null || !object(patch) || !Object.keys(patch).length) fail('사용법: stage-settings set <단계> [--cli codex|claude --model <id>] [--effort <값>] [--fast on|off]');
    localStages.shape({ [stage]: patch });
    const after = localStages.update(file, () => {
      before = loadStageSettings(file).settings;
      const was = releaseRole(stage, before);
      if (patch.cli != null && patch.cli !== was.cli && patch.model == null) fail(`${stage}: CLI를 ${was.cli}에서 ${patch.cli}(으)로 바꾸면 --model로 그 CLI의 모델도 함께 지정한다.`);
      const next = { ...before, [stage]: { ...before[stage], ...patch } };
      try { releaseRole(stage, next); } catch (e) { fail(`로컬 단계 설정 변경을 거부했다. ${e.message}`); }
      return next;
    });
    return { action, stage, path: file, before: before[stage] ?? {}, after: after[stage], applied: { before: applied(before), after: applied(after) } };
  }
  if (action === 'reset') {
    const after = localStages.update(file, () => {
      // 전체 reset은 깨진 파일도 비워 복구한다. 단계 reset은 나머지 단계가 올바를 때만 한다.
      if (stage == null) { try { before = loadStageSettings(file).settings; } catch (e) { before = { invalid: e.message }; } return {}; }
      before = loadStageSettings(file).settings;
      const next = { ...before };
      delete next[stage];
      return next;
    });
    return stage == null ? { action, path: file, before, after }
      : { action, stage, path: file, before: before[stage] ?? {}, after: {}, applied: { before: applied(before), after: applied(after) } };
  }
  fail('사용법: stage-settings show | set <단계> [--cli codex|claude --model <id>] [--effort <값>] [--fast on|off] | reset [<단계>]');
}

function configure(local) {
  if (!object(local) || !object(local.roles) || defaults.version !== 1) fail('공통 실행 정책 설정 형식이 올바르지 않다.');
  const extra = local.execution_overrides ?? {};
  if (!object(extra) || Object.keys(extra).some((k) => !['reason', 'roles', 'limits'].includes(k))) fail('execution_overrides에는 reason·roles·limits만 사용할 수 있다.');
  if (Object.keys(extra).length && (typeof extra.reason !== 'string' || !extra.reason.trim()
    || (extra.roles !== undefined && !object(extra.roles)) || (extra.limits !== undefined && !object(extra.limits)))) fail('프로젝트 실행 예외에는 reason과 올바른 roles·limits가 필요하다.');
  for (const key of ['routing', 'profiles', 'default_profile', 'escalation']) if (local[key] !== undefined) fail(`${key}는 공통 정책에서 관리한다.`);
  for (const key of [...Object.keys(defaults.limits), 'max_parallel_tasks', 'escalate_after_rework']) if (local.limits?.[key] !== undefined) fail(`${key} 변경은 execution_overrides.limits에서 사유와 함께 지정한다.`);
  for (const [key, value] of Object.entries(extra.limits ?? {})) if (!Object.hasOwn(defaults.limits, key) || !Number.isInteger(value) || value < (key === 'max_parallel' ? 1 : 0)) fail(`지원하지 않는 실행 한도 예외: ${key}`);
  for (const stage of Object.keys(extra.roles ?? {})) if (!stages.includes(stage)) fail(`알 수 없는 예외 단계: ${stage}`);
  // 위임·조회마다 한 번 읽은 스냅샷으로 역할·실행 인자·기록을 함께 만든다.
  // 잘못된 로컬 파일은 새 위임·단계 정책 조회(resolve)에서만 거부한다. 기존 회차 수집·중지가 읽는 한도·프로필은
  // 설정 오류 중에도 release 역할로 답하고, 오류는 stage_settings.error에 남긴다.
  let settings;
  try { settings = loadStageSettings(localStages.settingsPath()); }
  catch (e) { settings = { path: localStages.settingsPath(), sha256: null, settings: {}, error: e.message }; }
  const roles = {};
  for (const stage of stages) {
    const adapter = local.roles[stage], patch = extra.roles?.[stage] ?? {};
    if (!object(adapter) || Object.keys(adapter).some((k) => !['skill', 'invoke'].includes(k))) fail(`${stage}: 모델·effort·실행 옵션은 공통 정책 또는 명시적 execution_overrides에서만 설정한다.`);
    if (!object(patch) || Object.keys(patch).some((k) => !roleKeys.includes(k))) fail(`${stage}: 지원하지 않는 실행 예외 필드다.`);
    // 모델·effort 기본은 workflow.json, CLI·Fast·권한 기본은 execution.json이 정본이다. 그 위에 로컬 단계 설정 → 저장소 예외 순서로 덮는다.
    roles[stage] = adapt({ ...layer(releaseRole(stage, settings.settings), patch, stage, `${stage} 저장소 예외:`), ...adapter });
    roleCheck(roles[stage]);
  }
  // 과거 업무의 profile 이름은 모든 프로젝트에서 동일한 별칭으로 해석한다.
  const routing = {};
  for (const name of [...Object.keys(defaults.profiles), ...Object.keys(defaults.aliases)]) {
    const canonical = defaults.aliases[name] ?? name;
    const profile = defaults.profiles[canonical];
    const metadata = local.profile_metadata?.[name] ?? local.profile_metadata?.[canonical] ?? {};
    routing[name] = { ...profile, label: metadata.label ?? canonical, focus: metadata.focus ?? [], architect: profile.stages.includes('architect'), canonical };
  }
  const limits = { ...local.limits, ...defaults.limits, ...extra.limits };
  limits.max_parallel_tasks = limits.max_parallel;
  return { ...local, roles, routing, profiles: routing, default_profile: defaults.default_profile, limits, stage_settings: settings,
    // SW swh·VDP vdh의 set --effort가 허용 목록으로 읽는다. 재작업 자동 상향은 없다.
    escalation: { effort_ladder: efforts },
    execution_policy: { version: defaults.version, sha256: digest(raw), overrides_sha256: digest(JSON.stringify(extra)), override_reason: extra.reason ?? null } };
}

function resolve(local, task, stage) {
  const config = configure(local);
  if (config.stage_settings.error) fail(config.stage_settings.error);
  if (!stages.includes(stage)) fail(`알 수 없는 단계: ${stage}`);
  const profile = task.profile ?? config.default_profile, route = config.routing[profile];
  if (!route) fail(`알 수 없는 실행 프로필: ${profile}`);
  if (!Number.isInteger(task.rework ?? 0) || (task.rework ?? 0) < 0) fail('재작업 횟수가 올바르지 않다.');
  const override = task.overrides?.[stage] ?? {};
  if (!object(override) || Object.keys(override).some((k) => !['cli', 'model', 'effort', 'reason'].includes(k))) fail('업무별 예외 형식이 올바르지 않다.');
  if ((override.cli != null || override.model != null || override.effort != null) && (typeof override.reason !== 'string' || !override.reason.trim())) fail('업무별 CLI·모델·effort 변경에는 사유가 필요하다.');
  // release 공통 역할 → 로컬 단계 설정 → 프로필 effort → 저장소 예외 → 업무 예외 순서다. x_flow 없는 조회 입력도 v2 정책으로 해석한다.
  // 프로필 effort는 로컬 effort까지만 덮고 저장소 예외 effort가 다시 우선한다.
  const base = { ...config.roles[stage] };
  base.effort = local.execution_overrides?.roles?.[stage]?.effort ?? route.effort[stage] ?? base.effort;
  // 업무별 CLI 전환(예: 공급자 필터로 막힌 QA만 다른 CLI로). 모델은 새 CLI의 것을 함께 지정해야 하고 Fast는 끈다. 업무 예외는 Fast를 바꾸지 않는다.
  const role = adapt(layer(base, { cli: override.cli, model: override.model, effort: override.effort }, stage, '업무별'));
  roleCheck(role);
  const settings = config.stage_settings;
  return { ...role, argv: launchArgs(role, stage), policy: { ...config.execution_policy, profile: route.canonical, rework: task.rework ?? 0, task_override: override,
    // 로컬 단계 설정 지문(파일 없음은 null)과 이 단계의 입력, 모든 계층을 적용한 실제 요청값이다.
    stage_settings: { path: settings.path, sha256: settings.sha256, input: settings.settings[stage] ?? null }, applied: pickApplied(role) } };
}

// 게시는 독립 QA가 끝난 뒤 Lead가 위임한다. 일반 작업 단계와 별개이므로 프로필에 추가하지 않는다.
function publisherCommand(task, project, id) {
  if (task?.project !== project || task?.id !== id) fail('조회된 게시 업무의 프로젝트 또는 ID가 다르다.');
  const flow = task.x_flow;
  if (task.archived || task.state !== 'QA' || flow?.version !== 2 || flow.phase !== 'publish'
    || flow.verification?.verdict !== 'PASS' || typeof flow.authorization !== 'string' || !flow.authorization.trim())
    fail('독립 QA를 통과한 v2 게시 대기 업무가 필요하다.');
  if (typeof task.worktree !== 'string' || !path.isAbsolute(task.worktree)) fail('게시 worktree의 절대 경로가 필요하다.');
  const role = workflow.delivery.publisher;
  roleCheck(role);
  return { id, worktree: task.worktree, ...role, argv: launchArgs(role, 'publish') };
}

function launchArgs(role, stage) {
  // 여러 저장소의 에이전트가 한 PC를 나눠 쓴다. 병렬도 상한은 에이전트가 실행하는 명령의 환경으로, 무거운 작업 슬롯과 단계 규칙은 각 CLI의 지시로 전달한다.
  // 프로젝트 CLI는 argv를 그대로 실행하므로 회사 저장소를 고치지 않아도 같은 규칙이 적용된다.
  const { env, heavy_slots: slots } = defaults.resources;
  const rules = [...defaults.instructions.all, ...(defaults.instructions[stage] ?? [])].join('\n')
    .replaceAll('{heavy}', path.join(__dirname, '../bin/heavy.mjs').replaceAll('\\', '/'))
    .replaceAll('{slots}', String(slots)).replaceAll('{env}', Object.keys(env).join('·'));
  // 하위 에이전트 화면은 사람이 보지 않는다. 사용자 statusline(Git Bash)이 짧은 실행이 끝날 때 고아로 남아 쌓이므로 빈 명령으로 끈다.
  return role.cli === 'codex'
    ? ['codex', '--no-daemon', '-m', role.model, '-c', `model_reasoning_effort="${role.effort}"`, '-c', `service_tier="${role.fast ? 'fast' : 'default'}"`, '-s', role.sandbox,
      ...Object.entries(env).flatMap(([key, value]) => ['-c', `shell_environment_policy.set.${key}="${value}"`]), '-c', `developer_instructions=${JSON.stringify(rules)}`]
    : ['claude', '--model', role.model, '--effort', role.effort, '--permission-mode', role.permission_mode,
      '--settings', JSON.stringify({ fastMode: role.fast, statusLine: { type: 'command', command: '' }, env }), '--append-system-prompt', rules];
}

module.exports = { configure, resolve, publisherCommand, stageSettings };
