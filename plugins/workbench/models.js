import { CaseError } from './store.js'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const official = 'deepseek-official'
const unavailable = '请在 DSH「设置 → 模型」添加 OpenAI Chat Completions 兼容 API，并在对话模型选择器中选为默认。'
const save = (path, data) => { const pending=`${path}.pending`; writeFileSync(pending,JSON.stringify(data)); renameSync(pending,path) }
const timeoutLabel = ms => ms >= 60000 && ms % 60000 === 0 ? `${ms / 60000} 分钟` : `${ms} 毫秒`

function baseURL(value) {
  let url
  try { url = new URL(value) } catch { throw new CaseError('模型 API 基础 URL 无效。', 409) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CaseError('模型 API 基础 URL 须为 HTTP 或 HTTPS 地址，凭据请填在 API Key 字段。', 409)
  }
  return url.href.replace(/\/+$/, '')
}

function environmentModel(expected) {
  const { SMART_ONTOLOGY_MODEL_URL: url, SMART_ONTOLOGY_MODEL_NAME: model, SMART_ONTOLOGY_MODEL_KEY: key = '' } = process.env
  if (!url || !model || (expected && expected !== model)) return null
  return { source: 'environment', provider: null, model, url: baseURL(url), key }
}

export function modelIdentity({ source, provider, model }) {
  return { source, provider, model }
}

export function createModelService(ctx) {
  async function resolve(pinned) {
    if (pinned?.source === 'environment') {
      const profile = environmentModel(pinned.model)
      if (!profile) throw new CaseError('该批次使用的环境变量模型已不可用，请用当前模型重试。', 409)
      return profile
    }
    const selection = pinned ?? ctx?.agentDefaultModel.currentSelection()
    if (!selection?.provider) {
      const profile = environmentModel()
      if (profile) return profile
      throw new CaseError(unavailable, 409)
    }
    const { provider, model } = selection
    const route = ctx.llm.listConfigurableProviders().find(entry => entry.provider === provider)
    if (route?.settingsNs === 'llm-pi-ai' || provider === official) {
      const section = ctx.settings.describe().find(entry => entry.ns === route?.settingsNs)?.value
      const config = route?.settingsPath.reduce((value, segment) => value?.[segment], section)
      if (provider === official && (!config?.baseURL || /^https:\/\/api\.deepseek\.com(?:\/anthropic)?\/?$/.test(config.baseURL))) {
        const key = (await ctx.credentials.resolve(config?.apiKeyEnv ?? 'DEEPSEEK_API_KEY'))?.value
        if (key) return { source: 'dsh', provider, model, url: 'https://api.deepseek.com', key }
      } else if (config?.api === 'openai-completions') {
        if (!config.models?.some(item => item.id === model)) throw new CaseError('所选模型已从 DSH 模型目录移除，请重新选择。', 409)
        const key = config.apiKeyEnv && (await ctx.credentials.resolve(config.apiKeyEnv))?.value
        if (!key) throw new CaseError('请为本体流程使用的 DSH 模型保存 API Key。', 409)
        return { source: 'dsh', provider, model, url: baseURL(config.baseURL ?? route.defaultBaseURL), key }
      }
    }
    if (!pinned && provider === official) {
      const profile = environmentModel()
      if (profile) return profile
    }
    throw new CaseError(unavailable, 409)
  }

  async function status() {
    try { return { ready: true, ...modelIdentity(await resolve()) } }
    catch (error) { return { ready: false, error: error instanceof CaseError ? error.message : '无法读取 DSH 模型配置。' } }
  }

  return { resolve, status }
}

export async function modelFetch(url, options) {
  for (let attempt = 0; ; attempt++) {
    try { return await fetch(url, options) }
    catch (error) {
      if (options.signal?.aborted) {
        if(options.signal.reason?.name==='TimeoutError')throw new CaseError(`模型请求超过 ${timeoutLabel(options.timeoutMs ?? 300000)}，远端执行状态未知；已保留解析结果，请核对模型服务后手动重试。`,504)
        throw options.signal.reason ?? error
      }
      const code = error.cause?.code
      // Only retry when TLS never connected: the model has not received the request.
      const beforeTLS = code === 'ECONNRESET' && /before secure TLS connection was established/.test(error.cause?.message ?? '')
      if (beforeTLS && attempt === 0) continue
      const messages = {
        ECONNRESET: '模型服务连接被重置，请检查模型网关及容器网络',
        ECONNREFUSED: '模型服务拒绝连接，请检查服务地址、端口及代理',
        ENOTFOUND: '模型服务域名无法解析，请检查容器 DNS',
        EAI_AGAIN: '模型服务域名解析暂时失败，请稍后重试',
        UND_ERR_CONNECT_TIMEOUT: '连接模型服务超时，请检查容器网络和模型服务',
        CERT_HAS_EXPIRED: '模型服务证书已过期',
        UNABLE_TO_VERIFY_LEAF_SIGNATURE: '无法验证模型服务证书，请配置受信任的证书链',
      }
      throw new CaseError(`${messages[code] ?? '模型服务网络请求失败'}${code && /^[A-Z_0-9]+$/.test(code) ? `（${code}）` : ''}；文档解析结果已保留，可重试。`, 502)
    }
  }
}

export async function modelJson(system, data, signal, { url, model, key }, options = {}) {
  const timeoutMs = options.timeoutMs ?? 300000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new CaseError('模型请求超时配置无效', 500)
  const timeout = AbortSignal.timeout(timeoutMs)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const response = await modelFetch(`${url}/chat/completions`, {
    method: 'POST', redirect: 'error', signal: requestSignal, timeoutMs,
    headers: { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(data) }],
      temperature: 0.1, stream: true, max_tokens: options.maxTokens ?? 8192, ...(options.thinking && {thinking:options.thinking}) }),
  })
  if (!response.ok) throw new CaseError(`模型请求失败（HTTP ${response.status}）`, 502)
  let value, finish, usage
  try {
    if(response.headers.get('content-type')?.includes('text/event-stream')) {
      let pending='', content='', received=0, done=false
      const decoder=new TextDecoder()
      for await(const chunk of response.body){
        received+=chunk.byteLength
        if(received>2*1024**2)throw new CaseError('模型响应超过 2 MiB 上限',502)
        pending+=decoder.decode(chunk,{stream:true})
        let end
        while((end=pending.indexOf('\n'))>=0){
          const line=pending.slice(0,end).trim();pending=pending.slice(end+1)
          if(!line.startsWith('data:'))continue
          const payload=line.slice(5).trim()
          if(payload==='[DONE]'){done=true;continue}
          const event=JSON.parse(payload)
          if(event.error)throw new CaseError('模型流返回错误，请检查模型服务',502)
          if(event.usage)usage=event.usage
          const choice=event.choices?.[0]
          if(typeof choice?.delta?.content==='string')content+=choice.delta.content
          if(choice?.finish_reason)finish=choice.finish_reason
        }
      }
      if(!done&&!finish)throw new CaseError('模型响应流中断，未收到完成标记，请手动重试',502)
      value=content
    }else{
      const raw=await response.json();const choice=raw?.choices?.[0]
      value=choice?.message?.content;finish=choice?.finish_reason;usage=raw?.usage
    }
  }catch(error){
    if(signal?.aborted)throw signal.reason??error
    if(timeout.aborted)throw new CaseError(`模型生成超过 ${timeoutLabel(timeoutMs)}，远端执行状态未知；文档解析结果已保留，请手动重试。`,504)
    if(error instanceof CaseError)throw error
    throw new CaseError('模型响应读取失败或连接中断，请手动重试。',502)
  }
  if(options.traceDirectory){
    mkdirSync(options.traceDirectory,{recursive:true})
    const raw=finish==='length'?JSON.stringify({finishReason:finish,usage}):JSON.stringify({finishReason:finish,usage,content:value})
    save(join(options.traceDirectory,`${Date.now()}-${randomUUID()}.json`),{request:{model:model.model,messages:[{role:'system',content:system},{role:'user',content:JSON.stringify(data)}]},response:model.key?raw.replaceAll(model.key,'[credential]'):raw})
  }
  if(finish==='length'){
    const error=new CaseError('模型输出达到长度上限，未生成完整提示词，请减少文档或拆分材料',502)
    error.split=true;error.finishReason=finish;error.usage=usage
    throw error
  }
  if (typeof value !== 'string' || value.length > 100_000) throw new CaseError('模型返回格式无效', 502)
  try {
    return JSON.parse(value.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''),
      (_name, field) => key && typeof field === 'string' ? field.replaceAll(key, '[credential]') : field)
  }
  catch { throw new CaseError('模型未返回可读取的 JSON', 502) }
}
