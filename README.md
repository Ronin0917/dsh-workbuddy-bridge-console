# dsh-workbuddy-bridge-console

DeepSeek Harness 的 WorkBuddy / CodeBuddy 自包含桥接控制台：设备授权登录、实时模型目录、
自动配置 provider、本地 OpenAI 兼容桥、多账号配额与积分账单。全部收在插件里，不依赖个人脚本或写死的电脑路径。

![WorkBuddy 桥接控制台](docs/preview.svg)

> 这是社区第三方插件，不是腾讯或 DSH 官方产品。它调用 WorkBuddy 的非公开接口，上游接口可能变化或拒绝请求。

## 功能

左侧边栏 **WorkBuddy 桥** 提供五个页签：

| 页签 | 功能 |
|---|---|
| 概览 | 今日 / 7 天 / 累计积分、各账号令牌天数、每模型每日限额条与每日限额测算 |
| 账号 | 多账号设备授权、每账号一张积分余额大卡片（大字号余额 + 百分比 + 积分包）、一键签到 / 一键查询余额、删号确认；进入本页自动查询一次余额 |
| 账单 | 时间范围（今日 / 昨日 / 近三日 / 近七日 / 一个月内 / 总计 / 自定义日历）内的积分；三张环形占比图（账号、全账号按模型、单账号按模型，悬停弧段或右侧图例行时两边对应项一起高亮）+ 区间按账号 / 按模型明细 |
| 模型 | 先选账号（main / b / c …），再拉取实时目录、勾选模型并保存到该账号的 DSH provider |
| 设置 | 自动起桥、启停 / 重启、自测、接入 DSH、六个功能开关 |

## 安装

要求：DSH `0.3.0-rc.2` 或兼容的 `0.3.x` 版本、Node.js `>=22`。
测试环境为 Windows 11 + DSH `0.3.0-rc.2`（Electron 内置 Node `24.22.3`）；其他平台尚未实测。

在 DSH 中打开 **Plugins → 添加插件**，输入 npm 包名 `dsh-workbuddy-bridge-console` 后点安装；也可以填 GitHub 仓库地址 `https://github.com/Ronin0917/dsh-workbuddy-bridge-console` 或 clone 后的本地目录路径。命令行等价写法：

```powershell
dsh plugin --profile desktop add dsh-workbuddy-bridge-console
# 或从 GitHub 源码安装：
# dsh plugin --profile desktop add github:Ronin0917/dsh-workbuddy-bridge-console
```

npm 包主页：<https://www.npmjs.com/package/dsh-workbuddy-bridge-console>。

启用后打开左侧边栏 **WorkBuddy 桥**。若安装后未出现入口，先刷新页面，必要时重启 DSH。

## 首次使用

1. 在 **账号** 页保持标签 `main`，点 **登录新账号**，在浏览器打开授权链接并登录。
2. 授权完成后自动完成：选一个 DeepSeek 模型、保存本机随机桥密钥、写入 `workbuddy` provider、启动桥。
3. 模型选择器出现 **WorkBuddy** 分组即可使用。若尚未出现，重启 DSH。
4. 添加其他账号时把标签改为 `b`、`c` 等，再登录一次；对应 `workbuddy-b`、`/b/v1` 路由自动接入。

未选模型时才自动选一个：优先 `deepseek-v4.1-flash`，其次首个 `deepseek*`，最后首个可用模型。
已有选择不会被覆盖。模型选择按账号分别保存（只改所选账号的 provider，不影响其它账号）；
功能开关保存后需 **重启桥** 才生效。

## 端口与桥鉴权

- 桥默认只监听 `127.0.0.1:18777`；被占用时向后寻找空闲端口，并同步 provider 的 `baseURL`。**接管/沿用已有端口前不只看 `/healthz` 自报的 `runtime`/`authRequired`**：还要求响应带正整数 `pid`，并且能通过本机进程命令行确认该 `pid` 正是在运行本插件目录的 `lib/bridge/server.mjs`。仿冒 healthz 或另一份安装的桥不会被接管，也不会被杀；插件会顺延到新的空闲端口，等新桥自报刚才拉起的 pid 才算启动成功。核验通过的结果按 pid 缓存 10 分钟（首次在 Windows 约需 0.5 秒），失败结果不缓存，换 pid 会重新核验；停桥时的进程核验始终现查，不依赖该缓存。
- 端口同步、登录自动接入、保存模型、「一键接入」和删号都只改写/移除**本插件创建的 provider**（带插件归属标记；旧版无标记的按旧指纹认领），不会碰用户自建或别的插件的同名 provider。删号在 `editor.edit` 回调内还会再次核对归属；若同名 provider 已不属于本插件，会保留它并跳过其 `subagent.allowedModels` 引用和 `agent-default-model` 的清理。自定义主 `providerId` 若带归属标记也会跟随端口同步，但不能占用 `workbuddy-<label>` 命名空间（例如 `workbuddy-b` 会被归一回 `workbuddy`，避免与 B 账号共用同一 provider）。
- `WB_BRIDGE_PORT` 环境变量可覆盖端口。
- 插件在 `$DSH_HOME/workbuddy-bridge/bridge.key` 生成 256 位随机密钥，并通过 DSH 凭据服务保存。
- 桥的 `/v1/*` 必须携带正确的 `Authorization: Bearer <key>`；`/healthz` 仅提供状态探针。
- 同一账号的令牌刷新（会轮换 refreshToken）在 Host 与桥之间用按账号的操作系统内核互斥（Windows 命名管道 / Linux 抽象 socket）串行化；持有进程崩溃时内核自动释放，不依赖 mtime 抢占或删除锁文件。等待超时覆盖进程内排队和单次 `listen` 尝试本身：即使底层同名管道 `listen` 挂住，也会在 `timeoutMs` 到达时返回超时，且在超时后才成功的迟到 listener 会立即关闭，不会变成占着名字的幽灵锁。登录写令牌、删除账号也进入同一把锁，在途刷新不会覆盖新登录令牌或复活已删账号；刷新失败会明确报错，不回退旧令牌。
- 客户端并发按“最新请求生效”处理：`/login/poll` 的定时器、轮询请求和登录 `state` 带独立代次，取消、重新发起或卸载后旧响应不能关闭新登录 / 弹出旧成功提示；`/status` 与 `/bill` 用请求序号丢弃迟到响应，刷新按钮不会把新数据覆盖回旧快照。余额批量查询使用函数式状态合并并给每个账号记录请求序号：旧批量结果不能覆盖其间更新的单账号余额，删号后旧余额响应也会失效。批量结果展示另有 `bulkViewSeq`：签到/查余额中只有最近一次批量操作能更新 `bulk` 行和完成提示；`balanceAllSeq` 则保证只有最近一次余额批量请求能写余额与节流时间戳。删号或卸载会使在途批量请求整体失效，旧响应不能把已删除账号重新显示出来。
- 一键查询余额只要 **0 个账号成功**，Host 就返回 `ok:false`（仍带逐账号 `results` / `summary` 供界面展示）；客户端只有至少一个账号成功才写 5 分钟节流时间戳。全部失败不会压住自动查询，重新进入账号页即可立即重试。
- 控制台 API 是 `auth: 'anonymous'` 的回环路由，由 handler 自己做门禁：Host 必须是本机回环且端口等于 DSH 监听端口；
  带 Origin 的请求必须与 Host 同源，`Sec-Fetch-Site: cross-site`、非回环或 `Origin: null` 一律拒绝。
  DSH 0.3.x 桌面端自己的 fetch 不带 Origin（带副作用的 POST 也一样），所以无 Origin 请求只能按 Host/端口判断——
  **这不是身份证明，只是挡普通跨站网页的 CSRF 缓解**。不要把 DSH 端口暴露到公网/局域网，也不要在本机运行不可信页面。

## 数据、权限与外部服务

插件只读写自己的 `$DSH_HOME/workbuddy-bridge/` 数据目录，并通过 DSH 的 `configEditor` 更新
`llm-pi-ai` 中由本插件创建/带有归属标记的 provider，通过凭据服务保存本机桥密钥。不会主动读取其他插件或全盘文件。

| 外部地址 | 用途 |
|---|---|
| `https://copilot.tencent.com` | 设备授权、令牌刷新、模型目录、对话请求 |
| `https://www.codebuddy.cn` | 余额查询、每日签到 |
| `https://www.workbuddy.cn` | 上游请求的 Origin / Referer 标识，不单独拉取数据 |
| `http://127.0.0.1:<动态端口>` | 插件与本地桥之间的 HTTP 通信 |

运行时会创建独立 Node 子进程；Windows 下可能调用 PowerShell 查询自身桥进程的命令行（停桥前核对 PID），
不会终止无法确认归属的进程。禁用/卸载插件时会停掉自己拉起的桥；没有遥测、自动更新或自动安装其他包。
关闭自动启动只停看门狗；卸载插件不会自动删除已有账号数据，需要时请手动删除上述数据目录。

控制 API 的 JSON 请求体上限 1 MiB，桥的对话请求体上限 32 MiB，超限返回 413。
被上游拒绝的聊天请求正文**默认不落盘**；只有排障时显式设置 `WB_DUMP_FAILED=1` 才会把失败样本写到数据目录（其中可能含聊天正文，请自行清理）。
`api-forbidden.log` 只记录剔除查询串后的 URL / Referer；上游错误日志只记 code/msg 短摘要。

数据目录中的令牌、`usage.jsonl`、桥日志和密钥**不会发布到仓库或 npm 包**。

## 已知限制

- WorkBuddy 接口是私有实现，可能随上游风控变化；请使用自己的账号，不要分享令牌。
- 配额测算依赖真实 6004 撞线记录，没撞过线的模型会显示“暂未达到过限额，无法测算”。
- 账单只统计 `credit > 0` 的请求，时间桶按北京时间（UTC+8）。
- 余额按**当前周期可用积分**统计：积分包有正的周期容量时一律采用 `CycleCapacityRemain`（`0` 就是本周期已用完，不能当成缺失再回退到静态 `CapacityRemain`）；只有没有周期容量的包才使用静态 `CapacityRemain`。上游 `Data.TotalDosage` 和 `CapacityRemain` 仍可能是含已用完周期的静态总量，不能直接当可用余额。
- 账单缓存保存已读字节前缀的完整 SHA-256；同大小覆盖、截断重写或中间字节被改都会整文件重建，不依赖 mtime。模型统计来自真实使用记录，新装的干净账单从空白开始。
- 流式上游可能重复发送同一份累计 `usage`；每个上游请求只在流结束时按最后一份非零快照记一次 usage / 积分预算 / TPD，不会按分片重复累计。
- 删除账号会删除其令牌及**本插件管理的** provider；非本插件创建的 provider 与其引用会保留，界面按 Host 返回的实际结果提示「已保留」而不是谎称已清除。前端同时清掉该账号的余额缓存与批量查询结果；一键查余额整体失败不会刷新 5 分钟节流计时。历史积分仍以“已删除的账号”保留；以后重新登录同一标签时，
  旧历史会归档到独立键继续标为已删除，新账号的积分不会和它混在一起。

## 开发与验证

```powershell
npm test
npm pack --dry-run
```

测试使用临时目录和假宿主，不访问真实 WorkBuddy 账号、不消耗额度。
其中 `tests/round3-ui.test.mjs` 是源码断言；`tests/round4-ui-behavior.test.mjs` 用带真实可变 `useState`/`useRef` 的 fake React + 假后端 fetch，实际调用按钮 handler 验证查余额失败节流、删号提示/清余额缓存/清批量结果、自定义主 providerId 文案；`tests/round4-adopt.test.mjs` 用假 `/healthz` 服务验证不接管、主动换端口且不杀原 listener。`tests/round5-client-races.test.mjs` 的可控 fake React 运行时实现了依赖比较、`useEffect` 清理和可手动触发的 interval，实际执行自动轮询、卸载、旧响应迟到、登录取消/重登、余额并发与失败重试；`tests/round5-balance-host.test.mjs` 用临时 `DSH_HOME`、随机回环端口和假上游验证全失败 / 部分成功的 Host 响应。

## License

[MIT](LICENSE)。

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
