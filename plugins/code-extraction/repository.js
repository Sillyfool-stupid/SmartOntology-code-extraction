import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { opendir, realpath, stat, readFile, lstat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, extname, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { CaseError } from '../workbench/store.js'
import { repositoryPath } from './directories.js'

const exec = promisify(execFile)
export const extensions = ['.md', '.markdown', '.txt', '.pdf', '.docx']
export const limits = { maxFiles: 100, maxFileBytes: 20 * 1024 ** 2, maxBytes: 128 * 1024 ** 2, maxEntries: 20000, maxCandidates: 500 }
export const sourceExtensions = ['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hxx', '.java', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py']
export const sourceLimits = { maxFiles: 500, maxFileBytes: 4 * 1024 ** 2, maxBytes: 64 * 1024 ** 2 }
const excluded = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'build', 'coverage', '__pycache__', '.cache', '.dsh'])
const sourceExtensionSet = new Set(sourceExtensions)
export const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export const inside = (root, path) => { const rel = relative(root, path); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) }

export function sourcePath(value) {
  if (typeof value !== 'string') throw new CaseError('源码文件路径无效')
  const path = value.trim().replaceAll('\\', '/').replace(/^\.\/+/, '')
  if (!path || path.length > 1000 || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new CaseError('源码文件路径必须是安全的相对路径')
  }
  const parts = path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\u0000-\u001f]/u.test(part))) {
    throw new CaseError('源码文件路径不能包含空段、上级目录或控制字符')
  }
  return parts.join('/')
}

export function validateSourceUpload(files, paths) {
  if (!Array.isArray(files) || !Array.isArray(paths) || !files.length || files.length !== paths.length) {
    throw new CaseError('请选择要上传的源码文件')
  }
  if (files.length > sourceLimits.maxFiles) throw new CaseError(`每批最多上传 ${sourceLimits.maxFiles} 个源码文件`)
  const seen = new Set(), accepted = [], skipped = []
  let bytes = 0
  for (let index = 0; index < files.length; index++) {
    const relativePath = sourcePath(paths[index])
    const duplicateKey = process.platform === 'win32' ? relativePath.toLowerCase() : relativePath
    if (seen.has(duplicateKey)) throw new CaseError(`源码文件路径重复：${relativePath}`)
    seen.add(duplicateKey)
    const content = files[index]?.bytes
    if (!content?.length) throw new CaseError(`源码文件为空：${relativePath}`)
    const parts = relativePath.split('/')
    const suffix = extname(relativePath).toLowerCase()
    if (parts.some(part => excluded.has(part.toLowerCase())) || /^\.env(?:\.|$)/i.test(parts.at(-1)) || !sourceExtensionSet.has(suffix)) {
      skipped.push(relativePath)
      continue
    }
    if (content.length > sourceLimits.maxFileBytes) throw new CaseError(`${relativePath} 超过单文件 4 MiB 上限`)
    try { new TextDecoder('utf-8', { fatal: true }).decode(content) }
    catch { throw new CaseError(`${relativePath} 需使用 UTF-8 编码`) }
    bytes += content.length
    if (bytes > sourceLimits.maxBytes) throw new CaseError('源码文件合计超过 64 MiB 上限')
    accepted.push({ name: relativePath, path: relativePath, bytes: content })
  }
  if (!accepted.length) throw new CaseError('没有可上传的 UTF-8 源码文件')
  const firstRoot = accepted[0].path.split('/')[0]
  const nested = accepted.every(file => file.path.split('/')[0] === firstRoot) && accepted.some(file => file.path.includes('/'))
  return { files: accepted, skipped, bytes, name: nested ? firstRoot : '' }
}

export async function validateRepository(path) {
  if (typeof path === 'string') path = repositoryPath(path)
  if (typeof path !== 'string' || !isAbsolute(path.trim())) throw new CaseError('请输入服务所在机器可访问的绝对目录路径')
  let root
  try {
    root = await realpath(path.trim())
    if (!(await stat(root)).isDirectory()) throw new Error()
    const dir = await opendir(root); await dir.close()
  } catch { throw new CaseError('仓库目录不存在或不可读取，请检查服务所在机器的路径') }
  const git = async args => (await exec('git', ['-C', root, ...args], { windowsHide: true, timeout: 10000, maxBuffer: 1024 ** 2 })).stdout.trim()
  let info = null
  try {
    // Only report this directory as a Git repository if it belongs to a working tree.
    if (await git(['rev-parse', '--is-inside-work-tree']) === 'true') {
      info = {
        branch: await git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(()=>'尚无提交'),
        commit: await git(['rev-parse', 'HEAD']).catch(()=>''),
        dirty: !!await git(['status', '--porcelain', '--untracked-files=no']),
      }
    }
  } catch { /* A source directory need not have Git or commits. */ }
  return { path: root, git: info }
}

async function ignoredPaths(root, names, signal) {
  if (!names.length) return new Set()
  return new Promise((resolveResult, reject) => {
    const child = execFile('git', ['-C', root, 'check-ignore', '--stdin', '-z'], { windowsHide: true, signal, timeout: 10000, maxBuffer: 1024 ** 2 }, (error, stdout) => {
      if (error && error.code !== 1) reject(new CaseError('无法读取 Git 忽略规则，请检查 Git 配置或关闭扫描'))
      else resolveResult(new Set(stdout.split('\0').filter(Boolean)))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(names.join('\0') + '\0')
  })
}

export async function scanRepository(repository, signal, progress = () => {}) {
  const root = repository.path
  const files = [], warnings = []
  let entries = 0, omitted = 0, complete = true
  async function visit(directory) {
    signal?.throwIfAborted()
    const rows = []
    let dir
    try { dir = await opendir(directory) } catch { warnings.push(`目录无法读取：${relative(root, directory)}`); return }
    for await (const entry of dir) {
      signal?.throwIfAborted()
      if (++entries > limits.maxEntries) { complete = false; break }
      rows.push(entry)
    }
    const names = rows.map(row => relative(root, resolve(directory, row.name)).split(sep).join('/'))
    const ignored = repository.git ? await ignoredPaths(root, names, signal) : new Set()
    for (let index = 0; index < rows.length; index++) {
      signal?.throwIfAborted()
      const entry = rows[index], name = names[index], path = resolve(directory, entry.name)
      if (entry.isSymbolicLink() || excluded.has(entry.name.toLowerCase()) || ignored.has(name)) { omitted++; continue }
      const actual = await realpath(path).catch(() => null)
      if (!actual || !inside(root, actual) || (await lstat(path)).isSymbolicLink()) { omitted++; continue }
      if (entry.isDirectory()) { if (complete) await visit(path); continue }
      if (!entry.isFile() || !extensions.includes(extname(entry.name).toLowerCase()) || /^\.env(?:\.|$)/i.test(entry.name)) continue
      const meta = await stat(path)
      if (!meta.size || meta.size > limits.maxFileBytes) { warnings.push(`跳过空文件或大于 20 MiB 的文档：${name}`); continue }
      if (files.length >= limits.maxCandidates) { complete = false; break }
      files.push({ name, size: meta.size, mtimeMs: meta.mtimeMs })
    }
    progress({ entries, found: files.length })
  }
  if (!repository.git) warnings.push('未检测到可用 Git 提交；使用固定目录排除规则，未应用 .gitignore。')
  await visit(root)
  files.sort((a, b) => Number(!/(^|\/)readme\./i.test(a.name)) - Number(!/(^|\/)readme\./i.test(b.name)) || a.name.localeCompare(b.name))
  if (!complete) warnings.push('已达到扫描上限，结果不完整；请缩小仓库范围或补充上传。')
  return { files, warnings, complete, entries, omitted }
}

export async function readRepositoryDocument(root, file) {
  const path = resolve(root, file.name)
  const actual = await realpath(path).catch(() => null)
  if (!actual || !inside(root, actual) || (await lstat(path)).isSymbolicLink()) throw new CaseError(`文档路径已变化，请重新扫描：${file.name}`, 409)
  const before = await stat(actual)
  if (!before.isFile() || before.size !== file.size || before.mtimeMs !== file.mtimeMs || before.size > limits.maxFileBytes) throw new CaseError(`文档已变化，请重新扫描：${file.name}`, 409)
  const bytes = await readFile(actual)
  const after = await stat(actual)
  if (after.mtimeMs !== before.mtimeMs || bytes.length !== before.size) throw new CaseError(`文档读取时发生变化：${file.name}`, 409)
  return bytes
}

export function validateDocument(name, bytes) {
  const suffix = extname(name).toLowerCase()
  if (!extensions.includes(suffix)) throw new CaseError('仅支持 Markdown、TXT、PDF、DOCX 文档')
  if (!bytes.length || bytes.length > limits.maxFileBytes) throw new CaseError('请移除空文档或大于 20 MiB 的文件')
  if (suffix === '.pdf' && !bytes.subarray(0, 1024).includes('%PDF-')) throw new CaseError(`${name} 的内容不是 PDF`)
  if (suffix === '.docx' && bytes.subarray(0, 4).toString('hex') !== '504b0304') throw new CaseError(`${name} 的内容不是 DOCX`)
  if (['.md', '.markdown', '.txt'].includes(suffix)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new CaseError(`${name} 需使用 UTF-8 编码`) }
  }
  return suffix === '.pdf' ? 'application/pdf' : suffix === '.docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'text/plain'
}
