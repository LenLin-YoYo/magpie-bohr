// 模型目录 —— 玻尔·科学空间（SciX）桌面端本地网关 /v1/models 的实测快照
//（2026-12-15，scix.exe 0.11.8，真机 127.0.0.1:2915）。
//
// 这些 id 是 Sigma 内部路由名，上游端点全部认：
//   POST https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2
// 实测 dsflash-high / kimi-k3.1-pro 均 200；模型名是内部路由、不等于底层模型。
// usageMultiplier = 平台口径的光子消耗倍率（catalog presentation 字段原样）。

export const SIGMA_CHAT_URL =
  "https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2"

// 光子余额查询（AK 鉴权通道；JWT 通道另有 quota/info，见 lib/quota.mjs）。
export const OPENAPI_BALANCE_URL = "https://open.bohrium.com/openapi/v1/billing/balance"

// [{id, name, context, output, multiplier, image, efforts, description}]
export const FALLBACK_MODELS = [
  {
    id: "dspro-high",
    name: "DeepSeek V4 Pro",
    context: 1_000_000,
    output: 384_000,
    multiplier: 0.5,
    efforts: ["low", "high", "max"],
    description: "平衡速度与效果，适合多数文献检索、阅读、分析和写作任务",
  },
  {
    id: "dsflash-high",
    name: "DeepSeek V4.1 Flash",
    context: 1_000_000,
    output: 384_000,
    multiplier: 0.11,
    efforts: ["low", "high", "max"],
  },
  {
    id: "glm-5.3f",
    name: "GLM-5.3-Flash",
    context: 1_000_000,
    output: 131_072,
    multiplier: 0.27,
    image: true,
    efforts: ["low", "high", "max"],
    description: "适合从大量文档和图片中提取文字、整理表格，批量处理费用较低",
  },
  {
    id: "glm-5.4",
    name: "GLM-5.4",
    context: 1_000_000,
    output: 131_072,
    multiplier: 2.48,
    image: true,
    efforts: ["low", "high", "max"],
  },
  {
    id: "kimi-k3",
    name: "Kimi K3",
    context: 1_050_000,
    output: 128_000,
    multiplier: 2,
    image: true,
    efforts: ["low", "high", "max"],
  },
  {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    context: 1_000_000,
    output: 128_000,
    multiplier: 2,
    image: true,
    efforts: ["low", "high", "max"],
  },
  {
    id: "qwen4-max",
    name: "Qwen4-Max",
    context: 1_000_000,
    output: 262_144,
    multiplier: 1.26,
    image: true,
    efforts: ["low", "high", "max"],
  },
]

// 目录条目 → magpie 模型目录（{id: Model}）。上游只有一个端点，
// 每条模型的 api.id 重指到同一路径（magpie 按模型 api.id 发请求）。
//
// cost 不填：magpie/models.dev 把 cost 当 USD/百万 token 的真实单价，而 Sigma
// 的按 token 单价上游没有公开端点——把光子倍率塞进 cost 会被当成美元价展示
// （registry 审查实锤，0.2.2 起撤掉）。光子倍率放在用量页余额与模型
// description 里（fetchModelCatalog 把 presentation.usageMultiplier 原样保留）。
export function catalogToProviderModels(models, base = {}) {
  const out = {}
  for (const m of models) {
    if (!m?.id) continue
    const multSuffix = m.multiplier ? `（光子倍率 ${m.multiplier}×）` : ""
    const entry = {
      id: m.id,
      name: m.name || m.id,
      api: {
        id: m.id,
        url: SIGMA_CHAT_URL,
        npm: "@ai-sdk/openai-compatible",
      },
      limit: { context: m.context || 1_000_000, output: m.output || 32_768 },
      // base 展开放最后：用户在 plugins.json 里改过的字段（name 等）覆盖内置值，
      // 但 id/api/limit 由内置表定稿（api.id 重指是协议必需，不许被 base 冲掉）。
      ...(base?.[m.id] ?? {}),
      id: m.id,
      api: {
        id: m.id,
        url: SIGMA_CHAT_URL,
        npm: "@ai-sdk/openai-compatible",
      },
      limit: { context: m.context || 1_000_000, output: m.output || 32_768 },
    }
    const desc = m.description ? `${m.description}${multSuffix}` : multSuffix || undefined
    if (desc) entry.description = desc
    if (m.image) {
      entry.attachment = true
      entry.modalities = { input: ["text", "image"], output: ["text"] }
    }
    if (m.efforts?.length) {
      entry.reasoning = true
      if (!entry.variants || !Object.keys(entry.variants).length) {
        entry.variants = Object.fromEntries(m.efforts.map((effort) => [effort, { reasoningEffort: effort }]))
      }
    }
    out[m.id] = entry
  }
  return out
}

// JWT payload identity 抽取（accountId 显示用；只取字段不解签名）。
export function jwtIdentity(token) {
  const t = String(token || "")
  const parts = t.split(".")
  if (parts.length !== 3 || !parts[0].startsWith("eyJ")) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const exp = Number(payload.exp) || 0
    return {
      userId: payload.identity?.userId,
      orgId: payload.identity?.orgId,
      env: payload.identity?.env,
      exp,
      expired: exp > 0 && exp * 1000 < Date.now(),
    }
  } catch {
    return null
  }
}

// 实时目录（Sigma models 端点）：拉 presentation.usageMultiplier / 上下文 / 图片输入，
// 按 id 精确匹配合并进静态表。2026-12-16 实测：7 个 visible 模型与 FALLBACK_MODELS
// 一一对应；kimi-k3 / kimi-k3.1-pro 实际都带图（静态表已修正）。
export const SIGMA_MODELS_URL =
  "https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2"

const MULT_CACHE_TTL_MS = 10 * 60_000
const multCache = new Map() // key: "always"（倍率按账号无差，2026-12-16 实测两账号一致）

export function clearMultiplierCache() {
  multCache.clear()
}

// 拉实时目录。@returns {{ok:true, byId:Map} | {ok:false, reason, status?}}
export async function fetchModelCatalog(jwt, { signal, cache = multCache, ttlMs = MULT_CACHE_TTL_MS } = {}) {
  const hit = cache.get("catalog")
  if (hit && Date.now() - hit.at < ttlMs) return { ok: true, byId: hit.byId }
  let res
  try {
    res = await fetch(SIGMA_MODELS_URL, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        "X-Bohrium-Platform": "web",
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 magpie-bohr",
      },
      signal,
    })
  } catch (err) {
    return { ok: false, reason: `network: ${err?.message ?? err}` }
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "jwt-rejected", status: res.status }
  if (!res.ok) return { ok: false, reason: `upstream-${res.status}`, status: res.status }
  const body = await res.json().catch(() => null)
  const list = body?.data
  if (!Array.isArray(list)) return { ok: false, reason: "bad-response", status: res.status }
  const byId = new Map()
  for (const m of list) {
    if (!m?.id || m?.presentation?.visible === false || m?.hidden === true) continue
    byId.set(m.id, {
      context: Number(m.context_window) || undefined,
      output: Number(m.max_output_tokens) || undefined,
      multiplier: Number(m.presentation?.usageMultiplier) || undefined,
      image: Array.isArray(m.input) ? m.input.includes("image") : undefined,
      efforts: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : undefined,
    })
  }
  if (!byId.size) return { ok: false, reason: "empty-catalog", status: res.status }
  cache.set("catalog", { at: Date.now(), byId })
  return { ok: true, byId }
}

// 静态表 ⊕ 实时目录 → 模型数组（倍率/上下文/图片/推理档位以实时为准，id 保留静态行）。
// 实时目录里有、静态表没有的模型不新增（保守：只校准已知行，避免上游扩张把目录撑爆）。
export function mergeCatalog(catalogById) {
  return FALLBACK_MODELS.map((m) => {
    const live = catalogById?.get?.(m.id)
    if (!live) return { ...m }
    return {
      ...m,
      multiplier: live.multiplier ?? m.multiplier,
      context: live.context ?? m.context,
      output: live.output ?? m.output,
      image: live.image ?? m.image,
      efforts: live.efforts ?? m.efforts,
    }
  })
}
