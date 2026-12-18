// lib/dsh-setup.mjs — 把 WorkBuddy 的 provider 自动配进 DSH（零手工编辑 YAML）。
//
// 走的正式通道：宿主的 `configEditor`（与 dsh-token-metrics 同步供应商同一个入口）。
//   · 只改 llm-pi-ai 那条 provider 路由，不碰别行
//   · 已存在就替换 models/baseURL（幂等）
//   · 写入前会经 Loader 校验；失败会回滚
// 凭据引用名固定 WORKBUDDY_BRIDGE_KEY；调用方提供本机随机桥密钥。
import path from 'node:path'

const KEY_ENV = 'WORKBUDDY_BRIDGE_KEY'
// 写进 provider.headers 的归属标记：只改写/重启本插件创建的 provider，不碰用户自建或别的插件的同名 provider。
export const OWNER_HEADER = 'X-DSH-WorkBuddy-Bridge'
export const OWNER_VALUE = 'managed'

function findProviderEntry(rows) {
  for (const row of rows ?? []) {
    const id = row?.entry?.options?.id ?? ''
    if (!/llm-pi-ai|llm-openai-compatible|llm-custom/.test(id)) continue
    for (const layer of [row?.override, row?.inherited]) {
      if (layer === null || typeof layer !== 'object') continue
      if (layer.providers !== null && typeof layer.providers === 'object') {
        return { entry: row.entry, id, providers: layer.providers }
      }
    }
  }
  return undefined
}

export function buildProviderConfig({ baseURL, displayName = 'WorkBuddy' }) {
  return {
    displayName,
    api: 'openai-completions',
    baseURL,
    apiKeyEnv: KEY_ENV,
    defaultContextWindow: 1000000,
    defaultMaxTokens: 128000,
    compat: { thinkingFormat: 'deepseek' },
    headers: { [OWNER_HEADER]: OWNER_VALUE },
    models: [],
  }
}

export function accountLetter(providerId = 'workbuddy') {
  const m = /^workbuddy-([a-z0-9]+)$/i.exec(String(providerId))
  return (m ? m[1] : 'a').toUpperCase()
}

/** 模型显示名：把旧式的「(WorkBuddy)」替换成带账号后缀的「（WorkBuddy-A）」样式。 */
export function accountModelName(name, providerId = 'workbuddy') {
  const suffix = `（WorkBuddy-${accountLetter(providerId)}）`
  return String(name).replace(/\s*[（(]\s*WorkBuddy[^）)]*[）)]\s*$/u, '').trim() + suffix
}

export function buildModelEntry(m, providerId = 'workbuddy') {
  const ctx = Number(m.contextWindow) || Number(m.maxInputTokens) || 1000000
  const out = Number(m.maxTokens) || Number(m.maxOutputTokens) || 128000
  const entry = {
    id: String(m.id),
    name: accountModelName(m.name ?? m.id, providerId),
    contextWindow: Math.min(ctx, 1048576),
    maxTokens: Math.min(out, 128000),
    input: ['text'],
  }
  if (m.image || m.supportsImages) entry.input.push('image')
  // efforts 可能是数组（['low','high']）或对象（{low:true}）——两种都收
  const rawEff = m.efforts ?? m.thinkingLevels ?? m.reasoningEfforts ?? []
  const eff = (Array.isArray(rawEff) ? rawEff : Object.keys(rawEff)).filter((e) => e && e !== 'off')
  if (eff.length) {
    entry.reasoningEfforts = {}
    for (const e of eff) entry.reasoningEfforts[e] = e
  }
  return entry
}

/** 找到 configEditor 并写入 provider（幂等）。返回 { ok, reason? }。 */
export async function installProvider(ctx, { providerId = 'workbuddy', models, baseURL, displayName, bridgeKey }) {
  const editor = ctx.get?.('configEditor')
  if (!editor) return { ok: false, reason: 'DSH 的配置编辑器不可用（configEditor 服务没挂载）' }
  let rows
  try { rows = editor.configuration() } catch (e) { return { ok: false, reason: `读配置失败：${e?.message ?? e}` } }
  const target = findProviderEntry(rows)
  if (!target) return { ok: false, reason: '没找到 llm-pi-ai 配置行' }
  const existing = target.providers?.[providerId]
  // 同名 provider 可能是用户手工写的或别的插件创建的：不允许直接覆盖。
  // 只接管带归属标记的（或 1.7.1 及以前本插件精确指纹的）provider。
  if (existing && !isManagedProvider(providerId, existing)) {
    return { ok: false, reason: `provider ${providerId} 已存在且不是本插件创建的，拒绝覆盖；请换一个名字或先手工处理那个 provider` }
  }

  if (typeof bridgeKey !== 'string' || bridgeKey.length < 32) return { ok: false, reason: '本机桥密钥未就绪' }
  const credentials = ctx.get?.('credentials')
  if (!credentials?.set) return { ok: false, reason: 'DSH 凭据服务不可用，无法保存本机桥密钥' }
  try {
    const saved = await credentials.set(KEY_ENV, bridgeKey)
    if (saved === false) return { ok: false, reason: '保存本机桥密钥失败：凭据服务拒绝写入' }
  } catch (e) {
    // 凭据没写进去就绝不能继续宣布接入成功：provider 会引用旧值/空值，模型调用一直 401。
    return { ok: false, reason: `保存本机桥密钥失败：${e?.message ?? e}` }
  }

  const modelEntries = (models ?? []).map((m) => buildModelEntry(m, providerId))
  try {
    await editor.edit(target.entry, (current) => {
      const providers = { ...(current?.providers ?? {}) }
      const cur = providers[providerId]
      // 在回调里再核对一次，避免「预检之后、写入之前」被别的插件/用户写成同名自定义 provider。
      if (cur && !isManagedProvider(providerId, cur)) {
        throw new Error(`provider ${providerId} 已存在且不是本插件创建的，拒绝覆盖`)
      }
      providers[providerId] = {
        ...(cur ?? {}),
        ...buildProviderConfig({ baseURL, displayName: displayName ?? providerDefaultName(providerId) }),
        models: modelEntries,
      }
      return { ...current, providers }
    })
  } catch (e) {
    return { ok: false, reason: `写入 provider 失败：${e?.message ?? e}` }
  }
  return { ok: true }
}

/** provider 的默认显示名：workbuddy → WorkBuddy，workbuddy-b → WorkBuddy-B … */
export function providerDefaultName(providerId = 'workbuddy') {
  const m = /^workbuddy-([a-z0-9]+)$/i.exec(String(providerId))
  return m ? `WorkBuddy-${m[1].toUpperCase()}` : 'WorkBuddy'
}

/**
 * 该 provider 是否由本插件管理。
 * 新版靠 headers 里的归属标记；1.7.1 及以前的旧版没有标记，按本插件当时写出的精确指纹
 * 认领（固定入口名/协议/凭据引用 + 本插件的账号后缀模型名 + 本机回环桥地址）。
 * 只按 ^workbuddy* 名字匹配会误改用户自建的同名 provider，所以这里必须验证内容。
 */
export function isManagedProvider(providerId, p) {
  if (!p || typeof p !== 'object' || !providerId) return false
  // 新版：只认自己写进去的归属标记。settings.providerId 可以自定义（不一定叫 workbuddy）。
  if (p.headers && p.headers[OWNER_HEADER] === OWNER_VALUE) return true
  if (!/^workbuddy(-[a-z0-9]+)?$/i.test(String(providerId))) return false
  if (p.api !== 'openai-completions' || p.apiKeyEnv !== KEY_ENV) return false
  if (p.displayName !== providerDefaultName(providerId)) return false
  if (!Array.isArray(p.models) || !p.models.length) return false
  const suffix = `（WorkBuddy-${accountLetter(providerId)}）`
  if (!p.models.every((m) => typeof m?.name === 'string' && m.name.endsWith(suffix))) return false
  return /^http:\/\/127\.0\.0\.1:\d+\/(?:[a-z0-9]+\/)?v1$/.test(String(p.baseURL ?? ''))
}

/**
 * 把 DSH 里所有 workbuddy 家族 provider 的 baseURL 指到给定端口（端口变更后自动跟上）。
 * workbuddy → http://127.0.0.1:<port>/v1；workbuddy-<label> → .../<label>/v1。
 */
export async function updateProviderBaseURLs(ctx, port, mainProviderId = 'workbuddy') {
  const editor = ctx.get?.('configEditor')
  if (!editor) return { ok: false, updated: 0 }
  let rows
  try { rows = editor.configuration() } catch { return { ok: false, updated: 0 } }
  const target = findProviderEntry(rows)
  if (!target) return { ok: false, updated: 0 }
  // 先只读地算出「有几个 URL 要改」；没有差异就不调 editor.edit（避免每次巡检都改一遍配置、抖缓存）
  const base = `http://127.0.0.1:${port}`
  const mainId = String(mainProviderId || 'workbuddy')
  const urlOf = (id) => {
    if (id === mainId) return `${base}/v1`
    const m = /^workbuddy-([a-z0-9]+)$/i.exec(id)
    return m ? `${base}/${m[1]}/v1` : null
  }
  let updated = 0
  for (const id of Object.keys(target.providers ?? {})) {
    if (!isManagedProvider(id, target.providers[id])) continue
    const want = urlOf(id)
    if (want && target.providers[id]?.baseURL !== want) updated++
  }
  if (!updated) return { ok: true, updated: 0 }
  let error = null
  try {
    await editor.edit(target.entry, (current) => {
      const providers = { ...(current?.providers ?? {}) }
      for (const id of Object.keys(providers)) {
        if (!isManagedProvider(id, providers[id])) continue
        const want = urlOf(id)
        if (!want) continue
        providers[id] = { ...providers[id], baseURL: want }
      }
      return { ...current, providers }
    })
  } catch (e) { error = String(e?.message ?? e) }
  if (error) return { ok: false, updated: 0, error }
  return { ok: true, updated }
}

/** 删除一个账号的 DSH 残留配置：provider、子代理 allowedModels、默认模型指向。 */
export async function removeProvider(ctx, providerId = 'workbuddy') {
  const editor = ctx.get?.('configEditor')
  if (!editor) return { ok: false, reason: 'DSH 的配置编辑器不可用（configEditor 服务没挂载）' }
  const out = { ok: true, removedProvider: false, removedAllowed: 0, defaultModelReset: null, warnings: [] }
  let rows
  try { rows = editor.configuration() } catch (e) { return { ok: false, reason: `读配置失败：${e?.message ?? e}` } }

  // 1) llm-pi-ai 的 providers.<providerId>
  let target = findProviderEntry(rows)
  let ownershipRefused = false
  if (target?.providers && Object.prototype.hasOwnProperty.call(target.providers, providerId)) {
    if (!isManagedProvider(providerId, target.providers[providerId])) {
      out.warnings.push(`provider ${providerId} 不是本插件创建的，未移除`)
      ownershipRefused = true
    }
  }
  if (!ownershipRefused && target?.providers && Object.prototype.hasOwnProperty.call(target.providers, providerId)) {
    try {
      await editor.edit(target.entry, (current) => {
        const providers = { ...(current?.providers ?? {}) }
        if (!Object.prototype.hasOwnProperty.call(providers, providerId)) return current
        // 预检之后、回调之前，同名条目可能被用户/别的插件替换成另一个 owned=false 的 provider。
        // 删除动作以回调里的当前值为准；不是本插件创建的就不动，并中止这次编辑。
        if (!isManagedProvider(providerId, providers[providerId])) {
          const e = new Error(`provider ${providerId} 在写入时已不属于本插件，未移除`)
          e.code = 'WBB_PROVIDER_NOT_MANAGED'
          throw e
        }
        delete providers[providerId]
        return { ...current, providers }
      })
      out.removedProvider = true
    } catch (e) {
      if (e?.code === 'WBB_PROVIDER_NOT_MANAGED') {
        ownershipRefused = true
        out.warnings.push(String(e.message || `provider ${providerId} 已不属于本插件，未移除`))
      } else return { ok: false, reason: `移除 provider 失败：${e?.message ?? e}` }
    }
  }

  // 归属校验拒绝（包括 edit 回调内的二次校验）时，不能清理另一个所有者 provider 的
  // subagent.allowedModels 引用，也不能改 agent-default-model。原实现只在前面保留 provider，
  // 后面仍无条件删引用，会把别人 provider 的允许列表清空。
  if (ownershipRefused) return out

  // 2) subagent-model-selection-settings.allowedModels
  try {
    rows = editor.configuration()
    const sub = rows.find((r) => (r?.entry?.options?.id ?? '') === 'subagent-model-selection-settings')
    const list = sub?.override?.allowedModels
    if (sub && Array.isArray(list) && list.some((m) => m && m.provider === providerId)) {
      await editor.edit(sub.entry, (current) => ({
        ...current,
        allowedModels: (Array.isArray(current?.allowedModels) ? current.allowedModels : []).filter((m) => m && m.provider !== providerId),
      }))
      out.removedAllowed = list.filter((m) => m && m.provider === providerId).length
    }
  } catch (e) { out.warnings.push(`清理子代理允许列表失败：${e?.message ?? e}`) }

  // 3) agent-default-model 若正指向被删的 provider → 回退到还存在的 WorkBuddy provider
  try {
    rows = editor.configuration()
    const dm = rows.find((r) => (r?.entry?.options?.id ?? '') === 'agent-default-model')
    if (dm?.override?.provider === providerId) {
      const t = findProviderEntry(rows)
      const providers = t?.providers ?? {}
      const remaining = Object.keys(providers).filter((p) => p !== providerId && isManagedProvider(p, providers[p]) && Array.isArray(providers[p]?.models) && providers[p].models.length)
      const fb = remaining.includes('workbuddy') ? 'workbuddy' : remaining[0]
      if (fb) {
        const model = providers[fb].models[0].id
        await editor.edit(dm.entry, (current) => ({ ...current, provider: fb, model }))
        out.defaultModelReset = `${fb}/${model}`
      } else out.warnings.push('默认模型原先指向被删的 provider，但已没有其它 WorkBuddy provider 可回退；请手动在模型选择器里选一个')
    }
  } catch (e) { out.warnings.push(`清理默认模型指向失败：${e?.message ?? e}`) }

  return out
}

/** 读一下当前 DSH 里有没有配好的 workbuddy provider（用于 UI 显示配置状态）。 */
export function inspectProvider(ctx, providerId = 'workbuddy') {
  const editor = ctx.get?.('configEditor')
  if (!editor) return { available: false }
  try {
    const rows = editor.configuration()
    const t = findProviderEntry(rows)
    if (!t) return { available: false }
    const p = t.providers?.[providerId]
    return {
      available: true,
      configured: !!p,
      providerId,
      baseURL: p?.baseURL ?? null,
      modelCount: Array.isArray(p?.models) ? p.models.length : 0,
      models: Array.isArray(p?.models) ? p.models.map((m) => m.id) : [],
    }
  } catch { return { available: false } }
}

export { KEY_ENV }
