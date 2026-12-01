import { opendir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, relative, sep } from 'node:path'
import { CaseError } from '../workbench/store.js'

export function repositoryPath(input) {
  const host = process.env.SMART_ONTOLOGY_HOST_REPOSITORIES_PATH?.replaceAll('\\', '/').replace(/\/$/, '')
  const mount = process.env.SMART_ONTOLOGY_REPOSITORIES_MOUNT
  const normalized = input.trim().replaceAll('\\', '/')
  if (host && mount && (normalized.toLowerCase() === host.toLowerCase() || normalized.toLowerCase().startsWith(host.toLowerCase() + '/'))) {
    const mapped = resolve(mount, '.' + normalized.slice(host.length))
    const rel = relative(mount, mapped)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new CaseError('路径不能超出已挂载的主机目录')
    return mapped
  }
  return input.trim()
}

export async function browseDirectories(input = '') {
  if (typeof input !== 'string') throw new CaseError('请输入绝对目录路径')
  input = repositoryPath(input)
  if (input && !isAbsolute(input)) throw new CaseError('请输入已挂载的主机路径或服务端绝对目录路径')
  if (!input && process.platform === 'win32') {
    const roots = await Promise.all(Array.from({ length: 26 }, async (_, i) => {
      const path = `${String.fromCharCode(65 + i)}:\\`
      return await stat(path).then(s => s.isDirectory() ? { name: path, path } : null).catch(() => null)
    }))
    return { path: '', parent: null, directories: roots.filter(Boolean), truncated: false }
  }
  let path, directory
  try {
    path = await realpath(input || process.env.SMART_ONTOLOGY_REPOSITORIES_MOUNT || '/')
    directory = await opendir(path)
  } catch { throw new CaseError('目录不存在或不可读取；主机目录需先挂载到 Docker') }
  const directories = []
  let truncated = false
  for await (const entry of directory) {
    if (!entry.isDirectory()) continue
    if (directories.length >= 500) { truncated = true; break }
    directories.push({ name: entry.name, path: join(path, entry.name) })
  }
  directories.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  const parent = dirname(path)
  return { path, parent: parent !== path ? parent : process.platform === 'win32' ? '' : null, directories, truncated }
}
