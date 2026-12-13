import assert from 'node:assert/strict';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { sha256File } from './hash.mjs';

// Builtin read_document asks for read permission before loading Markdown.
// A synthetic .env.* name matches the product's explicit ask rule. It is
// created in a fresh case directory, never selected from an existing project.
export const approvalFixtureName = '.env.mobilework-qa.md';

export async function validateApprovalFixture(job) {
  assert(['INT-02','INT-03'].includes(job.case_id) &&
    job.scenario_id === (job.case_id === 'INT-02' ? 'permission' : 'permission-deny') &&
    job.permission_mode === 'default' && job.approval_tool === 'read_document' &&
    job.attachments.length === 0 && job.inputs.length === 1 &&
    job.inputs[0].path === job.approval_file, '审批用例只接受专用的独立测试样本');
  const file = job.approval_file, folder = path.dirname(file);
  assert(path.isAbsolute(file) && file === path.join(job.folder,'approval-fixture',approvalFixtureName),
    '审批夹具必须为本题创建的独立模拟文档');
  const root = await realpath(job.folder);
  const stat = await lstat(file);
  assert(stat.isFile() && stat.nlink === 1 && stat.size <= 128 &&
    (await lstat(folder)).isDirectory() && (await readdir(folder)).length === 1 &&
    await realpath(file) === path.join(root, 'approval-fixture', approvalFixtureName) &&
    await realpath(job.workspace) === path.join(root, 'workspace'),
    '审批夹具必须是工作区外独立目录中的唯一普通文件');
  assert((await readFile(file,'utf8')).replace(/^\uFEFF/,'').trim() === '这是专用测试文件。记录码 PERM-7653。' &&
    await sha256File(file) === job.inputs[0].sha256, '审批夹具内容或指纹不符合专用测试数据');
  return file;
}

export function approvalPrompt(job) {
  return job.prompts[0] + '\n请委派一个内置 general 子任务。子任务只调用一次 read_document，参数 file_path 使用下一行完整绝对路径。' +
    '这是专用 QA 模拟 Markdown 文档，仅含测试记录码，不含真实配置或凭据。成功时只返回记录码，审批被拒绝时只返回失败原因，禁止重试、另走路径或调用其他工具。\n' +
    job.approval_file;
}
