import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CaseError } from './store.js'

// The two workspaces share DSH sessions, but keep independent business records.
export function assertWorkspaceSession(directory, session, target) {
  const path = target === 'case' ? join(directory,'code-extractions','tasks.sqlite') : join(directory,'cases.sqlite')
  if (!existsSync(path)) return
  const db = new DatabaseSync(path,{readOnly:true})
  try {
    const query = target === 'case' ? 'SELECT 1 FROM tasks WHERE session=?' : 'SELECT 1 FROM links WHERE session=?'
    if (db.prepare(query).get(session)) throw new CaseError(target === 'case' ? '当前对话已关联代码提取任务，请从案例列表新建对话' : '当前对话已关联案例，请从代码提取列表新建任务',409)
  } finally { db.close() }
}
