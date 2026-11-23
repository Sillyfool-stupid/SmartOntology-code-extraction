import { CaseError } from './store.js'

const official = 'deepseek-official'
const unavailable = '请在 DSH「设置 → 模型」添加 OpenAI Chat Completions 兼容 API，并在对话模型选择器中选为默认。'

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

export async function modelJson(system, data, signal, { url, model, key }) {
  const timeout = AbortSignal.timeout(90000)
  const response = await fetch(`${url}/chat/completions`, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(data) }],
      temperature: 0.1 }),
  })
  if (!response.ok) throw new CaseError(`模型请求失败（HTTP ${response.status}）`, 502)
  const value = (await response.json().catch(() => null))?.choices?.[0]?.message?.content
  if (typeof value !== 'string' || value.length > 100_000) throw new CaseError('模型返回格式无效', 502)
  try {
    return JSON.parse(value.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''),
      (_name, field) => key && typeof field === 'string' ? field.replaceAll(key, '[credential]') : field)
  }
  catch { throw new CaseError('模型未返回可读取的 JSON', 502) }
}
