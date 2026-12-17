// 插件形状 + SSE 翻译管道单测（不发网络请求）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { BohrPlugin, _internal } from "../index.mjs"
import { FALLBACK_MODELS, clearMultiplierCache } from "../lib/catalog.mjs"

function enc(s) {
  return new TextEncoder().encode(s)
}

test("BohrPlugin 返回 hooks：config/auth/provider", async () => {
  const plugin = await BohrPlugin()
  assert.ok(plugin.config)
  assert.ok(plugin.auth)
  assert.ok(plugin.provider)
  assert.equal(plugin.auth.provider, "bohr")
  // 两种登录方式（桌面端自动读取 + 粘贴 brmToken/Cookie；浏览器登录后也是粘贴 Cookie，
  // 不再单独做一个同名 oauth 方法）
  assert.equal(plugin.auth.methods.length, 2)
  const labels = plugin.auth.methods.map((m) => m.label).join("|")
  assert.ok(labels.includes("桌面端"))
  assert.ok(labels.includes("粘贴"))
})

test("config 不覆盖已有 provider 配置", async () => {
  const plugin = await BohrPlugin()
  const cfg = { provider: { bohr: { name: "自定义" } } }
  await plugin.config(cfg)
  assert.equal(cfg.provider.bohr.name, "自定义")
  const cfg2 = {}
  await plugin.config(cfg2)
  assert.equal(cfg2.provider.bohr.name, "Bohrium SciX")
})

test("provider.models 无可用实时目录时走内置表并带 fellBack 标记", async () => {
  const plugin = await BohrPlugin()
  const models = await plugin.provider.models({ id: "bohr", models: {} }, { auth: null })
  assert.ok(models[Symbol.for("magpie.fellBack")])
  assert.equal(Object.keys(models).length, FALLBACK_MODELS.length)
  // 用户改过名的 base 配置会被保留
  const models2 = await plugin.provider.models({ id: "bohr", models: { "dspro-high": { name: "改名" } } }, {})
  assert.equal(models2["dspro-high"].name, "改名")
})

test("provider.models 实时目录成功时不带 fellBack，并采用实时推理档位", async () => {
  const plugin = await BohrPlugin()
  const jwt = "eyJ" + Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url") + "." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 999 })).toString("base64url") + "." + "A".repeat(64)
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        data: [
          {
            id: "qwen4-max",
            context_window: 1_000_000,
            max_output_tokens: 262_144,
            input: ["text", "image"],
            reasoning_efforts: ["low", "high"],
            presentation: { visible: true, usageMultiplier: 1.26 },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  try {
    clearMultiplierCache()
    const models = await plugin.provider.models({ id: "bohr", models: {} }, { auth: { type: "api", key: jwt } })
    assert.equal(models[Symbol.for("magpie.fellBack")], undefined)
    assert.deepEqual(Object.keys(models["qwen4-max"].variants), ["low", "high"])
    assert.equal(models["qwen4-max"].attachment, true)
  } finally {
    globalThis.fetch = oldFetch
    clearMultiplierCache()
  }
})

test("sigmaFetch 非流式响应移除 fetch 已解码的 content-encoding", async () => {
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    })
  try {
    const res = await _internal.sigmaFetch("jwt", { body: JSON.stringify({ model: "glm-5.4", messages: [] }) })
    assert.equal(res.headers.get("content-encoding"), null)
    assert.equal((await res.json()).choices[0].message.content, "ok")
  } finally {
    globalThis.fetch = oldFetch
  }
})

test("jwtOf 从三种 auth 形状取 JWT", () => {
  const { jwtOf } = _internal
  const jwt = makeJwt()
  function makeJwt() {
    return "eyJ" + Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url") + "." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 999 })).toString("base64url") + "." + "A".repeat(64)
  }
  assert.equal(jwtOf({ type: "api", key: jwt }), jwt)
  assert.equal(jwtOf({ type: "oauth", access: jwt, refresh: jwt }), jwt)
  assert.equal(jwtOf({ type: "oauth", access: `brmToken=${jwt}` }), jwt)
  assert.equal(jwtOf(null), "")
  assert.equal(jwtOf({ type: "api", key: "garbage" }), "")
})

test("translateSseStream 逐行翻译并保序输出 reasoning 双写 + DONE", async () => {
  const { translateSseStream } = _internal
  const lines = [
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"思考A"}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{"content":"答案"}}]}',
    "data: [DONE]",
    "",
  ].join("\n")
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc(lines))
      c.close()
    },
  })
  const out = []
  const reader = translateSseStream(stream).getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(new TextDecoder().decode(value))
  }
  const all = out.join("")
  assert.ok(all.includes('"reasoning":"思考A"'))
  assert.ok(all.includes('"reasoning_content":"思考A"'))
  assert.ok(all.includes('"content":"答案"'))
  assert.ok(all.trimEnd().endsWith("data: [DONE]"))
})

test("translateSseStream 处理跨 chunk 截断（UTF-8 多字节 + 行切分）", async () => {
  const { translateSseStream } = _internal
  const line1 = 'data: {"choices":[{"index":0,"delta":{"content":"量子纠缠是'
  const tail = '一种物理现象"}}]}\n\ndata: [DONE]\n\n'
  const bytes = enc(line1)
  // 在 UTF-8 多字节字符中间切断
  const splitAt = bytes.length - 2
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(bytes.subarray(0, splitAt))
      c.enqueue(Buffer.concat([bytes.subarray(splitAt), enc(tail)]))
      c.close()
    },
  })
  const out = []
  const reader = translateSseStream(stream).getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(new TextDecoder().decode(value))
  }
  const all = out.join("")
  assert.ok(all.includes("量子纠缠是一种物理现象"))
  assert.ok(all.includes("[DONE]"))
})

test("粘贴登录方式声明 prompts.key（宿主只把声明过的字段放进 inputs）", async () => {
  const plugin = await BohrPlugin()
  const paste = plugin.auth.methods.find((m) => m.type === "api")
  assert.ok(Array.isArray(paste.prompts), "api 登录方式必须声明 prompts，否则 authorize 收到空 inputs")
  assert.ok(paste.prompts.some((p) => p.key === "key" && p.type === "text"))
  assert.equal(paste.keyless, true, "keyless：prompts 回答完就登录，不要 host 再弹空 key 框（会报 enter the key）")
})

test("粘贴登录：空 inputs / 非 JWT 都在联网前失败", async () => {
  const plugin = await BohrPlugin()
  const paste = plugin.auth.methods.find((m) => m.type === "api")
  for (const inputs of [{}, undefined, { key: "" }, { key: "garbage" }]) {
    const r = await paste.authorize(inputs)
    assert.equal(r.type, "failed")
    assert.ok(r.error.includes("没有找到 brmToken"))
  }
})
