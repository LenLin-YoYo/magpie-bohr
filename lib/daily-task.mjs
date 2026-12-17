// 每日任务（club.bohrium.com/#/daily）客户端。
//
// 协议事实（2026-12-15 静态逆向 daily-task-client-daily-entry-20261124.js + 真机验证）：
//   GET  https://club.bohrium.com/api/plaza/tasks
//        → {code:0, data:{taskDate, list:[{id, taskKey, publisher, titleZh, status,
//           rewardAmount, completedAt?}]}}
//   POST https://club.bohrium.com/api/plaza/tasks/claim
//        body {publisher:"bohrium-user-community", taskKey?}   // taskKey 缺省=全部
//        → {code:0}
//   必需头：Cookie brmToken + X-Plaza-Daily-Task-Gateway: production +
//          Referer/Origin https://club.bohrium.com（403 "请从玻尔用户社区发起请求"）
//
// status 语义（statusText 映射）：-1=未领取（可 claim 领任务）、0=已领取待完成、
// 1=已完成（奖励自动即时入账）。
//
// 完成判定完全在服务端（产品端真实使用才翻转状态）——插件只领取、不代报完成：
// registry 审查实锤（2026-12-16）：上游存在 query-events 事件上报通道可以"点亮"
// 任务，但那等于为没有发生的使用伪造活跃事件、代领为真实使用准备的奖励，属
// "fake activity"红线——插件不这么做，只 claim + 如实汇报真实状态。

export const PUBLISHER = "bohrium-user-community"
export const TASKS_URL = "https://club.bohrium.com/api/plaza/tasks"
export const CLAIM_URL = "https://club.bohrium.com/api/plaza/tasks/claim"
export const DAILY_PAGE_URL = "https://club.bohrium.com/#/daily"

const STATUS_TEXT = { [-1]: "未领取", 0: "已领取，待完成", 1: "已完成" }

function headersFor(jwt) {
  return {
    Cookie: `brmToken=${jwt}; sso-brmToken=${jwt}`,
    "X-Bohrium-Platform": "web",
    "X-Plaza-Daily-Task-Gateway": "production",
    Referer: "https://club.bohrium.com/",
    Origin: "https://club.bohrium.com",
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  }
}

// 每日任务接口临时下线时的错误文案（2026-12-17 实测）：
//   HTTP 403 {"code":403,"error":{"msg":"「每日任务」临时下线，已暂停领取与光子发放。…"}}
// 这时**任何 JWT（包括伪造的）都是同样的 403**——不是登录失效，不能报成
// 「brmToken 无效或过期——请重新登录」（会把用户骗去重登）。
const OFFLINE_RE = /下线|暂停领取|暂停发放|offline|suspended/i
function offlineText(body) {
  const msg = String(body?.error?.msg || body?.error?.error || body?.msg || "")
  return OFFLINE_RE.test(msg) ? msg : ""
}

// 拉今日任务清单。@returns {{ok:true, data:{taskDate, list}} | {ok:false, reason, status?, message?}}
export async function listDailyTasks(jwt, { signal } = {}) {
  let res
  try {
    res = await fetch(TASKS_URL, { headers: headersFor(jwt), signal })
  } catch (err) {
    return { ok: false, reason: `network: ${err?.message ?? err}` }
  }
  const body = await res.json().catch(() => null)
  if (res.status === 401 || res.status === 403) {
    const off = offlineText(body)
    if (off) return { ok: false, reason: "offline", status: res.status, message: off }
    return { ok: false, reason: "jwt-rejected", status: res.status }
  }
  if (!res.ok) return { ok: false, reason: `upstream-${res.status}`, status: res.status }
  if (body?.code !== 0 || !body?.data?.list) {
    const off = offlineText(body)
    if (off) return { ok: false, reason: "offline", status: res.status, message: off }
    // club 代理对无效 JWT 返回 200 + code!=0（实测 code:180001 "crypto/rsa: verification error"）
    const invalid = body?.code === 180001 || /verification error|unauthenticated/i.test(String(body?.error?.msg || body?.error?.error || ""))
    return { ok: false, reason: invalid ? "jwt-rejected" : "bad-response", status: res.status }
  }
  const list = (body.data.list || []).filter((t) => t?.publisher === PUBLISHER)
  return { ok: true, data: { taskDate: body.data.taskDate, list } }
}

// 领取任务（claim）。taskKey 省略 = 领取全部可领任务。
// @returns {{ok:true} | {ok:false, reason, msg?}}
export async function claimTask(jwt, taskKey, { signal } = {}) {
  const body = taskKey ? { taskKey, publisher: PUBLISHER } : { publisher: PUBLISHER }
  let res
  try {
    res = await fetch(CLAIM_URL, {
      method: "POST",
      headers: headersFor(jwt),
      body: JSON.stringify(body),
      signal,
    })
  } catch (err) {
    return { ok: false, reason: `network: ${err?.message ?? err}` }
  }
  const payload = await res.json().catch(() => null)
  if (res.status === 401 || res.status === 403) {
    const off = offlineText(payload)
    if (off) return { ok: false, reason: "offline", msg: off, status: res.status }
    return { ok: false, reason: "jwt-rejected", status: res.status }
  }
  if (!res.ok) return { ok: false, reason: `upstream-${res.status}`, status: res.status }
  if (payload?.code !== 0) {
    return { ok: false, reason: "claim-rejected", msg: payload?.error?.msg, status: res.status }
  }
  return { ok: true }
}

// checkin 主体：领取全部可领任务（status=-1）→ 按真实状态汇报。
// 完成判定在服务端，插件不代报；deps.list/claim 供测试注入
// （默认 claim 与真实 claimTask 同签名 (jwt, taskKey, opts)——registry 审查实锤：
// 签名错位会把 taskKey 传进 JWT 槽）。
export async function runDailyCheckin(jwt, deps = {}, { signal } = {}) {
  const list = deps.list ?? listDailyTasks
  const claim = deps.claim ?? claimTask
  const snap = await list(jwt, { signal })
  if (!snap.ok) {
    // 接口下线是平台侧维护，不是账号问题：报 inactive（不算已签也不算失败，
    // 用户不用重新登录）。
    if (snap.reason === "offline") {
      return { outcome: "inactive", message: snap.message || "每日任务临时下线，已暂停领取与光子发放" }
    }
    const msg =
      snap.reason === "jwt-rejected"
        ? "brmToken 无效或过期——请重新登录"
        : snap.reason?.startsWith("network")
          ? `每日任务查询失败：${snap.reason}`
          : `每日任务查询失败（${snap.reason}）`
    return { outcome: "failed", message: msg }
  }
  const { taskDate } = snap.data
  // publisher 过滤放这里（而非只在真实 list 里）——注入 list 的测试路径同样生效。
  const tasks = (snap.data.list || []).filter((t) => t?.publisher === PUBLISHER)
  if (!tasks.length) {
    return { outcome: "inactive", message: "今天暂无每日任务" }
  }
  const claimable = tasks.filter((t) => t.status === -1)
  const done = tasks.filter((t) => t.status === 1)
  const pending = tasks.filter((t) => t.status === 0)
  const reward = done.reduce((s, t) => s + (t.rewardAmount || 0), 0)
  // credit 只报已入账的奖励：claim 本身不给光子（奖励在任务完成后平台即时入账），
  // magpie 把 credit 当"本次签到所得"——所以只统计 status=1（已完成=已入账）的任务。
  if (!claimable.length) {
    return {
      outcome: "done",
      credit: reward || undefined,
      message: `今日任务（${taskDate}）${done.length}/${tasks.length} 完成，奖励 ${reward} 光子${pending.length ? `，${pending.length} 项进行中（完成后由平台自动发放）` : ""}`,
    }
  }
  let claimed = 0
  const failures = []
  for (const t of claimable) {
    const r = await claim(jwt, t.taskKey, { signal })
    if (r.ok) claimed++
    else failures.push(`${t.titleZh || t.taskKey}: ${r.msg || r.reason}`)
  }
  if (claimed === 0) {
    return { outcome: "failed", message: `任务领取失败：${failures.join("；")}` }
  }
  return {
    outcome: "claimed",
    // claimed 分支不报 credit：领取本身不发光子，奖励要等任务真实完成后平台发放。
    credit: undefined,
    message: `领取 ${claimed}/${claimable.length} 项任务（${taskDate}），完成后由平台核验发放${failures.length ? `，失败 ${failures.length} 项：${failures.join("；")}` : ""}${done.length ? `；已完成 ${done.length} 项，奖励 ${reward} 光子已入账` : ""}`,
  }
}

export const _internal = { STATUS_TEXT, headersFor }
