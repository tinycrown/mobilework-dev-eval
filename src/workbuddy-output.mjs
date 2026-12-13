import path from 'node:path';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { sha256File } from './hash.mjs';

// A second, read-only observation. Never move a candidate into the official
// workspace root or use the presence of a file as a passing grade.
const answer = 'final_answer.md';
const maxAnswerBytes = 16 * 1024 * 1024;
const samePath = (a,b) => typeof a === 'string' && path.isAbsolute(a) && path.relative(a,b) === '';

async function inspect(file, directory = false) {
  const st = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!st) return null;
  if ((directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
      st.isSymbolicLink() || !samePath(await realpath(file),file)) {
    throw new Error('Unsafe workspace entry');
  }
  return st;
}

function recordedByTurn(turn,file) {
  return turn.tools?.some(t => {
    if (t.status !== 'completed' || t.owner_sessionId !== turn.sessionId ||
        t.owner_messageID !== turn.messageID) return false;
    if (t.name === 'write') return samePath(t.input?.filePath,file);
    return t.name === 'result_file' && Array.isArray(t.input?.output_paths) &&
      t.input.output_paths.some(p => samePath(p,file));
  });
}

export async function observeWorkBuddyOutput(job,row) {
  const expected = job.expected;
  if (!job.workbuddy_fixture || expected?.submission_mode !== 'final_response' ||
      expected.files?.length !== 1 || expected.files[0] !== answer || row.status !== 'completed') return;
  const uncertain = { code:'WB_OUTPUT_UNVERIFIED', status:'unverified',
    detail:'无法把评分文件安全地关联到本轮会话，请核对目录映射和工具回执。' };
  const missing = { code:'WB_OUTPUT_MISSING', status:'failed',
    detail:'评分根目录未找到 final_answer.md，也没有可核验的本轮会话副本。' };
  try {
    const turn = row.turns?.[0];
    const root = path.resolve(job.folder,'workspace');
    if (job.case_id !== row.case_id || !job.run_id || job.run_id !== row.run_id ||
        !samePath(job.workspace,root) || !samePath(row.workspace,root) ||
        row.turns.length !== 1 || !turn.sessionId || !turn.messageID || turn.status !== 'completed' ||
        !await inspect(root,true)) return uncertain;
    const direct = await inspect(path.join(root,answer));
    if (direct) return { code:'WB_OUTPUT_AT_ROOT', status:'passed', bytes:direct.size,
      detail:'评分根目录存在 final_answer.md。内容质量由官方评分器核验。' };
    const mapFile = path.join(root,'.mobilework-sessions.json');
    const mapStat = await inspect(mapFile);
    if (!mapStat) return missing;
    if (mapStat.size > 1024 * 1024) return uncertain;
    const map = JSON.parse((await readFile(mapFile,'utf8')).replace(/^\uFEFF/,''));
    if (map.version !== 1 || !Object.hasOwn(map.sessions,turn.sessionId)) return uncertain;
    const subdir = map.sessions[turn.sessionId];
    if (typeof subdir !== 'string' || !/^\d{4}(?:-\d{2}){5}$/.test(subdir) ||
        Object.values(map.sessions).filter(s => s === subdir).length !== 1) return uncertain;
    const folder = path.join(root,subdir);
    if (!await inspect(folder,true)) return missing;
    const file = path.join(folder,answer);
    const candidate = await inspect(file);
    if (!candidate) return missing;
    if (candidate.size > maxAnswerBytes || !recordedByTurn(turn,file)) return uncertain;
    const relativePath = subdir + '/' + answer;
    return { code:'WB_OUTPUT_IN_SESSION', status:'failed', relativePath, bytes:candidate.size,
      sha256:await sha256File(file),
      detail:'评分根目录缺少 final_answer.md。本轮工具在 ' + relativePath + ' 交付，官方分无法反映这份正文的质量。' };
  } catch {
    // Invalid map, inaccessible file or unsafe path must never interrupt the batch.
    return uncertain;
  }
}
