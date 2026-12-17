// catalog / credentials 纯函数单测（不发网络请求）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { FALLBACK_MODELS, catalogToProviderModels, jwtIdentity, SIGMA_CHAT_URL } from "../lib/catalog.mjs"
import { parsePastedJwt, looksLikeJwt, resolveJwt } from "../lib/credentials.mjs"
import { photonToUsage } from "../lib/quota.mjs"
import { headersFor, executionPayload, newTraceparent, toUpstreamBody, translateStreamLine, translateFullResponse, describeUpstreamError, DONE } from "../lib/upstream.mjs"

// ---- 构造测试用 JWT（形状合法，签名随便）----
function makeJwt(payload) {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const header = b64u({ alg: "RS256", typ: "JWT" })
  const body = b64u(payload)
  return `${header}.${body}.${"A".repeat(64)}`
}

const FUTURE = Math.floor(Date.now() / 1000) + 86400
const PAST = Math.floor(Date.now() / 1000) - 3600
const goodJwt = makeJwt({ exp: FUTURE, identity: { userId: 1234567, orgId: 7654321, env: "prod" } })
const expiredJwt = makeJwt({ exp: PAST, identity: { userId: 1, env: "prod" } })

// ---- catalog ----
test("FALLBACK_MODELS 覆盖桌面端目录的可见模型", () => {
  const ids = FALLBACK_MODELS.map((m) => m.id)
  for (const want of ["dspro-high", "dsflash-high", "glm-5.3f", "glm-5.4", "kimi-k3", "kimi-k3.1-pro", "qwen4-max"]) {
    assert.ok(ids.includes(want), `缺少 ${want}`)
  }
})

test("catalogToProviderModels 每条模型重指 api.id 到 sigma 端点", () => {
  const cat = catalogToProviderModels(FALLBACK_MODELS)
  for (const [id, m] of Object.entries(cat)) {
    assert.equal(m.id, id)
    assert.equal(m.api.id, id)
    assert.equal(m.api.url, SIGMA_CHAT_URL)
    assert.ok(m.limit.context >= 1_000_000, `${id} 上下文应 >= 1M`)
  }
})

// magpie 把 cost 读作 USD/百万 token 的真实单价——光子倍率不是单价，绝不能
// 塞进 cost（registry 审查实锤，0.2.2 起 cost 置 0；倍率走目录 description）。
test("cost 不填单价（倍率≠USD 价，magpie 会当真钱展示）", () => {
  const cat = catalogToProviderModels(FALLBACK_MODELS)
  for (const [id, m] of Object.entries(cat)) {
    assert.ok(!m.cost, `${id} 不应带 cost 字段`)
  }
})

test("kimi 系模型带图（实时目录实锤）", () => {
  const cat = catalogToProviderModels(FALLBACK_MODELS)
  assert.equal(cat["kimi-k3"].attachment, true)
  assert.equal(cat["kimi-k3.1-pro"].attachment, true)
})

test("qwen4-max 带图，且实时推理档位映射为 variants", () => {
  const cat = catalogToProviderModels(FALLBACK_MODELS)
  assert.equal(cat["qwen4-max"].attachment, true)
  assert.deepEqual(cat["qwen4-max"].modalities.input, ["text", "image"])
  for (const [id, m] of Object.entries(cat)) {
    assert.equal(m.reasoning, true, `${id} 应启用推理`)
    assert.deepEqual(Object.keys(m.variants), ["low", "high", "max"], `${id} 应暴露三档推理`)
    assert.deepEqual(m.variants.high, { reasoningEffort: "high" })
  }
})

test("用户自定义 variants 优先于内置档位", () => {
  const cat = catalogToProviderModels(FALLBACK_MODELS, {
    "dspro-high": { variants: { low: { reasoningEffort: "low" } } },
  })
  assert.deepEqual(Object.keys(cat["dspro-high"].variants), ["low"])
  assert.deepEqual(Object.keys(cat["dsflash-high"].variants), ["low", "high", "max"])
})

test("mergeCatalog 用实时倍率/上下文/图片校准静态表", async () => {
  const { mergeCatalog } = await import("../lib/catalog.mjs")
  const live = new Map([
    ["dsflash-high", { context: 1_000_000, output: 384_000, multiplier: 0.15, image: false, efforts: ["low", "high"] }],
    ["kimi-k3", { context: 1_100_000, output: 128_000, multiplier: 2, image: true }],
  ])
  const merged = mergeCatalog(live)
  const flash = merged.find((m) => m.id === "dsflash-high")
  assert.equal(flash.multiplier, 0.15) // 实时倍率覆盖静态
  assert.deepEqual(flash.efforts, ["low", "high"])
  const kimi = merged.find((m) => m.id === "kimi-k3")
  assert.equal(kimi.context, 1_100_000)
  // 实时目录里没有的模型原样保留
  const dspro = merged.find((m) => m.id === "dspro-high")
  assert.equal(dspro.multiplier, 0.5)
})

test("fetchModelCatalog 缓存命中不发请求", async () => {
  const { fetchModelCatalog, clearMultiplierCache } = await import("../lib/catalog.mjs")
  clearMultiplierCache()
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push(url)
    return {
      status: 200,
      ok: true,
      json: async () => ({ data: [
        { id: "dsflash-high", context_window: 1_000_000, max_output_tokens: 384_000,
          input: ["text"], presentation: { visible: true, usageMultiplier: 0.11 } },
        { id: "hidden-model", presentation: { visible: false, usageMultiplier: 9 } },
      ] }),
    }
  }
  const origFetch = globalThis.fetch
  globalThis.fetch = fakeFetch
  try {
    const r1 = await fetchModelCatalog("jwt", { cache: new Map() })
    assert.equal(r1.ok, true)
    assert.equal(r1.byId.size, 1) // 隐藏模型不进表
    assert.equal(r1.byId.get("dsflash-high").multiplier, 0.11)
    // TTL 内命中缓存（注入同一个 cache map）
    const shared = new Map()
    await fetchModelCatalog("jwt", { cache: shared })
    const n = calls.length
    await fetchModelCatalog("jwt", { cache: shared })
    assert.equal(calls.length, n) // 没有新请求
  } finally {
    globalThis.fetch = origFetch
  }
})

test("catalogToProviderModels 图像模型带 modalities", () => {
  const cat = catalogToProviderModels(FALLBACK_MODELS)
  assert.deepEqual(cat["glm-5.3f"].modalities.input, ["text", "image"])
  assert.equal(cat["dsflash-high"].modalities, undefined)
})

test("catalogToProviderModels 保留 base 展开的用户配置", () => {
  const base = { "dspro-high": { name: "我的名字" } }
  const cat = catalogToProviderModels(FALLBACK_MODELS, base)
  assert.equal(cat["dspro-high"].name, "我的名字")
  assert.equal(cat["dsflash-high"].name, "DeepSeek V4.1 Flash")
})

// ---- 每日任务：真实 claimTask 签名（registry 审查实锤：参数错位会把 taskKey
// 传进 JWT 槽，请求变成 Cookie: 匿名 + {"taskKey":{}}）----
test("runDailyCheckin 默认 claim 以 (jwt, taskKey, opts) 调 claimTask——fetch stub 断言 Cookie 与 body", async () => {
  const { runDailyCheckin } = await import("../lib/daily-task.mjs")
  const calls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    if (String(url).includes("/claim")) {
      return { ok: true, status: 200, json: async () => ({ code: 0 }) }
    }
    // tasks 列表：一个未领取任务（claim 后不重拉列表，status 翻转只影响下次签到）
    if (String(url).includes("/tasks")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            taskDate: "2026-12-16",
            list: [{ id: 1, taskKey: "bohrium_science_space_web", publisher: "bohrium-user-community", titleZh: "Web 端", status: -1, rewardAmount: 500 }],
          },
        }),
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  try {
    const r = await runDailyCheckin(goodJwt)
    assert.equal(r.outcome, "claimed")
    // 关键断言：claim 请求的 Cookie 里是真 JWT，body 里 taskKey 是任务键
    const claim = calls.find((c) => String(c.init?.body || "").includes("taskKey"))
    assert.ok(claim, "应发出 claim 请求")
    assert.ok(claim.init.headers.Cookie.includes(`brmToken=${goodJwt}`), `Cookie 应带真 JWT，实际：${claim.init.headers.Cookie.slice(0, 80)}`)
    const body = JSON.parse(claim.init.body)
    assert.equal(body.taskKey, "bohrium_science_space_web")
    assert.equal(body.publisher, "bohrium-user-community")
    // 红线：除 tasks 列表和 claim 外不应有其他请求（无事件上报/轮询）
    const urls = new Set(calls.map((c) => c.url.split("?")[0]))
    assert.ok([...urls].every((u) => u.endsWith("/api/plaza/tasks") || u.endsWith("/api/plaza/tasks/claim")), `意外请求：${[...urls].join(", ")}`)
  } finally {
    globalThis.fetch = origFetch
  }
})

// ---- jwtIdentity ----
test("jwtIdentity 抽取 userId/exp，过期判定正确", () => {
  const id = jwtIdentity(goodJwt)
  assert.equal(id.userId, 1234567)
  assert.equal(id.expired, false)
  const ex = jwtIdentity(expiredJwt)
  assert.equal(ex.expired, true)
  assert.equal(jwtIdentity("not-a-jwt"), null)
  assert.equal(jwtIdentity(""), null)
})

// ---- parsePastedJwt ----
test("parsePastedJwt 接受裸 JWT", () => {
  assert.equal(parsePastedJwt(goodJwt), goodJwt)
  assert.equal(parsePastedJwt(`  ${goodJwt}  `), goodJwt)
})

test("parsePastedJwt 从 cookie 对和整行 Cookie 头抠 brmToken", () => {
  assert.equal(parsePastedJwt(`brmToken=${goodJwt}`), goodJwt)
  assert.equal(parsePastedJwt(`acw_tc=abc; brmToken=${goodJwt}; sso-brmToken=x; other=1`), goodJwt)
  // 只有 sso-brmToken 也可
  assert.equal(parsePastedJwt(`sso-brmToken=${goodJwt}`), goodJwt)
  // brmToken 优先于 sso
  assert.equal(parsePastedJwt(`sso-brmToken=${expiredJwt}; brmToken=${goodJwt}`), goodJwt)
  // DevTools 复制整行常带 "Cookie: " 前缀 / 只有 brmToken：也要能解析
  assert.equal(parsePastedJwt(`Cookie: brmToken=${goodJwt}`), goodJwt)
  assert.equal(parsePastedJwt(`cookie: brmToken=${goodJwt}; other=1`), goodJwt)
  assert.equal(parsePastedJwt(`"brmToken=${goodJwt}"`), goodJwt)
  assert.equal(parsePastedJwt(`brmToken: ${goodJwt}`), goodJwt)
})

test("parsePastedJwt 拒绝非 JWT 形状", () => {
  assert.equal(parsePastedJwt("hello"), null)
  assert.equal(parsePastedJwt("brmToken=abc.def"), null)
  assert.equal(parsePastedJwt(""), null)
  assert.equal(parsePastedJwt(null), null)
})

test("looksLikeJwt 形状判定", () => {
  assert.equal(looksLikeJwt(goodJwt), true)
  assert.equal(looksLikeJwt("a.b.c"), false)
})

// ---- resolveJwt（不含桌面端路径——目录不存在时回落失败）----
test("resolveJwt 粘贴优先、过期报错", () => {
  const r1 = resolveJwt(goodJwt)
  assert.equal(r1.ok, true)
  assert.equal(r1.source, "paste")
  const r2 = resolveJwt(expiredJwt)
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, "expired")
})

// ---- photonToUsage ----
test("photonToUsage 合成月度池+赠送池窗口", () => {
  const u = photonToUsage({ quotaTotal: 4000, quotaAvailable: 3800, extraTotal: 11999 })
  assert.equal(u.windows.length, 1)
  const w = u.windows[0]
  assert.ok(w.display.includes("15999"))
  assert.ok(w.display.includes("光子"))
  assert.equal(w.limit, 15999)
  assert.equal(w.amount, 15799) // 3800 + 11999
  assert.ok(Math.abs(w.used - (200 / 15999) * 100) < 0.1)
})

test("photonToUsage 零额度给空窗口", () => {
  const u = photonToUsage({ quotaTotal: 0, quotaAvailable: 0, extraTotal: 0 })
  assert.deepEqual(u.windows, [])
})

// ---- upstream ----
test("headersFor 生成桌面端 Sigma 执行上下文头，且每次请求唯一", () => {
  const h1 = headersFor(goodJwt, { stream: true })
  assert.equal(h1.Authorization, `Bearer ${goodJwt}`)
  assert.equal(h1["x-scix-runtime"], "scix_local")
  assert.equal(h1["X-Bohrium-Platform"], undefined)
  assert.equal(h1["User-Agent"], undefined)
  assert.equal(h1.Accept, "text/event-stream")
  assert.match(h1.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  const p1 = JSON.parse(Buffer.from(h1["x-scix-execution"], "base64url").toString("utf8"))
  assert.equal(p1.version, 1)
  assert.equal(p1.scenario, "local_agent")
  assert.equal(p1.purpose, "agent")
  assert.equal(p1.question, "")
  assert.equal(p1.visibility, "internal")
  assert.equal(p1.rootSessionId, p1.sessionId)
  assert.equal(p1.rootRunId, p1.runId)
  assert.match(p1.storeId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.ok(Date.parse(p1.sessionCreatedAt) > 0)

  const h2 = headersFor(goodJwt, { stream: false })
  assert.equal(h2.Accept, "application/json")
  const p2 = JSON.parse(Buffer.from(h2["x-scix-execution"], "base64url").toString("utf8"))
  assert.equal(p2.storeId, p1.storeId, "同一账号 storeId 应稳定")
  assert.notEqual(p2.callId, p1.callId, "callId 是幂等键，每次请求必须不同")
  assert.notEqual(p2.sessionId, p1.sessionId)
  assert.notEqual(p2.runId, p1.runId)
  assert.notEqual(h2.traceparent, h1.traceparent)
})

test("executionPayload 使用注入的会话/运行标识并可解析", () => {
  const fixed = "11111111-1111-4111-8111-111111111111"
  const p = executionPayload(goodJwt, {
    now: new Date("2026-12-16T10:00:00.000Z"),
    sessionId: fixed,
    runId: "22222222-2222-4222-8222-222222222222",
  })
  assert.equal(p.sessionId, fixed)
  assert.equal(p.rootSessionId, fixed)
  assert.equal(p.sessionCreatedAt, "2026-12-16T10:00:00.000Z")
  assert.match(newTraceparent(), /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-01$/)
})

test("toUpstreamBody 剥 magpie 私有字段", () => {
  const out = toUpstreamBody({ model: "dsflash-high", messages: [], model_format: "x" })
  assert.equal(out.model_format, undefined)
  assert.equal(out.model, "dsflash-high")
})

test("translateStreamLine reasoning_content 双写 reasoning", () => {
  const line = 'data: {"choices":[{"index":0,"delta":{"reasoning_content":"思"},"finish_reason":null}],"model":"dsflash-high"}'
  const out = translateStreamLine(line)
  assert.ok(out.out.includes('"reasoning":"思"'))
  assert.ok(out.out.includes('"reasoning_content":"思"'))
  assert.equal(out.done, undefined)
})

test("translateStreamLine 透传普通 content 与 DONE", () => {
  const line = 'data: {"choices":[{"index":0,"delta":{"content":"好"},"finish_reason":null}]}'
  const out = translateStreamLine(line)
  assert.ok(out.out.startsWith("data: "))
  assert.ok(!out.out.includes('"reasoning"'))
  const done = translateStreamLine("data: [DONE]")
  assert.equal(done.out, DONE + "\n")
  assert.equal(done.done, true) // 包装器据此刻断：上游已发 [DONE]，不再补
  assert.equal(translateStreamLine(": heartbeat").out, null)
})

test("translateFullResponse 非流式 reasoning 双写", () => {
  const obj = { choices: [{ message: { content: "ok", reasoning_content: "想" } }] }
  const out = JSON.parse(translateFullResponse(obj))
  assert.equal(out.choices[0].message.reasoning, "想")
  assert.equal(out.choices[0].message.reasoning_content, "想")
})

test("describeUpstreamError 归一化 401/429", () => {
  const e401 = describeUpstreamError(401, '{"code":401,"error":{"message":"unauthenticated"}}')
  assert.ok(e401.includes("无效或过期"))
  const e429 = describeUpstreamError(429, '{"allowed":false,"reason":"model_not_allowed","detail":"Model x is not available"}')
  assert.ok(e429.includes("429"))
  const garbage = describeUpstreamError(500, "<html>oops")
  assert.ok(garbage.includes("500"))
})

test("describeUpstreamError 对普通 400 透传上游错误信息", () => {
  const msg = describeUpstreamError(
    400,
    '{"error":{"message":"invalid request: bad parameter"}}',
  )
  assert.ok(msg.includes("上游 HTTP 400"))
  assert.ok(msg.includes("bad parameter"))
})

// ---- SSE 流包装器（双 DONE 回归：registry 审查实锤）----
function sseStreamFrom(lines) {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(l))
      c.close()
    },
  })
}

async function collectStream(stream) {
  const text = await new Response(stream).text()
  return text
}

test("translateSseStream 上游带 [DONE] 时只发一个 DONE", async () => {
  const { _internal } = await import("../index.mjs")
  const upstream = sseStreamFrom([
    'data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}\n\n',
    "data: [DONE]\n\n",
  ])
  const text = await collectStream(_internal.translateSseStream(upstream))
  const n = (text.match(/data: \[DONE\]/g) || []).length
  assert.equal(n, 1, `应只有 1 个 [DONE]，实际 ${n}：${JSON.stringify(text)}`)
})

test("translateSseStream 上游断流未发 [DONE] 时补发一个", async () => {
  const { _internal } = await import("../index.mjs")
  const upstream = sseStreamFrom([
    'data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}\n\n',
  ])
  const text = await collectStream(_internal.translateSseStream(upstream))
  const n = (text.match(/data: \[DONE\]/g) || []).length
  assert.equal(n, 1, `应补发恰好 1 个 [DONE]，实际 ${n}`)
})

test("translateSseStream [DONE] 后残留行不重复发 DONE", async () => {
  const { _internal } = await import("../index.mjs")
  // 上游把 [DONE] 和残行放在同一 chunk、或 DONE 后还有空行——都只算一次
  const upstream = sseStreamFrom(["data: [DONE]\n\n", "\n"])
  const text = await collectStream(_internal.translateSseStream(upstream))
  assert.equal((text.match(/data: \[DONE\]/g) || []).length, 1)
})

// ---- macOS 中文数据目录（issue #2 实锤：国内版 App 数据目录是中文名）----
test("SCIX_DATA_DIRS 含 macOS 中文名候选（国内版桌面端）", async () => {
  const { SCIX_DATA_DIRS } = await import("../lib/credentials.mjs")
  assert.ok(SCIX_DATA_DIRS.some((d) => d.endsWith("玻尔·科学空间")), `应有中文名候选：${SCIX_DATA_DIRS.join(", ")}`)
  assert.ok(SCIX_DATA_DIRS.some((d) => d.endsWith("com.bohrium.scix")))
})
