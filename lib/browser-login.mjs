// 浏览器登录回流 —— 用户在浏览器登录 Bohrium 后把 brmToken cookie 送回 magpie。
//
// 为什么不用标准 OAuth 跳板：bohrium.com 网页登录没有公开的桌面回调协议，
// brmToken 是登录后种下的 HttpOnly cookie（Suffix .bohrium.com，180 天），页面 JS
// 读不到。
//
// 两条路：
//   1. loginWithPastedCookie()（默认，index.mjs 的「浏览器登录」用它）——
//      authorize 返回 method: "code" + url: bohrium.com。magpie 打开 bohrium.com，
//      并在对话框里给出一个输入框：用户登录后 F12 复制 Cookie 行（或 brmToken）
//      粘贴进去，magpie 把它作为 code 传进 callback(code)。不起本地服务，所以
//      magpie 跑在无头 VPS / Docker / 远程机器上、用浏览器远程打开面板时也能用。
//      （旧版起 127.0.0.1:<随机端口> 的说明页，只有跑 magpie 的那台机器本机浏览器
//       才能打开，远程面板用户永远打不开——这就是「浏览器登录点不动」的原因。）
//   2. browserLoginFlow()（保留给本机使用/测试）—— 起 127.0.0.1 临时 HTTP 服务，
//      说明页带粘贴框，POST /submit 提交后 resolve。绑定 127.0.0.1 随机端口，
//      /submit 校验 Origin 与回调页同源（防跨源 POST）。
//
// 两条路最终都走同一个校验：parsePastedJwt → jwtIdentity（形状/过期）→ verifyJwt
// （integral 端点验活性）。

import { createServer } from "node:http"
import { parsePastedJwt } from "./credentials.mjs"
import { jwtIdentity } from "./catalog.mjs"

export const LOGIN_PAGE_URL = "https://www.bohrium.com/"

// 校验 JWT 活性：调 integral 端点（cookie 鉴权，200 + code:0 即有效）。
export async function verifyJwt(jwt, { signal } = {}) {
  const res = await fetch("https://www.bohrium.com/bohrapi/v1/account/user/integral", {
    headers: {
      Cookie: `brmToken=${jwt}; sso-brmToken=${jwt}`,
      "X-Bohrium-Platform": "web",
      "User-Agent": "Mozilla/5.0 magpie-bohr",
    },
    signal,
  })
  if (res.status === 401) return { ok: false, reason: "jwt-rejected" }
  if (!res.ok) return { ok: false, reason: `upstream-${res.status}` }
  const body = await res.json().catch(() => null)
  if (body?.code !== 0 || !body?.data) return { ok: false, reason: "jwt-rejected" }
  return { ok: true, integral: body.data }
}

// 「浏览器登录」的 code 模式：magpie 把用户在对话框里粘贴的内容原样传进来
// （整行 Cookie / brmToken=… / 裸 JWT 都行）。校验通过返回 magpie 的 oauth
// success 形状；失败返回 {type:"failed", error}，用户可在对话框里改正重试。
export async function loginWithPastedCookie(text, { signal } = {}) {
  const jwt = parsePastedJwt(text)
  if (!jwt) {
    return { type: "failed", error: "粘贴内容里没有找到 brmToken——需要 eyJ 开头的 JWT，或整行 Cookie（含 brmToken=…）" }
  }
  const id = jwtIdentity(jwt)
  if (id?.expired) {
    return { type: "failed", error: "这个 brmToken 已过期，请重新登录 bohrium.com 后复制新的" }
  }
  let live
  try {
    live = await verifyJwt(jwt, { signal })
  } catch {
    live = { ok: false, reason: "verify-unreachable" }
  }
  if (!live.ok) {
    return { type: "failed", error: `登录态校验失败（${live.reason}）——请确认已在 bohrium.com 登录，并复制的是当前 Cookie` }
  }
  return {
    type: "success",
    refresh: jwt,
    access: jwt,
    expires: 0,
    accountId: id?.userId ? `bohr-${id.userId}` : undefined,
  }
}

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>magpie-bohr 登录</title>
<style>
body{font-family:system-ui,sans-serif;max-width:640px;margin:48px auto;padding:0 16px;color:#1a1a2e;line-height:1.7}
code,textarea{background:#f4f4fb;border-radius:6px;font-family:ui-monospace,monospace}
textarea{width:100%;height:96px;padding:8px;border:1px solid #ccc;font-size:13px}
ol{padding-left:1.4em}
button{background:#5b6cf6;color:#fff;border:0;border-radius:8px;padding:8px 20px;font-size:14px;cursor:pointer}
#msg{margin-top:12px;font-weight:600;white-space:pre-wrap}
</style></head><body>
<h2>玻尔·科学空间 → magpie 登录</h2>
<ol>
<li>新开标签页打开 <a href="${LOGIN_PAGE_URL}" target="_blank">bohrium.com</a> 并登录（没有账号就注册一个，免费）。</li>
<li>登录后按 <code>F12</code> 打开 DevTools → <b>Network</b>（网络）标签。</li>
<li>刷新一个 bohrium.com 页面，点任意一个对 <code>bohrium.com</code> 的请求，在
<b>Request Headers</b> 里找到 <code>Cookie:</code> 那一行，复制整行值。</li>
<li>粘贴到下面输入框，点提交。本页只提取其中的 <code>brmToken</code>（180 天有效的登录凭据），不发送到 bohrium.com 以外的任何地方。</li>
</ol>
<textarea id="ck" placeholder="brmToken=eyJ…; sso-brmToken=eyJ…; 其他=…（整行粘贴即可）"></textarea>
<p><button onclick="submit()">提交</button></p>
<div id="msg"></div>
<script>
async function submit(){
  const msg=document.getElementById('msg')
  msg.textContent='提交中…'
  try{
    const r=await fetch('/submit',{method:'POST',headers:{'content-type':'text/plain'},body:document.getElementById('ck').value})
    const j=await r.json()
    if(j.ok){msg.style.color='#0a8f4c';msg.textContent='✓ 登录成功'+(j.accountId?'（'+j.accountId+'）':'')+'，可以回到 magpie 了。这个页面可以关闭。'}
    else{msg.style.color='#c0392b';msg.textContent='✗ '+j.error}
  }catch(e){msg.style.color='#c0392b';msg.textContent='✗ '+e.message}
}
</script></body></html>`

// 起回调服务器并等待提交。两段式契约：
//   resolve 1 —— listen 成功：{url, done}（url 给 magpie 的 authorize 返回；done 留给 callback await）
//   resolve 2 —— done：{ok:true, jwt, accountId?} | {ok:false, reason}
// 语义：提交校验失败（非 JWT/过期/上游拒绝）只回页面错误、不结束 flow——用户可以在
// 页面上改正重试；flow 只在成功/超时/中止时 settle（服务器随之关闭）。
// @returns {Promise<{url:string, done:Promise<{ok:true, jwt:string, accountId?:string}|{ok:false, reason:string}>}>}
export function browserLoginFlow({ timeoutMs = 5 * 60_000, signal } = {}) {
  return new Promise((resolveFlow, rejectFlow) => {
    let settled = false
    let resolveDone
    const done = new Promise((r) => (resolveDone = r))
    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
      server.closeAllConnections?.()
      server.close(() => {})
      resolveDone(r)
    }
    const onAbort = () => finish({ ok: false, reason: "aborted" })
    const timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), timeoutMs)
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        return rejectFlow({ ok: false, reason: "aborted" })
      }
      signal.addEventListener("abort", onAbort)
    }

    const server = createServer(async (req, res) => {
      const url = req.url || "/"
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-origin": LOGIN_PAGE_URL, "access-control-allow-headers": "content-type" })
        res.end()
        return
      }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(PAGE_HTML)
        return
      }
      if (req.method === "POST" && url === "/submit") {
        let text = ""
        req.on("data", (c) => (text += c))
        req.on("end", async () => {
          const reply = (obj, after) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(obj), after)
          }
          // 只认回调页同源的提交（127.0.0.1:<本端口>）。无 Origin 头的是 curl/本机
          // 工具直连——也放行（用户可能用命令行提交）；浏览器跨页伪造必带 Origin。
          const origin = String(req.headers.origin || "")
          if (origin) {
            const addr = server.address()
            const selfOrigin = `http://127.0.0.1:${addr?.port}`
            if (origin !== selfOrigin) return reply({ ok: false, error: `Origin ${origin} 不是本登录页——请从登录页提交` })
          }
          const jwt = parsePastedJwt(text)
          if (!jwt) return reply({ ok: false, error: "粘贴内容里没有找到 brmToken（需要 eyJ 开头的 JWT）" })
          const id = jwtIdentity(jwt)
          if (id?.expired) return reply({ ok: false, error: "这个 brmToken 已过期，请重新登录后复制新的" })
          let live
          try {
            live = await verifyJwt(jwt)
          } catch {
            live = { ok: false, reason: "verify-unreachable" }
          }
          if (live.ok) {
            const accountId = id?.userId ? `bohr-${id.userId}` : undefined
            // 先让响应真正发完，再 finish（closeAllConnections 会立刻断开连接）。
            reply({ ok: true, accountId }, () => finish({ ok: true, jwt, accountId }))
          } else {
            reply({ ok: false, error: `登录态校验失败（${live.reason}）——请确认已在 bohrium.com 登录` })
          }
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    server.on("error", (err) => {
      clearTimeout(timer)
      settled = true
      rejectFlow({ ok: false, reason: `listen-failed: ${err?.message ?? err}` })
    })
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolveFlow({ url: `http://127.0.0.1:${addr.port}/`, done })
    })
  })
}

export const _internal = { PAGE_HTML }
