// sse-normalize.mjs — 把 WorkBuddy 中转吐出来的流式 chunk 重写成 OpenAI 规范形态。
//
// 背景（2026-10-25，另一个调试窗口的结论 + 本地复现）：
// copilot.tencent.com 的 SSE 有三处不合规范，DSH/pi-ai 的解析器读到就崩
// （「结构非法，必然崩」）：
//   1) tool_calls 的后续分片只有 {function:{arguments}, index}，缺 id 和 type：
//        {"tool_calls":[{"function":{"name":"","arguments":"\"city\": "},"index":0}]}
//      客户端按 id 归属分片时直接对不上；
//   2) 结束片（finish_reason=tool_calls）用旧式 function_call 交差，且 name 是空串：
//        {"function_call":{"name":"","arguments":""}}
//      旧字段 + 空 name = 非法结构；
//   3) 每个分片都混着 function_call:null / tool_calls:[] / extra_fields:null / refusal:""
//      这类空壳字段。
//
// 设计纪律：**任何一步解析失败都原样透传**，绝不因为规范化把流弄坏；
// 只有确有改写时才计数，方便从日志核对命中次数。

/** 每个请求一份状态：按 index 记录已见过的 tool_call id/name。 */
export function newStreamState(requestId, model) {
  return { requestId, model, ids: new Map(), names: new Map(), seq: 0, rewrites: 0, toolCalls: 0 }
}

function isEmptyCall(fc) {
  if (!fc || typeof fc !== 'object') return true
  return !fc.name && !fc.arguments
}

function syntheticId(st, idx) {
  const id = `call_${st.requestId.slice(0, 16)}_${idx}`
  st.ids.set(idx, id)
  return id
}

/** 规范化单个 tool_call 分片。 */
function normalizeToolCall(tc, st, mark) {
  if (!tc || typeof tc !== 'object') return tc
  const out = { ...tc }
  const idx = Number.isInteger(out.index) ? out.index : 0
  out.index = idx
  const first = !st.ids.has(idx)

  if (typeof out.id === 'string' && out.id) {
    st.ids.set(idx, out.id)
  } else if (first) {
    out.id = syntheticId(st, idx) // 首片缺 id：补一个，否则客户端无法归属后续分片
    mark()
  } else {
    delete out.id // 后续分片不带 id 才是规范形态
  }
  if (first && !out.type) {
    out.type = 'function'
    mark()
  }

  const fn = out.function
  if (fn && typeof fn === 'object') {
    const f = { ...fn }
    if (f.name === '' || f.name === null || f.name === undefined) {
      if (first && st.names.has(idx)) f.name = st.names.get(idx) // 首片没名字就用记住的兜底
      else {
        delete f.name // 后续分片的空 name 删掉
        if ('name' in fn) mark()
      }
    } else {
      st.names.set(idx, f.name)
    }
    out.function = f
  }
  st.toolCalls++
  return out
}

/** 规范化一个 delta 对象。 */
export function normalizeDelta(delta, st) {
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return delta
  const out = { ...delta }
  let touched = false
  const mark = () => { touched = true }

  // 旧式 function_call：有内容就转成 tool_calls，空壳直接删
  if ('function_call' in out) {
    const fc = out.function_call
    delete out.function_call
    touched = true
    if (!isEmptyCall(fc)) {
      const idx = st.seq++
      out.tool_calls = [...(out.tool_calls ?? []), {
        id: syntheticId(st, idx),
        type: 'function',
        index: idx,
        function: { name: fc.name || '', arguments: fc.arguments || '' },
      }]
    }
  }
  // 空壳字段
  for (const k of ['extra_fields', 'refusal']) {
    if (k in out && (out[k] === null || out[k] === '')) {
      delete out[k]
      touched = true
    }
  }
  // tool_calls
  if (Array.isArray(out.tool_calls)) {
    if (out.tool_calls.length === 0) {
      delete out.tool_calls
      touched = true
    } else {
      out.tool_calls = out.tool_calls.map((tc) => normalizeToolCall(tc, st, mark))
    }
  }
  if (touched) st.rewrites++
  return out
}

/**
 * 找下一个事件边界，兼容 "\n\n" 和 "\r\n\r\n" 两种 SSE 分隔。
 * 返回 { evt, rest, sepLen }，没有完整事件时 evt 为 null。
 */
export function nextEvent(buf) {
  const i = buf.indexOf('\n\n')
  const j = buf.indexOf('\r\n\r\n')
  if (i < 0 && j < 0) return { evt: null, rest: buf }
  if (j >= 0 && (i < 0 || j < i)) {
    // \r\n\r\n 一定在 \n\n 的位置之前或重合，取更靠前的那个
    return { evt: buf.slice(0, j), rest: buf.slice(j + 4), sepLen: 4 }
  }
  return { evt: buf.slice(0, i), rest: buf.slice(i + 2), sepLen: 2 }
}

/**
 * 重写一个完整 SSE 事件（不含结尾空行）。
 * 返回 { text, json }；解析不了或无需改写时 text 为原文，json 为 null。
 */
export function rewriteEvent(evt, st) {
  const lines = evt.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  const dataLines = []
  let hasOtherLines = false
  for (const l of lines) {
    if (l.startsWith('data:')) dataLines.push(l.slice(5).replace(/^ /, ''))
    else if (l.trim() !== '') hasOtherLines = true
  }
  // 注释行 / event: 行 / 没有 data 的事件：原样透传
  if (dataLines.length === 0 || hasOtherLines) return { text: evt + '\n\n', json: null }

  const payload = dataLines.join('\n')
  if (payload === '[DONE]') return { text: evt + '\n\n', json: null }

  let j
  try { j = JSON.parse(payload) } catch { return { text: evt + '\n\n', json: null } }

  if (j && Array.isArray(j.choices)) {
    for (const ch of j.choices) {
      if (ch && typeof ch === 'object' && ch.delta) ch.delta = normalizeDelta(ch.delta, st)
    }
  }
  return { text: 'data: ' + JSON.stringify(j) + '\n\n', json: j }
}

/** 非流式模式：把规范化后的 chunk 累加成一条完整 message。 */
export function newAccregator() {
  return { content: '', reasoning: '', calls: new Map(), finish: null, usage: null, id: null, created: 0 }
}

export function accumulate(agg, j) {
  if (!j) return
  if (j.usage) agg.usage = j.usage
  if (j.id) agg.id = j.id
  if (j.created) agg.created = j.created
  const ch = j.choices?.[0]
  if (!ch) return
  if (ch.finish_reason) agg.finish = ch.finish_reason
  const d = ch.delta ?? {}
  if (typeof d.content === 'string') agg.content += d.content
  if (typeof d.reasoning_content === 'string') agg.reasoning += d.reasoning_content
  for (const tc of d.tool_calls ?? []) {
    const idx = tc.index ?? 0
    let cur = agg.calls.get(idx)
    if (!cur) {
      cur = { id: tc.id, name: '', args: '' }
      agg.calls.set(idx, cur)
    }
    if (tc.id) cur.id = tc.id
    if (tc.function?.name) cur.name += tc.function.name
    if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments
  }
}

export function buildNonStreamResponse(agg, model) {
  const toolCalls = [...agg.calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, c]) => ({ id: c.id, type: 'function', index: idx, function: { name: c.name, arguments: c.args } }))
  const message = { role: 'assistant', content: agg.content }
  if (agg.reasoning) message.reasoning_content = agg.reasoning
  if (toolCalls.length) message.tool_calls = toolCalls
  return {
    id: agg.id || 'chatcmpl-workbuddy',
    object: 'chat.completion',
    created: agg.created || Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: agg.finish || (toolCalls.length ? 'tool_calls' : 'stop'),
    }],
    usage: agg.usage ?? null,
  }
}
