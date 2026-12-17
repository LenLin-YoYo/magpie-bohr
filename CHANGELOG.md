# Changelog

## 0.2.12（2026-12-17）

- **修「brmToken 无效或过期——请重新登录」误报**：`club.bohrium.com` 每日任务接口自 2026-12-17 起返回 403 `{"code":403,"error":{"msg":"「每日任务」临时下线，已暂停领取与光子发放。…"}}`（对任何 JWT、包括伪造的都一样）。旧 `listDailyTasks` 把所有 403 都当成 jwt-rejected → checkin 报「brmToken 无效或过期——请重新登录」，让用户以为昨天登录的 token 失效（实测旧 token 调 `/account/user/integral` 仍 200）。现在先读响应体：403 且文案含「下线/暂停领取」→ `reason:"offline"` → checkin `outcome:"inactive"`（不算失败、不提示重登）；真 401 才报 brmToken 无效。补 2 个测试（offline 403 → inactive；401 → failed）。
- 文档有效期更正：brmToken 实测 exp−orig_iat = 90 天（原 README 写 180 天有误），过期才需重登。

## 0.2.11（2026-12-17）

- **修「粘贴 brmToken / Cookie」粘完整串 Cookie 后没反应/报 enter the key**：api 登录方式没设 `keyless: true`，magpie 在前面的 prompt（粘贴框）答完后还会再弹一个空白的「key」输入框（`keyAsked` 只认 `type:"password"` 的 prompt）；用户直接点 Sign in 就会得到 `enter the key`，看起来像是整串 Cookie 没被解析。现在标注 `keyless: true`，粘完一次直接走 `authorize(inputs)` → 解析 `brmToken` → 验活 → 登录完成。
- 解析本身的测试：把用户真实粘的 3424 字符整串 Cookie（含 `brmToken=…; sso-brmToken=…`）喂 `parsePastedJwt`，能正确抠出 JWT。

## 0.2.10（2026-12-17）

- **删掉与「粘贴 brmToken / Cookie」重复的「浏览器登录」oauth 方法**：0.2.6–0.2.9 把「浏览器登录」改成了弹框粘贴 Cookie，和原有的粘贴方法功能完全一样（用户指正「搞得有点多余」）。现在只留两种登录方式：**玻尔桌面端（本机自动读取）** 和 **粘贴 brmToken / Cookie（浏览器登录 bohrium.com 后 F12 复制 Cookie 行）**。
- 粘贴方法的提示里写明取 Cookie 的三步（登录 bohrium.com → F12 → Network → 任意请求 → Request Headers 复制 `Cookie:` 行或 `brmToken` 值）。
- 说明为什么没有「一键自动浏览器登录」：bohrium 登录只种 HttpOnly cookie（JS 读不到）、无 OAuth 回调/设备码，手机验证码入口还有腾讯滑块验证码；无头 VPS 上的 magpie 拿不到用户浏览器的 cookie。
- 保留 `lib/browser-login.mjs` 的 `verifyJwt`（桌面端/粘贴两处共用的活性校验）与既有单测；`browserLoginFlow` / `loginWithPastedCookie` 不再被 index.mjs 引用。

## 0.2.9（2026-12-17）

- **浏览器登录不再依赖 magpie 自动开标签页**：magpie web 的自动打开是两次接口往返后 `window.open`，浏览器常按弹窗拦截 → 界面换成「你的浏览器阻止了登录页的打开…点『重新打开』」，而「重新打开」在无头 VPS 上必然没反应。现在 authorize 返回 `opened: true`（告知 magpie 不用打开页面），对话框固定显示说明 + 链接（带复制按钮）+ 输入框；说明写成三步：① 复制链接到新标签页打开并登录 ② F12 复制 Cookie 行 ③ 粘到输入框点「完成登录」。

## 0.2.8（2026-12-17）

- **修「整行 `Cookie:` 粘贴解析不了」**：DevTools Request Headers 里整行复制出来的 `Cookie: brmToken=…` 带 `Cookie: ` 前缀，旧 `parsePastedJwt` 把 `Cookie: brmToken` 当 cookie 名 → 当 Cookie 里没有 `sso-brmToken` 时直接判「没有找到 brmToken」。现在会去掉 `Cookie:` 前缀/引号，并支持 `brmToken: <jwt>` 写法。
- **浏览器登录说明再调整**：明确写「新标签页没自动弹出就手动开一个访问 https://www.bohrium.com/；不要点『重新打开 / Open again』——远程 web 模式下它调的是服务端 `/api/open`，无头服务器上不会有反应（magpie web 自身的 bug）」。

## 0.2.7（2026-12-17）

- **浏览器登录提示文案不再假定 magpie 已打开页面**：magpie web 的 `window.open` 在两次接口往返后可能被浏览器弹窗拦截（且「Open again」在远程/web 模式下走的是服务端 `/api/open`，无头 VPS 上会静默无反应）。说明改为「请在新标签页打开 bohrium.com 并登录（上方链接可复制；若弹窗被拦截请手动新开标签页）」，并标注把 Cookie 粘到 Code 输入框后点 Finish sign-in。

## 0.2.6（2026-12-17）

- **修复「浏览器登录」在远程/无头 magpie 上打不开**：旧版 authorize 在跑 magpie 的机器上起 `127.0.0.1:<随机端口>` 说明页，而 magpie 跑在无头 VPS / Docker、用户用浏览器打开面板时，用户浏览器访问的 127.0.0.1 是用户自己的电脑 → 页面永远打不开（表现为点「浏览器登录」没反应/无法完成）。修复=改用 magpie oauth 的 `method: "code"`：`authorize` 只返回 `url: https://www.bohrium.com/` + 说明，magpie 在对话框里给出输入框；用户登录后 F12 复制 Cookie 行（或 brmToken）粘贴进去，magpie 把粘贴内容作为 `code` 传进 `callback(code)`，`loginWithPastedCookie()` 解析 brmToken → 校验过期 → `verifyJwt` 验活性 → 返回 success。不再起本地 HTTP 服务，本机 / 远程 / Docker 全都能用。
- 保留 `browserLoginFlow()`（本地说明页）与原有测试，新增 4 个 code 模式测试（authorize 返回 method=code、非 JWT 失败、过期失败、坏签名上游 401 失败）。

## 0.2.5（2026-12-16）

- **解除 execution context 400 阻断**：按桌面端 Sigma 协议为每次 chat 请求生成 `x-scix-execution`（base64url 的无签名 JSON 信封：`scenario:"local_agent"`、按账号稳定 `storeId`、每次唯一 `callId`/`runId`/`sessionId`、`purpose:"agent"`，`callId` 为上游幂等键不得复用），并携带 `x-scix-runtime: scix_local` 与 W3C `traceparent`；不再发送 `X-Bohrium-Platform: web` 占位头与自定义 UA。2026-12-16 用真实登录态真机验证：`dsflash-high` 非流式返回 HTTP 200 / `pong`。
- **模型列表实时目录状态修正**：`provider.models` 仅在实时目录拉取失败/未登录而回退静态表时附加 `fellBack` 标记；此前即使实时目录成功也恒标记，导致宿主误报目录不是实时值。
- **推理档位真正可选**：把实时目录（及静态表）的 `efforts` 映射为 `variants`（low / high / max → `reasoningEffort`），此前只设 `reasoning: true`，宿主看不到档位。保留用户自定义 `variants`。
- **静态兜底表补齐**：7 个模型补 `efforts`；`qwen4-max` 补图片输入能力（与实时目录对齐）。
- **非流式响应头**：删除 fetch 已解压的 `content-encoding` / `content-length`，避免宿主按 gzip 二次解码失败；SSE 解码器在 EOF flush 残留字节。
- **浏览器登录成功响应竞态**：等本地 `/submit` 响应发送完成再 `finish` 关闭连接，避免成功响应被 `closeAllConnections` 截断。

## 0.2.4（2026-12-16）

- **macOS 桌面端自动读取兼容中文数据目录（issue #2，calonye 实锤）**：国内版桌面端 App 是 `/Applications/玻尔·科学空间.app`，其 Tauri app_data_dir 落在 `~/Library/Application Support/玻尔·科学空间`（App 显示名即数据目录名），而 0.2.0-0.2.3 只试 `com.bohrium.scix` 等英文 identifier → 桌面端登录按钮永远报「未找到数据」。修复=macOS 候选目录加中文目录名（`玻尔·科学空间`）+ 其它 identifier 形状；读取逻辑不变。海外版不受影响，浏览器登录不受影响。

## 0.2.3（2026-12-16）

- **修复粘贴登录恒失败（社区 PR #4，LINKKDON）**：`type: "api"` 登录方式只声明了 `placeholder` 没声明 `prompts`——magpie 只把 prompts 里声明过的字段传进 `authorize(inputs)`，导致 inputs 恒为空、无论粘贴什么都报「没有找到 brmToken」。修复=声明 `prompts: [{type: "text", key: "key"}]`（authorize 逻辑不变），并补两个离线测试（prompts.key 必须声明、空 inputs/非 JWT 在联网前失败）。Docker 部署（桌面端读取/浏览器回流不可用）此前只有这条登录路，影响面大。感谢 LINKKDON 精准定位与修复。

## 0.2.2（2026-12-16）

- **撤销每日任务的事件上报（registry 审查反馈）**：0.2.0 曾通过 sb-cloud 的 `query-events` 通道替未发生的使用上报活跃事件来「点亮」任务、即时领取奖励——这属于伪造活跃，不该做。0.2.2 起完全移除该通道（`lib/query-events.mjs` 删除、5 秒轮询删除），签到回退为 0.1.x 行为：只领取可领任务 + 如实汇报服务端返回的真实状态，完成判定在服务端。新增红线测试：checkin 除 `GET /api/plaza/tasks` 与 `POST /api/plaza/tasks/claim` 外不发任何请求。
- **cost 不再填光子倍率（registry 审查反馈）**：magpie 把 `cost` 读作 USD / 百万 token 的真实单价，光子倍率不是单价，填进去会被当成美元价展示。0.2.2 起不填 `cost`；倍率显示在模型描述里（如「GLM-5.4（光子倍率 2.48×）」），绝对消耗仍以用量页光子余额为准。
- 0.2.0 与 0.2.1 中关于「任务自动完成 / 零光子消耗」的描述随之作废。

## 0.2.1（2026-12-16）

- 修复 provider 页常驻的 "couldn't get its vendor's list" 报错（config 不再给 `api` 兜底 URL；模型列表与请求一直正常，纯显示问题）

## 0.2.0（2026-12-16）

> 0.2.0 的「每日任务自动完成（query-events 事件上报）」与「cost 反映倍率相对值」两项已在 0.2.2 撤销（详见 0.2.2 条目），以下原文仅存档。

- ~~**每日任务自动完成**：签到钩子在领取任务后，用 sb-cloud 的 `query-events` 通道上报完成事件——Web 端 / 文献阅读 / 学术写作 / App 端四项在数秒内点亮，奖励即时入账，**全程零模型调用、零光子消耗**（2026-12-16 真机验证 +3000 光子）。客户端任务的事件接口不被上游接受，需在玻尔桌面端新建对话后自动核验——如实汇报，不伪造。~~（0.2.2 撤销）
- **模型倍率实时匹配**：目录从 Sigma models 端点拉取 `presentation.usageMultiplier`（10 分钟缓存、失败回落静态快照），并校准上下文 / 输出上限 / 图片输入 / 推理档位；~~`cost` 字段现在反映倍率的相对值~~（0.2.2 撤销：cost 是 USD 单价语义，不填）。顺带修正：kimi-k3 与 kimi-k3.1-pro 实际支持图片输入。
- **修复（registry 审查反馈）**：签到 claim 调用参数错位（taskKey 传进了 JWT 槽，任何有未领任务的任务中心都会失败）——修正为 `(jwt, taskKey, opts)` 并补真 `claimTask` 请求形状测试；`claimed` 分支不再报 `credit`（领取本身不发光子）；流式回复在上游已发 `[DONE]` 时不再补第二个。
- **修复 provider 页 "couldn't get its vendor's list" 报错**：config 不再给 `api` 兜底 URL——Sigma 的 `/models` 需要 `tag` 参数与鉴权，宿主按 OpenAI 兼容约定自动拉取必然 401/400 并在 provider 页常驻一条报错（模型列表本身一直正常，属显示噪声；真凶用宿主入参探针 + 逐变量隔离实验定位）。
- **桌面端自动读取支持 macOS**：按 Tauri app_data_dir 惯例尝试 `~/Library/Application Support/com.bohrium.scix`（Windows 路径不变）；本地登录页 `/submit` 校验 `Origin` 同源（防浏览器其它页面跨源 POST）。

## 0.1.1（2026-12-16）

- README 加常见误搜提示（玻尔常被写成「波尔」），补 Bohrium/SciMaster/光子等搜索关键词
- package.json：description 与 keywords 扩充（bohrium-scix / photon / dp-technology / ai-for-science）；无代码变化

## 0.1.0（2026-12-15）

首发。

- 供应商 `bohr`：玻尔·科学空间（SciX）桌面端模型通道（Sigma LLM 网关）
- 7 个模型：dspro-high / dsflash-high / glm-5.3f / glm-5.4 / kimi-k3 / kimi-k3.1-pro / qwen4-max（1M 上下文）
- 三种登录方式：桌面端自动读取（.cookies → localStorage LevelDB 兜底）、浏览器登录回流（本地说明页 + DevTools Cookie 粘贴）、粘贴 brmToken/Cookie
- `reasoning_content` → `reasoning` 双写（流式/非流式）
- 用量页显示光子余额（月度池 + 赠送池合成窗口）
- 错误透传：401 标账号、429 故障转移，错误消息归一化为可读中文
- 每日任务签到钩子（`auth.checkin`）：领取玻尔用户社区任务中心的可领任务并汇报进度（完成判定在服务端，插件不伪造）
- TextDecoder stream:true 防 UTF-8 多字节 chunk 截断
