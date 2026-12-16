// magpie-bohr —— 玻尔·科学空间（Bohrium SciX / SciMaster）模型接入 magpie 的供应商插件。
//
// 玻尔桌面端（scix.exe）的 agent 主链路：brain sidecar → 本地回环网关（Responses 协议）
// → Sigma LLM 网关（云端）。Sigma 对外的 LLM 端点接受普通用户 JWT 鉴权，请求体就是
// 标准 OpenAI chat completions（2026-12-15 真机复刻 200，dsflash-high/kimi-k3.1-pro 实测）：
//   POST https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2
//   Authorization: Bearer <brmToken JWT>      ← 桌面端登录态（180 天 JWT），不是 AccessKey
//   X-Bohrium-Platform: web
// 模型 id 用桌面端目录的内部路由名（dspro-high / dsflash-high / glm-5.3f / kimi-k3 …）。
// 计费单位是「光子」（Bohrium 自有等效计算单位）；2026-12-15 实测 sigma 通道调用未扣
// 光子（直连无执行上下文），光子余额走 platform-gateway quota/info 查询（lib/quota.mjs）。
//
// 登录方式三种（auth.methods 多按钮）：
//   1. 桌面端自动读取 —— 本机装了玻尔·科学空间且已登录，直接从本地凭据抠 JWT（零操作）
//   2. 浏览器登录回流 —— 起本地说明页引导用户登录 bohrium.com 后回贴 Cookie（无桌面端时）
//   3. 粘贴 JWT —— 直接粘 brmToken / 整行 Cookie 头（兜底）
//
// magpie 契约：入口文件的每个导出函数都会被当成插件调用，辅助函数全部放 lib/
//   BohrPlugin() → 供应商 `bohr`

import { resolveJwt, parsePastedJwt, readDesktopJwt, looksLikeJwt } from "./lib/credentials.mjs"
import { FALLBACK_MODELS, catalogToProviderModels, fetchModelCatalog, mergeCatalog, jwtIdentity } from "./lib/catalog.mjs"
import { headersFor, upstreamUrl, toUpstreamBody, translateStreamLine, translateFullResponse, describeUpstreamError, DONE } from "./lib/upstream.mjs"
import { fetchPhotonBalance, photonToUsage } from "./lib/quota.mjs"
import { browserLoginFlow, verifyJwt, LOGIN_PAGE_URL } from "./lib/browser-login.mjs"
import { runDailyCheckin, DAILY_PAGE_URL } from "./lib/daily-task.mjs"

const PROVIDER = "bohr"

const DESKTOP_GUIDE =
  "将自动读取本机「玻尔·科学空间」桌面端（Windows / macOS）的登录态。" +
  "未安装桌面端？请先到 bohrium.com 下载安装并登录，或改用「浏览器登录」方式。"

const BROWSER_GUIDE =
  "正在打开本地说明页（127.0.0.1 临时端口）。请按页面指引：登录 bohrium.com → F12 复制 Cookie 请求头 → 回说明页粘贴提交。"

const PASTE_GUIDE =
  "粘贴 brmToken JWT（eyJ 开头），或浏览器 DevTools 里复制的整行 Cookie 请求头。\n" +
  "获取方法：登录 bohrium.com → F12 → Network → 任意请求 → Request Headers → Cookie 行。"

// SSE 流翻译管道：Sigma 的标准 OpenAI chunk 流逐行改写（reasoning_content 双写）。
// 上游发的 [DONE] 原样透传；只有上游没发 [DONE] 就断流时才补发一个（防双 DONE）。
function translateSseStream(stream) {
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let buf = ""
  let sawDone = false
  const reader = stream.getReader()
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        const nl = buf.indexOf("\n")
        if (nl >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "")
          buf = buf.slice(nl + 1)
          const { out, done } = translateStreamLine(line)
          if (done) sawDone = true
          if (out) controller.enqueue(enc.encode(out))
          continue
        }
        const { done, value } = await reader.read()
        if (done) {
          buf += dec.decode()
          if (buf.trim()) {
            const { out, done: isDone } = translateStreamLine(buf.replace(/\r$/, ""))
            if (isDone) sawDone = true
            if (out) controller.enqueue(enc.encode(out))
            buf = ""
          }
          if (!sawDone) controller.enqueue(enc.encode(DONE))
          controller.close()
          return
        }
        // TextDecoder stream:true —— 防 UTF-8 多字节字符被网络 chunk 切断（junie 0.1.8 教训）
        buf += dec.decode(value, { stream: true })
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

// magpie loader fetch：OpenAI chat completions 形状进 → Sigma 透传出。
async function sigmaFetch(jwt, req, init) {
  const body = JSON.parse(init?.body ?? "{}")
  const stream = body.stream === true
  const res = await fetch(upstreamUrl(), {
    method: "POST",
    headers: headersFor(jwt, { stream }),
    body: JSON.stringify(toUpstreamBody(body)),
    signal: init?.signal,
  })
  if (!res.ok) {
    // 非 2xx 原样交 magpie（429/5xx 故障转移、401 标账号）——错误消息换成可读的
    const text = await res.text().catch(() => "")
    const message = describeUpstreamError(res.status, text)
    return new Response(JSON.stringify({ error: { message, type: "upstream_error", code: res.status } }), {
      status: res.status,
      statusText: res.statusText,
      headers: { "content-type": "application/json" },
    })
  }
  const type = (res.headers.get("content-type") || "").toLowerCase()
  if (type.includes("text/event-stream") && res.body) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding") // fetch 已解码 body
    return new Response(translateSseStream(res.body), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
  const text = await res.text()
  let obj
  try {
    obj = JSON.parse(text)
  } catch {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(text, { status: res.status, headers })
  }
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding") // fetch 已解码 body
  return new Response(translateFullResponse(obj), { status: res.status, headers })
}

function makeBohr() {
  return {
    // 供应商与静态兜底模型。??= 以免覆盖用户在 plugins.json 里的同名配置。
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "Bohrium SciX",
        npm: "@ai-sdk/openai-compatible",
        // 不给 api 兜底 URL：Sigma 的 /models 需要 tag 参数且要鉴权，宿主按 OpenAI
        // 兼容约定自动拉 <api>/models 必 401/400，会在 provider 页写 listError
        // ("couldn't get its vendor's list"，GUI 显示报错）。真实请求全部在
        // loader.fetch 里定型（baseURL 由 loader 给），目录由 provider.models 钩子给。
        models: catalogToProviderModels(FALLBACK_MODELS),
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 1, // 上游按账号限流（免费档并发未知），保守单并发
      methods: [
        {
          // oauth 方式没有 key 输入框：桌面端读取本来就无需用户输入。
          // oauth 协议要求 url+callback：url 是说明页，callback 立即读本机凭据。
          type: "oauth",
          label: "玻尔桌面端（推荐，自动读取登录态）",
          async authorize(_inputs, { signal } = {}) {
            return {
              url: "https://www.bohrium.com/download",
              instructions: DESKTOP_GUIDE,
              method: "auto",
              async callback() {
                const found = readDesktopJwt()
                if (!found.ok) {
                  return {
                    type: "failed",
                    error:
                      found.reason === "not-installed"
                        ? "未找到玻尔·科学空间桌面端数据（Windows: %LOCALAPPDATA%\\com.bohrium.scix；macOS: ~/Library/Application Support/ 下 com.bohrium.scix 或「玻尔·科学空间」目录）。请安装并登录后重试，或改用「浏览器登录」方式"
                        : found.reason === "expired"
                          ? "桌面端的 brmToken 已过期，请打开桌面端重新登录后重试"
                          : found.reason === "not-signed-in"
                            ? "玻尔桌面端未登录，请先打开桌面端完成登录"
                            : `桌面端凭据读取失败：${found.reason}`,
                  }
                }
                // 验活性（integral 端点 200 + code:0）
                let live
                try {
                  live = await verifyJwt(found.jwt, { signal })
                } catch (err) {
                  return { type: "failed", error: `登录态验证失败：${err?.message ?? err}` }
                }
                if (!live.ok) {
                  return {
                    type: "failed",
                    error:
                      live.reason === "jwt-rejected"
                        ? "桌面端的 brmToken 被上游拒绝，请打开桌面端重新登录后重试"
                        : `登录态验证失败（${live.reason}）`,
                  }
                }
                // magpie 只在 oauth 结果带 refresh 字段时才落盘（0.1.2332 实锤）；
                // brmToken 无独立续期通道（桌面端自己刷新），两个槽位都填 JWT、expires: 0 禁续期。
                const id = jwtIdentity(found.jwt)
                return {
                  type: "success",
                  refresh: found.jwt,
                  access: found.jwt,
                  expires: 0,
                  accountId: id?.userId ? `bohr-${id.userId}` : undefined,
                  metadata: found.source === "paste" ? undefined : { source: found.source },
                }
              },
            }
          },
        },
        {
          // 浏览器登录回流：authorize 起本地说明页（两段式：先拿 url，callback 等 done）。
          type: "oauth",
          label: "浏览器登录 bohrium.com（无桌面端时用）",
          async authorize(_inputs, { signal } = {}) {
            let flow
            try {
              flow = await browserLoginFlow({ signal })
            } catch (err) {
              // listen 失败等启动期错误：rejectFlow 直接抛出
              return {
                type: "failed",
                error: `本地回调页启动失败（${err?.reason ?? err?.message ?? err}），请改用「粘贴 brmToken」方式`,
              }
            }
            return {
              url: flow.url,
              instructions: BROWSER_GUIDE,
              method: "manual",
              async callback() {
                const result = await flow.done
                if (!result.ok) {
                  const msg = {
                    timeout: "等待超时——请在 5 分钟内完成登录与提交",
                    aborted: "登录已取消",
                  }[result.reason] ?? `登录回流失败：${result.reason}`
                  return { type: "failed", error: msg }
                }
                const id = jwtIdentity(result.jwt)
                return {
                  type: "success",
                  refresh: result.jwt,
                  access: result.jwt,
                  expires: 0,
                  accountId: result.accountId || (id?.userId ? `bohr-${id.userId}` : undefined),
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "粘贴 brmToken / Cookie（兜底）",
          placeholder: "brmToken=eyJ…（或整行 Cookie 头）",
          // magpie 只会把 prompts 里声明过的字段放进 inputs。没有 prompts 时 authorize 收到的是空对象，
          // 粘贴登录必然报「没有找到 brmToken」（与粘贴的内容无关）。
          prompts: [
            {
              type: "text",
              key: "key",
              message: "粘贴 brmToken / Cookie（兜底）",
              placeholder: "brmToken=eyJ…（或整行 Cookie 头）",
            },
          ],
          async authorize(inputs = {}) {
            const jwt = parsePastedJwt(inputs?.key)
            if (!jwt) {
              return { type: "failed", error: "没有找到 brmToken——需要 eyJ 开头的 JWT 或整行 Cookie 头" }
            }
            const id = jwtIdentity(jwt)
            if (id?.expired) return { type: "failed", error: "这个 brmToken 已过期，请重新登录获取" }
            let live
            try {
              live = await verifyJwt(jwt)
            } catch (err) {
              return { type: "failed", error: `登录态验证失败：${err?.message ?? err}` }
            }
            if (!live.ok) return { type: "failed", error: `登录态被上游拒绝（${live.reason}）` }
            return {
              type: "success",
              key: jwt,
              accountId: id?.userId ? `bohr-${id.userId}` : undefined,
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const jwt = jwtOf(auth)
        if (!jwt) return {}
        return {
          baseURL: "https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm",
          apiKey: jwt, // 网关层透传值；真实鉴权在自定义 fetch 里
          async fetch(req, init) {
            const url = typeof req === "string" ? req : req?.url ?? ""
            if (!url.includes("/chat/completions")) {
              return new Response(
                JSON.stringify({ error: { message: `magpie-bohr: only /chat/completions is handled (got ${url})` } }),
                { status: 404, headers: { "content-type": "application/json" } },
              )
            }
            return sigmaFetch(jwt, req, init)
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const jwt = jwtOf(auth)
        if (!jwt) return { plan: "Bohrium SciX", error: "尚未登录", windows: [] }
        const id = jwtIdentity(jwt)
        if (id?.expired) return { plan: "Bohrium SciX", error: "brmToken 已过期，请重新登录", windows: [] }
        let q
        try {
          q = await fetchPhotonBalance(jwt)
        } catch (err) {
          return { plan: "Bohrium SciX", error: `光子余额查询失败：${err?.message ?? err}`, windows: [] }
        }
        if (!q.ok) {
          return {
            plan: "Bohrium SciX",
            error:
              q.reason === "jwt-rejected"
                ? "brmToken 无效（401）——请重新登录"
                : `光子余额查询失败（${q.reason}）`,
            windows: [],
          }
        }
        return photonToUsage(q.data, id)
      },

      // 每日任务（club.bohrium.com/#/daily）：领取全部可领任务，完成判定在
      // 服务端（产品端真实使用才翻转状态）——插件只 claim、不代报完成，
      // 如实汇报真实进度。
      async checkin(getAuth, { signal } = {}) {
        const auth = await getAuth()
        const jwt = jwtOf(auth)
        if (!jwt) return { outcome: "inactive", message: "尚未登录玻尔账号" }
        const id = jwtIdentity(jwt)
        if (id?.expired) return { outcome: "failed", message: "brmToken 已过期——请重新登录" }
        try {
          const result = await runDailyCheckin(jwt, {}, { signal })
          if (result.outcome === "claimed" || result.outcome === "done") {
            result.message += `；任务页：${DAILY_PAGE_URL}`
          }
          return result
        } catch (err) {
          return { outcome: "failed", message: `每日任务执行失败：${err?.message ?? err}` }
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(providerModels, { auth, signal } = {}) {
        // 目录 = 静态表（桌面端快照）⊕ 实时目录（Sigma models 端点的倍率/上下文/图片，
        // 10 分钟缓存）。实时拉不到（未登录/网络/上游变化）就用静态表——只有这时才带
        // fellBack 标记，magpie 会照常展示并提示目录不是实时值。
        const hostProvider = providerModels?.id === PROVIDER
        const defaults = hostProvider ? providerModels.models : providerModels
        const jwt = jwtOf(auth)
        let catalog = FALLBACK_MODELS
        let fellBack = true
        if (jwt && !jwtIdentity(jwt)?.expired) {
          try {
            const live = await fetchModelCatalog(jwt, { signal })
            if (live.ok) {
              catalog = mergeCatalog(live.byId)
              fellBack = false
            }
          } catch {
            // 静态表兜底
          }
        }
        const models = catalogToProviderModels(catalog, defaults)
        return fellBack ? { ...models, [Symbol.for("magpie.fellBack")]: true } : models
      },
    },
  }
}

// auth 记录取 JWT（api 方法存 key、oauth 方法存 access/refresh）。
function jwtOf(auth) {
  if (!auth) return ""
  if (auth.type === "api") {
    const k = auth.key ?? ""
    return looksLikeJwt(k) ? k : parsePastedJwt(k) || ""
  }
  if (auth.type === "oauth") {
    const a = auth.access ?? auth.refresh ?? ""
    return looksLikeJwt(a) ? a : parsePastedJwt(a) || ""
  }
  return ""
}

export const BohrPlugin = async function bohrPlugin() {
  return makeBohr()
}

export const _internal = { jwtOf, translateSseStream, sigmaFetch }
