// token-guard.mjs — 令牌到期提醒的纯逻辑部分（不碰文件、不弹窗，方便单测）
//
// 为什么需要它：
//   access token 有效期约 28 天，桥在剩 1 小时时会自动 refresh，
//   所以「桥一直开着」的情况下令牌永远不会过期。
//   真正会断掉的是这几种：
//     1. refreshToken 也过期了（约 30 天没成功续期，桥长期停着）；
//     2. 账号在别处改了密码 / 被踢下线 / 风控 → refresh 直接 401；
//     3. token.json 被删、被改坏、或者根本没有 refreshToken 字段。
//   这三种都只能靠人重新登录一次，所以必须在「快到期 / 续不上」的时候主动喊人。
//
// 设计取舍：
//   · 不在「剩 7 天」就天天喊 —— 桥正常时每 28 天才会有一次临期窗口，喊一次就够；
//   · 临期时先尝试强制续期，能续上就静默（少打扰），续不上才升级为硬告警；
//   · 文案里必须写清「在哪里续、怎么续」，否则提醒等于没用。

const DAY = 86400000

/**
 * 判断每个账号的令牌状态。
 * @param {Array<{label?:string, expiresAt?:number, hasRefresh?:boolean}>} accounts
 *   expiresAt：毫秒时间戳；0/null 表示未知
 * @param {number} now 当前毫秒时间戳
 * @param {{warnDays?:number}} [opts]
 * @returns {Array<{label:string, kind:string, severity:string, daysLeft:number|null}>}
 *   kind: no-refresh | expired | expiring
 *   severity: critical | warn
 */
export function evaluateTokens(accounts, now, opts = {}) {
  const warnDays = Number.isFinite(opts.warnDays) ? opts.warnDays : 3
  const out = []
  for (const a of accounts || []) {
    if (!a) continue
    const label = a.label || 'main'
    const daysLeft = a.expiresAt ? (a.expiresAt - now) / DAY : null
    if (!a.hasRefresh) {
      out.push({ label, kind: 'no-refresh', severity: 'critical', daysLeft })
    } else if (a.expiresAt && a.expiresAt <= now) {
      out.push({ label, kind: 'expired', severity: 'critical', daysLeft })
    } else if (daysLeft != null && daysLeft <= warnDays) {
      out.push({ label, kind: 'expiring', severity: 'warn', daysLeft })
    }
  }
  return out
}

/**
 * 续期尝试的结果处理：成功就把这条告警降级成「已续上」，失败就升级成 critical。
 * 纯函数，不改变入参。
 * @param {Array} alerts evaluateTokens 的结果
 * @param {Record<string, {ok:boolean, daysLeft?:number|null, error?:string}>} results 按 label 索引
 */
export function applyRenewResults(alerts, results) {
  return (alerts || []).map((a) => {
    const r = results?.[a.label]
    if (!r) return a
    if (r.ok) return { ...a, kind: 'renewed', severity: 'info', daysLeft: r.daysLeft }
    // 记下它原本是「临期」还是「已过期」，文案里要带上，否则用户不知道有多急
    return { ...a, kind: 'refresh-failed', wasKind: a.kind, severity: 'critical', error: r.error || '' }
  })
}

/**
 * 只有这些东西值得打扰用户（renewed 的不用弹）。
 */
export function actionableAlerts(alerts) {
  return (alerts || []).filter((a) => a.kind !== 'renewed')
}

const fmtDays = (d) => {
  if (d == null) return '到期时间未知'
  if (d >= 0) return `还剩 ${d.toFixed(1)} 天`
  return `已过期 ${Math.abs(d).toFixed(1)} 天`
}

/**
 * 生成弹窗文案：标题 + 正文。
 * 正文里必须包含「在哪里续、怎么续」。
 * @param {Array} alerts
 * @param {{loginFile?:string, script?:string, mainLabel?:string}} [opts]
 * @returns {{title:string, body:string}|null}
 */
export function buildAlertMessage(alerts, opts = {}) {
  const list = actionableAlerts(alerts)
  if (!list.length) return null

  const loginFile = opts.loginFile || 'login.cmd'
  const script = opts.script || 'wb-login.mjs'
  const critical = list.some((a) => a.severity === 'critical')
  const multi = list.length > 1 || list.some((a) => a.label !== 'main')

  const lines = []
  for (const a of list) {
    if (a.kind === 'expiring') {
      lines.push(`· 账号 ${a.label}：${fmtDays(a.daysLeft)}`)
    } else if (a.kind === 'expired') {
      lines.push(`· 账号 ${a.label}：${fmtDays(a.daysLeft)}，自动续期没成功`)
    } else if (a.kind === 'refresh-failed') {
      const why = a.error ? `（${String(a.error).slice(0, 90)}）` : ''
      const howBad = a.wasKind === 'expired' ? `，${fmtDays(a.daysLeft)}，已经调不通了` : ''
      lines.push(`· 账号 ${a.label}：续期请求被拒绝${howBad}${why}`)
    } else if (a.kind === 'no-refresh') {
      lines.push(`· 账号 ${a.label}：令牌文件里缺少续期凭证（refreshToken）`)
    } else {
      lines.push(`· 账号 ${a.label}：${a.kind}`)
    }
  }

  const howto = [
    '',
    '怎么续（一次性，两分钟）：',
    `  1) 双击这个文件夹里的  ${loginFile}`,
    `     或者在命令行里跑：  node ${script} ${multi ? '<上面那个账号>' : 'main'}`,
    '  2) 弹出一个链接，用无痕窗口打开，登录同一个 WorkBuddy 账号',
    '  3) 登录成功后令牌自动写回，桥会立刻重读，不用重启',
  ]

  if (multi) {
    howto.push('', '多账号：把 main 换成账号标签，例如  node ' + script + ' b')
  }

  if (critical) {
    return {
      title: 'WorkBuddy 令牌用不了了，需要重新登录',
      body: [
        '下面这些账号的令牌已经没法自动续期：',
        '',
        ...lines,
        '',
        '现在桥调不通 WorkBuddy 的模型（DSH 会一直报错）。',
        ...howto,
      ].join('\n'),
    }
  }

  return {
    title: 'WorkBuddy 令牌快到期了（桥会自动续，这条只是保险）',
    body: [
      '下面这些账号的令牌快到期：',
      '',
      ...lines,
      '',
      '桥一直开着的话，会在到期前自动续期，通常不用管这条提醒。',
      '如果连续几天都看到它，说明自动续期没成功，按下面手动续一次：',
      ...howto,
    ].join('\n'),
  }
}

/**
 * 一行摘要，写日志用。
 */
export function summarize(alerts) {
  const list = actionableAlerts(alerts)
  if (!list.length) return 'ok'
  return list.map((a) => `${a.label}:${a.kind}(${fmtDays(a.daysLeft)})`).join(', ')
}

export const _internal = { DAY, fmtDays }
