// 上游协议层 —— Sigma LLM 网关（证据：scix.log "SCIX LLM request model=dsflash-high
// upstream=https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=shrimp-brain-v2"）。
// 2026-12-16 按桌面端 Sigma 协议真机 200 验证：Authorization: Bearer brmToken +
// x-scix-runtime: scix_local + x-scix-execution: base64url(JSON) + traceparent。
// x-scix-execution 是客户端本地生成的无签名 JSON 信封（桌面端不依赖本地 Brain 服务）：
// version=1、scenario=local_agent、storeId（按账号稳定 UUID）、每次请求新的
// rootSessionId/sessionId/callId/rootRunId/runId、purpose=agent、question=""。
// 注意：callId 是上游幂等键，同一值复用会 409 duplicate_request，必须每次新生成。
//
// magpie 网关用 @ai-sdk/openai-compatible 发 OpenAI chat completions 形状进来；
// Sigma 上游同为 chat completions 协议，请求体基本透传，差异点：
//   - reasoning_content：上游把思考放 message.reasoning_content（OpenAI 无此字段），
//     magpie 侧读 choices[].message.reasoning / delta.reasoning_content 兼容口径，
//     流式增量统一改写为 delta.reasoning（magpie 认 reasoning 键）+ 保留原字段。
//   - reasoning_effort：上游认 efforts low/medium/high（catalog reasoning_efforts）。
//   - [DONE]：上游流以 data: [DONE] 结束，translateStreamLine 透传该行即一次 DONE；
//     流包装器（index.mjs translateSseStream）只在"上游没发 [DONE] 就断流"时补发——
//     发两次会让部分客户端把补发当作新会话的开端（registry 审查实锤）。
// 本文件是协议唯一真相点；改协议只改这里 + 同步 test/。

import crypto from "node:crypto"
import { SIGMA_CHAT_URL, jwtIdentity } from "./catalog.mjs"

// 把 SHA-256 截成 RFC 4122 UUID（v5 变体位），用于按账号派生稳定 storeId。
function deterministicUuid(seed) {
  const bytes = crypto.createHash("sha256").update(seed).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function newTraceparent() {
  const traceId = crypto.randomBytes(16)
  const spanId = crypto.randomBytes(8)
  if (traceId.every((b) => b === 0)) traceId[0] = 1
  if (spanId.every((b) => b === 0)) spanId[0] = 1
  return `00-${traceId.toString("hex")}-${spanId.toString("hex")}-01`
}

// 桌面端协议里的本地执行上下文信封：无签名，但必须字段齐全且每个请求唯一。
export function executionPayload(jwt, { now = new Date(), sessionId = crypto.randomUUID(), runId = crypto.randomUUID() } = {}) {
  const accountKey = jwtIdentity(jwt)?.userId || jwt || ""
  return {
    version: 1,
    scenario: "local_agent",
    storeId: deterministicUuid(`bohrium-store:${accountKey}`),
    rootSessionId: sessionId,
    sessionId,
    callId: crypto.randomUUID(),
    purpose: "agent",
    recoveryAttempt: 0,
    rootRunId: runId,
    runId,
    visibility: "internal",
    sessionCreatedAt: new Date(now).toISOString(),
    question: "",
  }
}

export function buildExecutionHeader(jwt, opts) {
  return Buffer.from(JSON.stringify(executionPayload(jwt, opts)), "utf8").toString("base64url")
}

export function headersFor(jwt, { stream = true } = {}) {
  return {
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
    Authorization: "Bearer " + jwt,
    traceparent: newTraceparent(),
    "x-scix-execution": buildExecutionHeader(jwt),
    "x-scix-runtime": "scix_local",
  }
}

export function upstreamUrl() {
  return SIGMA_CHAT_URL
}

// magpie 进来的 OpenAI 请求体 → Sigma 请求体。当前=透传（同名协议），
// 只剥 magpie 私有扩展字段防上游 400。
export function toUpstreamBody(req) {
  const body = { ...req }
  delete body.model_format
  // reasoning_effort 透传（catalog 里三档 low/high/max；ds 系认 low/high/max，
  // medium 不在清单——上游对不认识的值会 400，交给调用方 model spec 限定）。
  return body
}

export const sseData = (obj) => "data: " + JSON.stringify(obj) + "\n\n"
export const DONE = "data: [DONE]\n\n"
// 上游 [DONE] 行的原始形状（不含补行的 \n）。包装器用它判断"上游自己发过 [DONE]"，
// 避免流结束再补一个造成双 DONE。
export const DONE_LINE = "data: [DONE]"

// SSE 逐行翻译：Sigma 是标准 OpenAI chunk 流，只需要 reasoning_content → reasoning
// 双写（magpie 读顶层 reasoning；其它原样透传）。
// @returns {string|null} out；done=true 表示该行是上游的 [DONE]（已透传，包装器不再补）。
export function translateStreamLine(line) {
  if (!line.startsWith("data:")) return { out: null }
  const data = line.slice(5).trim()
  if (!data) return { out: null }
  if (data === "[DONE]") return { out: DONE + "\n", done: true }
  let obj
  try {
    obj = JSON.parse(data)
  } catch {
    return { out: null }
  }
  const delta = obj.choices?.[0]?.delta
  if (delta && typeof delta.reasoning_content === "string" && delta.reasoning_content) {
    delta.reasoning = delta.reasoning_content
  }
  return { out: sseData(obj) }
}

// 非流式响应翻译：message.reasoning_content → 双写 message.reasoning。
export function translateFullResponse(obj) {
  const msg = obj?.choices?.[0]?.message
  if (msg && typeof msg.reasoning_content === "string" && msg.reasoning_content) {
    msg.reasoning = msg.reasoning_content
  }
  return JSON.stringify(obj)
}

// 错误体归类：Sigma 的 401 {"code":401,"error":{"message":"unauthenticated"}}、
// 429 光子不足等 → 归一化错误消息供 magpie 判定（401 标账号、429 限流）。
export function describeUpstreamError(status, bodyText) {
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return `上游 HTTP ${status}: ${(bodyText || "").slice(0, 200)}`
  }
  const msg =
    body?.error?.message ||
    body?.error_message ||
    body?.message ||
    body?.detail ||
    JSON.stringify(body).slice(0, 200)
  if (status === 401) return `brmToken 无效或过期（401 ${msg}）——请重新登录`
  if (status === 403) return `上游拒绝（403 ${msg}）——可能触发风控，稍后再试`
  if (status === 429) return `额度或限流（429 ${msg}）——查看光子余额或稍后再试`
  return `上游 HTTP ${status}: ${msg}`
}

export const _internal = {}
