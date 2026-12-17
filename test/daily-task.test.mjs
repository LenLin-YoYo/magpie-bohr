// 每日任务客户端单测（注入 list/claim，不发网络请求）。
// 红线（registry 审查实锤）：checkin 只发 GET /api/plaza/tasks 和
// POST /api/plaza/tasks/claim 两种请求——不代报完成、不伪造活跃事件。
import { test } from "node:test"
import assert from "node:assert/strict"
import { runDailyCheckin, TASKS_URL, CLAIM_URL } from "../lib/daily-task.mjs"

const TASKS = {
  taskDate: "2026-12-16",
  list: [
    { id: 1, taskKey: "bohrium_science_space_web", publisher: "bohrium-user-community", titleZh: "Web 端", status: -1, rewardAmount: 500 },
    { id: 2, taskKey: "bohrium_science_space_client", publisher: "bohrium-user-community", titleZh: "客户端", status: -1, rewardAmount: 2000 },
    { id: 3, taskKey: "bohrium_literature_reading", publisher: "bohrium-user-community", titleZh: "文献阅读", status: -1, rewardAmount: 1000 },
    { id: 4, taskKey: "bohrium_academic_writing", publisher: "bohrium-user-community", titleZh: "学术写作", status: -1, rewardAmount: 1000 },
  ],
}

// claim 签名与真实 claimTask 一致：(jwt, taskKey, opts)。
function makeHarness() {
  const state = { list: structuredClone(TASKS) }
  const calls = { claim: [] }
  const deps = {
    list: async () => ({ ok: true, data: structuredClone(state.list) }),
    claim: async (_jwt, taskKey, opts) => {
      calls.claim.push({ taskKey, opts })
      const t = state.list.list.find((x) => x.taskKey === taskKey)
      if (t && t.status === -1) t.status = 0
      return { ok: true }
    },
  }
  return { deps, calls, state }
}

test("领全部可领任务，claimed 分支不报 credit（奖励在完成后入账）", async () => {
  const h = makeHarness()
  const r = await runDailyCheckin("jwt", h.deps)
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, undefined, "claimed 分支不应报 credit")
  assert.deepEqual(h.calls.claim.map((c) => c.taskKey).sort(), [
    "bohrium_academic_writing",
    "bohrium_literature_reading",
    "bohrium_science_space_client",
    "bohrium_science_space_web",
  ])
  assert.ok(r.message.includes("4/4"))
  assert.ok(r.message.includes("发放"))
})

test("无可领任务且全完成时只读汇报已入账奖励", async () => {
  const all = { taskDate: "2026-12-16", list: TASKS.list.map((t) => ({ ...t, status: 1 })) }
  const r = await runDailyCheckin("jwt", { list: async () => ({ ok: true, data: all }) })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 4500)
  assert.ok(r.message.includes("4/4"))
  assert.ok(r.message.includes("4500 光子"))
})

// credit 语义（registry 审查意见）：claim 本身不发光子，claimed（还有没领完的）
// 分支不得报 credit——magpie 把 credit 当"本次签到所得"。
test("部分领取失败时如实列出且仍不报 credit", async () => {
  const h = makeHarness()
  h.deps.claim = async (_jwt, taskKey) => {
    if (taskKey === "bohrium_science_space_client") return { ok: false, reason: "claim-rejected", msg: "already claimed" }
    const t = h.state.list.list.find((x) => x.taskKey === taskKey)
    if (t && t.status === -1) t.status = 0
    return { ok: true }
  }
  const r = await runDailyCheckin("jwt", h.deps)
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, undefined)
  assert.ok(r.message.includes("客户端"))
  assert.ok(r.message.includes("already claimed"))
})

test("全部领取失败报 failed", async () => {
  const h = makeHarness()
  h.deps.claim = async () => ({ ok: false, reason: "claim-rejected", msg: "denied" })
  const r = await runDailyCheckin("jwt", h.deps)
  assert.equal(r.outcome, "failed")
  assert.ok(r.message.includes("denied"))
})

test("jwt 失效报 failed + 提示重新登录", async () => {
  const r = await runDailyCheckin("jwt", {
    list: async () => ({ ok: false, reason: "jwt-rejected", status: 403 }),
  })
  assert.equal(r.outcome, "failed")
  assert.ok(r.message.includes("重新登录"))
})

test("空任务列表报 inactive", async () => {
  const r = await runDailyCheckin("jwt", {
    list: async () => ({ ok: true, data: { taskDate: "2026-12-17", list: [] } }),
  })
  assert.equal(r.outcome, "inactive")
})

test("非本 publisher 的任务被过滤", async () => {
  const mixed = {
    taskDate: "2026-12-16",
    list: [
      ...TASKS.list,
      { id: 9, taskKey: "other", publisher: "someone-else", status: -1, rewardAmount: 999 },
    ],
  }
  const seen = []
  await runDailyCheckin("jwt", {
    list: async () => ({ ok: true, data: mixed }),
    claim: async (_jwt, taskKey) => {
      seen.push(taskKey)
      return { ok: true }
    },
  })
  assert.ok(!seen.includes("other"))
})

// registry 审查红线测试：真实网络路径下，checkin 只允许发 tasks 列表和 claim
// 两种请求——任何其他 URL（事件上报、轮询）都算伪造活跃，直接挂掉。
test("真实网络路径：checkin 只发 GET /tasks 与 POST /tasks/claim", async () => {
  const seen = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    seen.push(`${init.method || "GET"} ${u}`)
    if (u === TASKS_URL) {
      return new Response(JSON.stringify({ code: 0, data: structuredClone(TASKS) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (u === CLAIM_URL) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("forbidden by test", { status: 599 })
  }
  try {
    const r = await runDailyCheckin("jwt")
    assert.equal(r.outcome, "claimed")
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(
    seen.map((s) => s.replace(/\?.*$/, "")),
    ["GET https://club.bohrium.com/api/plaza/tasks", ...TASKS.list.map(() => "POST https://club.bohrium.com/api/plaza/tasks/claim")],
  )
  // claim body 带 publisher + taskKey
  // （上面只记了 URL；请求体契约由 unit.test.mjs 的真 claimTask fetch-stub 覆盖）
})

// 2026-12-17 实测：club.bohrium.com 每日任务接口临时下线时对任何 JWT（含伪造的）
// 都返回 403 {"code":403,"error":{"msg":"「每日任务」临时下线，已暂停领取与光子发放。…"}}
// —— 不是登录失效，不能报成「brmToken 无效或过期——请重新登录」。
test("每日任务接口 403 下线：判 offline，checkin 报 inactive", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ code: 403, error: { msg: "「每日任务」临时下线，已暂停领取与光子发放。恢复时间将通过社区公告另行通知。" } }),
      { status: 403, headers: { "content-type": "application/json" } },
    )
  try {
    const r = await runDailyCheckin("jwt")
    assert.equal(r.outcome, "inactive")
    assert.ok(r.message.includes("下线"))
  } finally {
    globalThis.fetch = realFetch
  }
})

test("每日任务接口 401（真 jwt 被拒）仍报 brmToken 无效或过期", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 401, error: { msg: "unauthenticated" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })
  try {
    const r = await runDailyCheckin("jwt")
    assert.equal(r.outcome, "failed")
    assert.ok(r.message.includes("brmToken 无效或过期"))
  } finally {
    globalThis.fetch = realFetch
  }
})
