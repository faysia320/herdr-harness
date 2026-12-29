import { mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { removeScratch } = createRequire(import.meta.url)('./atomic-rename.cjs');

// heavy 통과 캐시. 같은 작업 폴더·같은 내용·같은 명령이 이미 통과(exit 0)했으면 슬롯을 잡지 않고 재실행을 생략한다.
// 2026-11-18~12-14 실측에서 heavy 슬롯 시간의 37%가 같은 worktree에서 같은 명령을 통과 뒤 다시 돌린 실행이었다.
// 내용 지문은 실제 index를 임시 index로 복사해 stat 캐시를 살린 채 add -A 한 tree다. 바뀐 파일만 다시 읽는다.
// 새 객체는 임시 객체 저장소에만 쓰고 공유 objects·실제 index는 바꾸지 않는다. 무시된 파일(.env, node_modules 등)은 지문에 들지 않는다.
// 모드(HERDR_HEAVY_CACHE): 기본 on(조회·저장), refresh(항상 실행하고 통과를 저장), 0/off(조회·저장 안 함).
export const cacheRoot = (env = process.env) => env.HERDR_HEAVY_CACHE_DIR ?? join(env.LOCALAPPDATA ?? tmpdir(), 'HerdrHarness', 'heavy-cache');
export const TTL_MS = 24 * 60 * 60 * 1000;
export const PROCESS_DIRS = ['docs/tasks', 'docs/projects'];

export function cacheMode(env = process.env) {
  const v = (env.HERDR_HEAVY_CACHE ?? '').trim().toLowerCase();
  if (v === '0' || v === 'off' || v === 'false') return 'off';
  if (v === 'refresh') return 'refresh';
  return 'on';
}

// 작업 폴더 내용의 tree. Git 작업 폴더가 아니거나 계산에 실패하면 null(캐시를 쓰지 않는다).
export function contentTree(cwd, env = process.env) {
  const git = (args, e = env) => execFileSync('git', args, { cwd, env: e, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim();
  let scratch;
  try {
    if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') return null;
    const top = git(['rev-parse', '--show-toplevel']);
    const index = resolve(top, git(['rev-parse', '--git-path', 'index']));
    const objects = resolve(top, git(['rev-parse', '--git-path', 'objects']));
    scratch = mkdtempSync(join(tmpdir(), 'herdr-heavy-'));
    mkdirSync(join(scratch, 'objects'));
    const temp = {
      ...env, GIT_INDEX_FILE: join(scratch, 'index'), GIT_OBJECT_DIRECTORY: join(scratch, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects, env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(process.platform === 'win32' ? ';' : ':'),
    };
    if (existsSync(index)) copyFileSync(index, temp.GIT_INDEX_FILE);
    else git(['read-tree', 'HEAD'], temp);
    const run = (args) => execFileSync('git', args, { cwd: top, env: temp, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }).trim();
    run(['add', '-A']);
    // 과정 문서(보고서·지시서)는 단계마다 바뀌지만 시험 대상이 아니다. candidateTree와 같은 폴더를 뺀다.
    run(['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', ...PROCESS_DIRS]);
    return run(['write-tree', '--missing-ok']);
  } catch {
    return null;
  } finally {
    if (scratch) removeScratch(scratch);
  }
}

export function cacheKey({ cwd, command, tree, platform = process.platform }) {
  const where = resolve(cwd).replace(/\\/g, '/');
  return createHash('sha256').update(JSON.stringify({ v: 1, cwd: platform === 'win32' ? where.toLowerCase() : where, command, tree, platform })).digest('hex');
}

export function lookup(key, { dir = cacheRoot(), now = Date.now(), ttl = TTL_MS } = {}) {
  try {
    const hit = JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8'));
    return Number.isFinite(hit?.at) && now - hit.at < ttl && hit.at <= now ? hit : null;
  } catch { return null; }
}

export function store(key, entry, { dir = cacheRoot() } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${key}.json`), part = `${file}.${process.pid}.tmp`;
  writeFileSync(part, JSON.stringify(entry));
  renameSync(part, file);
}
