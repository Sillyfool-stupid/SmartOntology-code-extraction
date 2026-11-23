import { extname } from 'node:path'
import { CaseError } from './store.js'

const MiB = 1024 * 1024
const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
])
const documentTypes = new Map([
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.csv', 'text/csv'], ['.json', 'application/json'],
  ...imageTypes,
])
export const materialUpload = {
  maxFiles: 20, maxFileBytes: 20 * MiB, maxBatchBytes: 64 * MiB, extensions: [...documentTypes.keys()],
}

function checkBatch(files) {
  if (files.length < 1 || files.length > materialUpload.maxFiles) throw new CaseError(`每批请选择 1 至 ${materialUpload.maxFiles} 份材料`)
  if (files.some(file => !Number.isSafeInteger(file.size) || file.size < 1)) throw new CaseError('请移除空文件后再纳入材料')
  const oversized = files.find(file => file.size > materialUpload.maxFileBytes)
  if (oversized) throw new CaseError(`${oversized.name} 超过单份 20 MiB 的上限`, 413)
  if (files.reduce((sum, file) => sum + file.size, 0) > materialUpload.maxBatchBytes) throw new CaseError('这一批材料合计超过 64 MiB', 413)
}

export function filesIn(session) {
  const files = new Map()
  for (const message of session?.deriveMessages() ?? []) {
    if (message.role !== 'user' || message.source.kind !== 'user') continue
    for (const part of message.content) {
      if ((part.type === 'file' || part.type === 'image') && part.attachment) {
        files.set(part.attachment.attachmentId, { ref: part.attachment, kind: part.type })
      }
    }
  }
  return files
}

export function describeAttachments(files, materials = []) {
  const included = new Set(materials.map(material => material.attachmentId))
  return [...files.values()].map(({ ref: { attachmentId, name, bytes }, kind }) => ({
    id: attachmentId, name: name ?? (kind === 'image' ? '对话图像' : '对话附件'), bytes, included: included.has(attachmentId),
  }))
}

async function readAttachment(attachments, { ref, kind }, session, signal) {
  if (kind === 'image') {
    const { data, mediaType } = await attachments.readImage(ref, signal)
    const type = mediaType ?? ref.mediaType
    const suffix = [...imageTypes].find(([, format]) => format === type)?.[0]
    const name = ref.name ?? '对话图像'
    if (suffix && imageTypes.get(extname(name).toLowerCase()) !== type) {
      return { bytes: Buffer.from(data), name: name + suffix, type, attachmentId: ref.attachmentId, session }
    }
    return { bytes: Buffer.from(data), name, type, attachmentId: ref.attachmentId, session }
  }
  const chunks = []
  let size = 0
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    size += chunk.byteLength
    if (size > ref.bytes) throw new CaseError('附件长度与对话记录不符', 409)
    chunks.push(chunk)
  }
  if (size !== ref.bytes) throw new CaseError('附件长度与对话记录不符', 409)
  const bytes = Buffer.concat(chunks, size)
  const name = ref.name ?? '对话附件'
  const type = bytes.subarray(0, 5).toString() === '%PDF-' ? 'application/pdf'
    : documentTypes.get(extname(name).toLowerCase()) ?? 'application/octet-stream'
  if (type.startsWith('image/')) checkImage(bytes, type, name)
  return { bytes, name, type, attachmentId: ref.attachmentId, session }
}

export async function readSessionBatch(attachments, files, ids, session, signal) {
  if (!Array.isArray(ids) || ids.length > materialUpload.maxFiles || !ids.every(id => typeof id === 'string')) {
    throw new CaseError(`每批请选择 1 至 ${materialUpload.maxFiles} 份对话附件`)
  }
  const selected = [...new Set(ids)].map(id => {
    const file = files.get(id)
    if (!file) throw new CaseError('所选附件须来自当前对话', 404)
    return file
  })
  checkBatch(selected.map(({ ref }) => ({ size: ref.bytes, name: ref.name ?? '对话附件' })))
  const batch = []
  for (const file of selected) {
    signal?.throwIfAborted()
    batch.push(await readAttachment(attachments, file, session, signal))
  }
  checkBatch(batch.map(file => ({ size: file.bytes.length, name: file.name })))
  return batch
}

function checkImage(bytes, type, name) {
  const valid = type === 'image/png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : type === 'image/jpeg' ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
      : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
  if (!valid) throw new CaseError(`${name} 的文件内容与图片格式不符`, 422)
}

export async function readLocalBatch(request, session) {
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data\s*;/i.test(contentType) || !request.body) throw new CaseError('请使用 multipart/form-data 上传文档', 415)
  const limit = materialUpload.maxBatchBytes + MiB
  if (Number(request.headers.get('content-length')) > limit) throw new CaseError('这一批材料合计超过 64 MiB', 413)
  let size = 0
  const body = request.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
    size += chunk.byteLength
    if (size > limit) throw new CaseError('这一批材料合计超过 64 MiB', 413)
    controller.enqueue(chunk)
  } }))
  let form
  try { form = await new Response(body, { headers: { 'Content-Type': contentType } }).formData() }
  catch {
    if (size > limit) throw new CaseError('这一批材料合计超过 64 MiB', 413)
    request.signal.throwIfAborted()
    throw new CaseError('无法读取上传的文档清单')
  }
  const files = form.getAll('files')
  if (files.some(file => !(file instanceof File))) throw new CaseError('files 字段须为文件')
  checkBatch(files)
  const batch = []
  for (const file of files) {
    request.signal.throwIfAborted()
    const type = documentTypes.get(extname(file.name).toLowerCase())
    if (!type) throw new CaseError(`${file.name} 的格式不受支持，请选用 PDF、DOCX、UTF-8 文本或 PNG、JPEG、WebP 图片`, 415)
    const bytes = Buffer.from(await file.arrayBuffer())
    if (type.startsWith('image/')) checkImage(bytes, type, file.name)
    if (type === 'application/pdf' && !bytes.subarray(0, 1024).includes('%PDF-')) {
      throw new CaseError(`${file.name} 的文件内容与 PDF 格式不符`, 422)
    }
    if (file.name.toLowerCase().endsWith('.docx') && bytes.subarray(0, 4).toString('hex') !== '504b0304') {
      throw new CaseError(`${file.name} 的文件内容与 DOCX 格式不符`, 422)
    }
    if (type.startsWith('text/') || type === 'application/json') {
      try { new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { throw new CaseError(`${file.name} 需使用 UTF-8 编码`, 422) }
    }
    batch.push({ bytes, name: file.name, type, session })
  }
  return batch
}
