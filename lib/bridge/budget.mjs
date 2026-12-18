// budget.mjs — WorkBuddy 积分预算预警（按账号独立）。
//
// 为什么需要：WorkBuddy 的积分是「包月订阅」额度（体验版 500/月），
// 而 agent 循环一天就能烧掉一个月的量。桥常驻跑，没有闸门就会不知不觉跑爆。
//
// 设计要点：
//   · **每个账号独立计数、独立预警**（账号 A 和 B 的额度池是分开的）
//   · 状态落在 accounts/<标签>/budget-state.json，重启桥不丢
//   · 跨天自动归零（按北京时间）
//   · 同一档位每天只弹一次窗（避免轰炸），但**每次都写日志**
//   · 额度来源：budget.json（可调），支持每个账号单独覆盖
//
// budget.json 形状：
//   {
//     "defaults": { "dailyWarn": 200, "dailyCritical": 400,
//                   "balanceWarnPercent": 25, "balanceCriticalPercent": 10,
//                   "monthlyQuota": 500 },
//     "accounts": { "b": { "dailyWarn": 100, "dailyCritical": 200 } }
//   }

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const DEFAULTS = {
  dailyWarn: 200,            // 当日累计积分到这个数 → 警告
  dailyCritical: 400,        // 到这个数 → 严重警告
  balanceWarnPercent: 25,    // 余额低于这个百分比 → 警告
  balanceCriticalPercent: 10,// 余额低于这个百分比 → 严重警告
  monthlyQuota: 500,         // 仅用于「相当于月额度的百分之多少」这句提示，不算钱
}

export function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** 读预算配置（budget.json），按账号合并覆盖项。 */
export function loadBudgetConfig(here, label) {
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(path.join(here, 'budget.json'), 'utf8')) } catch {}
  const merged = { ...DEFAULTS, ...(cfg.defaults ?? {}) }
  const per = cfg.accounts?.[label]
  if (per && typeof per === 'object') Object.assign(merged, per)
  // 丢掉非数字/非预期的字段，避免配置写错把判断搞乱
  for (const k of ['dailyWarn', 'dailyCritical', 'balanceWarnPercent', 'balanceCriticalPercent', 'monthlyQuota']) {
    if (typeof merged[k] !== 'number' || !Number.isFinite(merged[k]) || merged[k] < 0) merged[k] = DEFAULTS[k]
  }
  return merged
}

/** 一个账号的预算状态：当日已花、已弹过哪些档。 */
export function createBudget(here, acct) {
  const cfgFile = path.join(here, 'budget.json')
  let cfg = loadBudgetConfig(here, acct.label)
  let cfgMtime = 0
  try { cfgMtime = fs.statSync(cfgFile).mtimeMs } catch {}

  // budget.json 改了就热加载（不用重启桥）
  const reloadIfChanged = () => {
    try {
      const m = fs.statSync(cfgFile).mtimeMs
      if (m !== cfgMtime) {
        cfg = loadBudgetConfig(here, acct.label)
        cfgMtime = m
        console.log(`[${new Date().toISOString()}] [${acct.label}] budget.json 已变更，阈值热加载`, {
          dailyWarn: cfg.dailyWarn, dailyCritical: cfg.dailyCritical,
        })
      }
    } catch {}
  }

  const stateFile = path.join(acct.dir, 'budget-state.json')
  let state = { date: beijingToday(), spent: 0, alerted: {} }
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    if (s && s.date === state.date) state = s
  } catch {}

  let dirty = false
  const flush = () => {
    if (!dirty) return
    try {
      fs.mkdirSync(acct.dir, { recursive: true })
      fs.writeFileSync(stateFile, JSON.stringify(state))
      dirty = false
    } catch {}
  }

  // 跨天归零
  const rollover = () => {
    const today = beijingToday()
    if (state.date !== today) {
      state = { date: today, spent: 0, alerted: {} }
      dirty = true
    }
  }

  const log = (...a) => console.log(`[${new Date().toISOString()}] [${acct.label}]`, ...a)

  const popup = (title, body) => {
    const esc = (s) => String(s).replace(/"/g, "'")
    const ps = [
      'Add-Type -AssemblyName PresentationFramework',
      `[System.Windows.MessageBox]::Show("${esc(body)}","${esc(title)}") | Out-Null`,
    ].join('; ')
    try { spawn('powershell.exe', ['-NoProfile', '-Command', ps], { detached: true, stdio: 'ignore' }).unref() } catch {}
  }

  /** 同一档位每天只弹一次窗；日志每次都写。 */
  const alertOnce = (level, title, body) => {
    log(`BUDGET(${level}): ${title} — ${body.replace(/\n/g, ' / ')}`)
    if (state.alerted[level] === state.date) return
    state.alerted[level] = state.date
    dirty = true
    popup(title, body)
  }

  const pct = (n) => (n / cfg.monthlyQuota) * 100

  return {
    /** 每次读配置都先看 budget.json 有没有改（以前 reloadIfChanged 定义了却没人调用）。 */
    get cfg() { reloadIfChanged(); return cfg },
    state,
    /** 给外部（如 TPD 配额）复用的「同档每天只弹一次」告警入口。 */
    alertOnce,
    /** 记一次消耗（积分），并在跨阈值时告警。 */
    addCredit(credit) {
      if (!credit || credit <= 0) return
      reloadIfChanged()
      rollover()
      state.spent = Math.round((state.spent + credit) * 10000) / 10000
      dirty = true

      const { dailyWarn, dailyCritical } = cfg
      if (state.spent >= dailyCritical) {
        alertOnce('daily-crit',
          `积分严重超支 · 账号 ${acct.label.toUpperCase()}`,
          `账号 ${acct.label} 今天已消耗 ${state.spent.toFixed(0)} 积分（北京时区 ${state.date}）。\n` +
          `已超过「严重」阈值 ${dailyCritical}。\n\n` +
          `相当于包月额度（${cfg.monthlyQuota}）的 ${pct(state.spent).toFixed(0)}%。\n` +
          `建议：切到 deepseek-v4.1-flash、缩短上下文、或今天先停。`)
      } else if (state.spent >= dailyWarn) {
        alertOnce('daily-warn',
          `积分预警 · 账号 ${acct.label.toUpperCase()}`,
          `账号 ${acct.label} 今天已消耗 ${state.spent.toFixed(0)} 积分（北京时区 ${state.date}）。\n` +
          `已超过「警告」阈值 ${dailyWarn}。\n\n` +
          `相当于包月额度（${cfg.monthlyQuota}）的 ${pct(state.spent).toFixed(0)}%。\n` +
          `继续跑下去会很快见底。`)
      }
      flush()
    },

    /** 用余额百分比做第二道预警（由签到循环每 30 分钟调一次）。 */
    checkBalance(balance) {
      if (!balance || balance.percent == null) return
      reloadIfChanged()
      const { balanceWarnPercent, balanceCriticalPercent } = cfg
      const p = balance.percent
      if (p <= balanceCriticalPercent) {
        alertOnce('bal-crit',
          `余额告急 · 账号 ${acct.label.toUpperCase()}`,
          `账号 ${acct.label} 剩余 ${balance.remain} / ${balance.size}（${p}%）。\n` +
          `已低于「严重」阈值 ${balanceCriticalPercent}%，随时可能用完。`)
      } else if (p <= balanceWarnPercent) {
        alertOnce('bal-warn',
          `余额偏低 · 账号 ${acct.label.toUpperCase()}`,
          `账号 ${acct.label} 剩余 ${balance.remain} / ${balance.size}（${p}%）。\n` +
          `已低于「警告」阈值 ${balanceWarnPercent}%。`)
      }
    },

    /** 给 /v1/budget 端点用的快照。 */
    snapshot() {
      reloadIfChanged()
      rollover()
      return {
        account: acct.label,
        date: state.date,
        spent: Math.round(state.spent * 100) / 100,
        dailyWarn: cfg.dailyWarn,
        dailyCritical: cfg.dailyCritical,
        usedPercentOfDailyWarn: cfg.dailyWarn > 0 ? Math.round((state.spent / cfg.dailyWarn) * 100) : null,
        equivalentPercentOfMonthlyQuota: Math.round(pct(state.spent) * 10) / 10,
        monthlyQuota: cfg.monthlyQuota,
        balanceWarnPercent: cfg.balanceWarnPercent,
        balanceCriticalPercent: cfg.balanceCriticalPercent,
        alertedToday: Object.keys(state.alerted).filter((k) => state.alerted[k] === state.date),
      }
    },

    flush,
  }
}
