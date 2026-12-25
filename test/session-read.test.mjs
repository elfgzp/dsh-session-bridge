/**
 * dsh_session_read 的回归测试。
 *
 * 宿主 DSH 0.3 的 sessionController 已经没有 inspect()，改用
 *   events({ address, maxMessages }, signal) -> { records: [{ event }], hasMore, cursor }
 *   wait({ sessionId, timeoutMs, afterSeq, maxMessages }, signal)
 *   state({ sessionId }, signal)
 * 这个测试把 dsh_session_read 工具接到一个只提供当前契约的假 controller 上，
 * 因此旧实现（调用 inspect）会稳定地变红。
 *
 * T1–T5 覆盖注入消息过滤（B′ 裁决）：
 *   T1 注入 kind 被丢 / agent-message 保留 / 新 kind 进 unknownKinds
 *   T2 老记录三分支（legacy 普通保留、legacy <system-reminder> 丢弃、
 *      kind:'user' 且以 <system-reminder> 开头必须保留）
 *   T3 assistant 缺 source 的处置（测量 f = 0，按字面丢弃）
 *   T4 emoji 落切点 + limit≥5 黄金对照
 *   T5 计数与渲染（走 definition.execute + definition.output.render）
 *
 * fixture 全部是合成的，不含任何真实会话内容。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../index.js'
import { clip } from '../lib/format.js'

/** 用当前宿主事件形状造一条记录。 */
function record(seq, type, data) {
  return { type: 'event', event: { type, seq, time: seq, data } }
}

/** 用假 ctx 挂载插件并取出指定工具的 execute。 */
async function tool(name) {
  const registered = new Map()
  let logger = []
  const ctx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    get(key) {
      if (key === 'sessionController') return ctx.sessionController
      return undefined
    },
    logger: { warn: (...args) => logger.push(args.join(' ')) },
  }
  const dispose = apply(ctx)
  assert.ok(registered.has(name), `工具 ${name} 未注册`)
  return { definition: registered.get(name), ctx, registered, dispose, logs: () => logger }
}

/** 一个「当前 DSH」的假 controller：故意不提供 inspect。 */
function currentController(events) {
  return {
    calls: [],
    async events(request, signal) {
      this.calls.push(['events', request, signal])
      return {
        cursor: events.at(-1)?.event.seq ?? -1,
        records: events,
        hasMore: false,
      }
    },
    async state(request, signal) {
      this.calls.push(['state', request, signal])
      return { cursor: 0, active: false, running: false, queue: null, pendingInput: [] }
    },
    async wait(request, signal) {
      this.calls.push(['wait', request, signal])
      return {
        reason: 'idle',
        state: { cursor: events.at(-1)?.event.seq ?? -1, running: false, pendingInput: [] },
        output: { records: [], truncated: false },
      }
    },
  }
}

const CONVERSATION = [
  record(0, 'turn/start', { turn: 1 }),
  record(1, 'user/message', { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }),
  record(2, 'tool/call', { turn: 1, step: 1, name: 'read', arguments: '{}' }),
  record(3, 'tool/result', {
    turn: 1, step: 1,
    message: { content: [{ type: 'text', text: '文件内容' }], source: { kind: 'tool', toolName: 'read' } },
  }),
  record(4, 'assistant/message', { message: { content: [{ type: 'text', text: '已经读完了' }], source: { kind: 'model' } } }),
  record(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
]

test('dsh_session_read: 当前宿主 API（无 inspect）能读回转录', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  const controller = currentController(CONVERSATION)
  ctx.sessionController = controller

  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 0, maxMessages: 40 },
    { signal: new AbortController().signal },
  )

  assert.equal(result.ok, true, `期望成功，实际：${JSON.stringify(result)}`)
  assert.equal(result.running, false)
  assert.equal(result.transcript.turns, 1)
  assert.equal(result.transcript.lastTurnReason, 'completed')
  assert.deepEqual(result.transcript.messages.map(m => m.text), ['你好', '已经读完了'])
  assert.deepEqual(result.transcript.toolCalls.map(c => c.name), ['read', 'read'])
  assert.equal(controller.calls.some(([name]) => name === 'events' || name === 'wait'), true,
    '必须使用 events/wait，而不是已移除的 inspect')
  dispose()
})

test('dsh_session_read: waitMs>0 时等待当前回合结束', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  const controller = currentController(CONVERSATION)
  ctx.sessionController = controller

  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 5000, maxMessages: 40 },
    { signal: new AbortController().signal },
  )

  assert.equal(result.ok, true, `期望成功，实际：${JSON.stringify(result)}`)
  assert.equal(controller.calls.some(([name]) => name === 'wait'), true, 'waitMs>0 应使用 wait')
  assert.equal(result.transcript.messages.at(-1).text, '已经读完了')
  dispose()
})

test('dsh_session_read: 会话不存在时返回可读错误而不是崩溃', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = {
    async events() { throw new Error('session "nope" not found') },
    async state() { throw new Error('session "nope" not found') },
    async wait() { throw new Error('session "nope" not found') },
  }
  const result = await definition.execute({ sessionId: 'nope', waitMs: 0 }, {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'read-failed')
  assert.match(result.error.message, /not found/)
  dispose()
})

// ══════════════════════════════════════════════════════════════════════════
// T1–T5：注入消息过滤（B′ 裁决）
// ══════════════════════════════════════════════════════════════════════════

/** 造一条 user/message 事件；kind 省略即「老记录」：没有 source 字段。 */
function userMessage(seq, text, kind) {
  const data = { content: [{ type: 'text', text }], role: 'user', id: `u-${seq}` }
  if (kind !== undefined) {
    data.source = { kind }
  }
  return { type: 'event', event: { type: 'user/message', seq, time: seq, data } }
}

/** 造一条 assistant/message 事件；kind 省略即「缺 source」。 */
function assistantMessage(seq, text, kind) {
  const message = { role: 'assistant', content: [{ type: 'text', text }], id: `a-${seq}` }
  if (kind !== undefined) {
    message.source = { kind }
  }
  return { type: 'event', event: { type: 'assistant/message', seq, time: seq, data: { turn: 1, step: 1, message } } }
}

/** 造一条 system/message 事件（宿主自己拼的提示词）。 */
function systemMessage(seq, text) {
  return {
    type: 'event',
    event: {
      type: 'system/message',
      seq,
      time: seq,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'system',
          content: [{ type: 'text', text }],
          source: { kind: 'system-prompt', sections: [{ name: 'harness:identity', order: -1000 }] },
          id: `s-${seq}`,
        },
      },
    },
  }
}

/** 把一组事件灌进一个假 controller 并读回转录。 */
async function transcribeEvents(events) {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = currentController(events)
  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 0, maxMessages: 500 },
    { signal: new AbortController().signal },
  )
  dispose()
  return result
}

// ── T1：注入 kind 被丢 / agent-message 保留 / 新 kind 进 unknownKinds ──────

test('T1: 注入 kind 被丢掉，agent-message 保留，未知 kind 进 unknownKinds', async () => {
  const events = [
    userMessage(1, '真实的人话', 'user'),
    userMessage(2, '转发过来的真实正文', 'agent-message'),
    userMessage(3, '<system-reminder>\n合成 runtime 注入\n</system-reminder>', 'runtime-context'),
    userMessage(4, '<system-reminder>\n合成 skill 注入\n</system-reminder>', 'skill-catalog'),
    userMessage(5, '<system-reminder>\n合成 time 注入\n</system-reminder>', 'time-context'),
    userMessage(6, '合成的新注入类型', 'llm-network-retry'),
    assistantMessage(7, '模型说的话', 'model'),
  ]

  const result = await transcribeEvents(events)
  const transcript = result.transcript

  assert.deepEqual(
    transcript.messages.map((m) => m.text),
    ['真实的人话', '转发过来的真实正文', '模型说的话'],
    'agent-message 是 relay 转发的真实正文，必须保留',
  )
  assert.equal(transcript.filtered.byKind['runtime-context'], 1)
  assert.equal(transcript.filtered.byKind['skill-catalog'], 1)
  assert.equal(transcript.filtered.byKind['time-context'], 1)
  assert.equal(
    transcript.filtered.unknownKinds['llm-network-retry'],
    1,
    '宿主新增的 kind 要进 unknownKinds，不能被静默吞掉',
  )
  assert.equal(transcript.filtered.total, 4)
})

// ── T2：老记录三分支 ─────────────────────────────────────────────────────

test('T2: 老记录三分支——legacy 保留、legacy <system-reminder> 丢弃、kind:user 带前缀保留', async () => {
  const events = [
    // 分支 1：老记录（无 source），普通正文 → 保留
    userMessage(1, '老会话里真实的人话'),
    // 分支 2：老记录（无 source），正文是 <system-reminder> → 丢弃，计 legacy-system-reminder
    userMessage(2, '<system-reminder>\n合成注入内容\n</system-reminder>'),
    // 分支 3：有 source 且 kind='user'，正文即使以 <system-reminder> 开头也必须保留
    userMessage(3, '<system-reminder>\n用户自己粘的内容\n</system-reminder>', 'user'),
  ]

  const result = await transcribeEvents(events)
  const transcript = result.transcript

  assert.deepEqual(
    transcript.messages.map((m) => m.text),
    ['老会话里真实的人话', '<system-reminder>\n用户自己粘的内容\n</system-reminder>'],
    '前缀判据只作用于无 source 的记录；有 source 且 kind 在白名单内时绝不丢弃',
  )
  assert.equal(transcript.filtered.byKind['legacy-system-reminder'], 1)
  assert.equal(transcript.filtered.total, 1)
})

// ── T3：assistant 缺 source 的处置（测量 f = 0 → 按字面丢弃） ────────────

test('T3: assistant/message 缺 source 时按测量 f=0 的裁决丢弃并计数', async () => {
  const events = [
    assistantMessage(1, '有 source 的模型回复', 'model'),
    assistantMessage(2, '缺 source 的回复'),
  ]

  const result = await transcribeEvents(events)
  const transcript = result.transcript

  assert.deepEqual(
    transcript.messages.map((m) => m.text),
    ['有 source 的模型回复'],
    '测量 f：assistant 缺 message.source 的条数为 0，按字面丢弃',
  )
  assert.equal(transcript.filtered.unknownKinds['unknown-source'], 1)
  assert.equal(transcript.filtered.total, 1)
})

// ── T4：emoji 落切点三输入 + limit≥5 黄金对照 ───────────────────────────

test('T4: clip 在 emoji 落切点时输出合法 UTF-16，且 limit≥5 时与旧实现逐字节相同', () => {
  // 旧实现内联在测试里（不 import 任何新 helper，避免 A 快照反向证据变成
  // ERR_MODULE_NOT_FOUND）。这是本卡的黄金对照基准。
  const oldClip = (text, limit) => {
    const value = typeof text === 'string' ? text : String(text ?? '')
    if (value.length <= limit) return value
    const head = value.slice(0, Math.floor(limit * 0.7))
    const tail = value.slice(-Math.floor(limit * 0.2))
    return `${head}\n…（省略 ${value.length - head.length - tail.length} 字符）…\n${tail}`
  }

  // 三输入：emoji 在中间 / 全是 emoji / emoji 在结尾
  const inputs = [
    '前缀😀中间😀后缀',
    '😀'.repeat(20),
    '结尾😀',
  ]

  for (const text of inputs) {
    for (let limit = 1; limit <= 40; limit += 1) {
      const out = clip(text, limit)
      assert.equal(out.isWellFormed(), true, `limit=${limit} 时切出了非法 UTF-16：${JSON.stringify(out)}`)
      assert.equal(out.includes('�'), false, '不应出现替换字符 U+FFFD')
    }
  }

  // 黄金对照：limit≥5 且切点不在代理对内部时，与旧实现逐字节相同。
  // 排除切点落在代理对内部的输入（那种情况本来就该被修掉）。
  const plainInputs = ['abcdefghijklmnopqrstuvwxyz', '纯中文文本没有任何代理对']
  for (const text of plainInputs) {
    for (let limit = 5; limit <= 200; limit += 1) {
      assert.equal(
        clip(text, limit),
        oldClip(text, limit),
        `limit=${limit} 时与旧实现不一致`,
      )
    }
  }
})

// ── T5：计数与渲染（走 definition.execute + definition.output.render） ─────

test('T5: 过滤计数与渲染——渲染文本含「已过滤 4 条（」且新行在第一条 [user] 之前', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  const events = [
    userMessage(1, '真实的人话', 'user'),
    userMessage(2, '<system-reminder>\n合成 runtime 注入\n</system-reminder>', 'runtime-context'),
    userMessage(3, '<system-reminder>\n合成 skill 注入\n</system-reminder>', 'skill-catalog'),
    userMessage(4, '<system-reminder>\n合成 time 注入\n</system-reminder>', 'time-context'),
    userMessage(5, '合成的新注入类型', 'llm-network-retry'),
    userMessage(6, '转发过来的真实正文', 'agent-message'),
    assistantMessage(7, '模型说的话', 'model'),
  ]
  ctx.sessionController = currentController(events)

  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 0, maxMessages: 500 },
    { signal: new AbortController().signal },
  )
  assert.equal(result.ok, true, `期望成功，实际：${JSON.stringify(result)}`)
  assert.ok(result.transcript.filtered, '转录必须带 filtered 过滤计数')
  assert.equal(result.transcript.filtered.total, 4)
  assert.equal(result.transcript.filtered.byKind['runtime-context'], 1)
  assert.equal(result.transcript.filtered.unknownKinds['llm-network-retry'], 1)

  const rendered = definition.output.render({}, result)
  const text = rendered.map((block) => block.text).join('\n')

  assert.match(text, /已过滤 4 条（/, '渲染文本应含过滤摘要')
  assert.equal(text.includes('合成 runtime 注入'), false, '被丢的注入正文不应出现在渲染里')
  assert.equal(text.includes('合成 skill 注入'), false, '被丢的注入正文不应出现在渲染里')
  assert.equal(text.includes('合成 time 注入'), false, '被丢的注入正文不应出现在渲染里')
  assert.equal(text.includes('合成的新注入类型'), false, '被丢的注入正文不应出现在渲染里')

  const noteIndex = text.indexOf('已过滤 4 条（')
  const firstUserIndex = text.indexOf('[user]')
  assert.ok(noteIndex >= 0, '渲染文本应含过滤摘要行')
  assert.ok(firstUserIndex >= 0, '渲染文本应含 [user] 消息块')
  assert.ok(noteIndex < firstUserIndex, '过滤摘要行必须在第一条 [user] 之前')

  dispose()
})

test('T5: total===0 时渲染不含「已过滤」', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = currentController([
    userMessage(1, '真实的人话', 'user'),
    assistantMessage(2, '模型说的话', 'model'),
  ])

  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 0, maxMessages: 500 },
    { signal: new AbortController().signal },
  )
  assert.ok(result.transcript.filtered, '转录必须带 filtered 过滤计数')
  assert.equal(result.transcript.filtered.total, 0)

  const rendered = definition.output.render({}, result)
  const text = rendered.map((block) => block.text).join('\n')

  assert.equal(text.includes('已过滤'), false, '没有过滤时不应出现「已过滤」字样')
  dispose()
})

// ══════════════════════════════════════════════════════════════════════════
// D1–D7：Host state 与诚实输出（D 卡）
//
// 契约来源（已核对 DSH 0.3 的 dsh-api-session-controller）：
//   wait(request, signal) -> { reason: 'idle'|'input-required'|'timeout',
//                               state: { cursor, active, running, queue, pendingInput[] },
//                               output: { records, truncated } }
//   events(request, signal) -> { records, hasMore, cursor }
//   SessionPageRequest.beforeSeq 是**排他**上界：只返回 seq < beforeSeq 的记录。
//
// fixture 全部是合成的，不含任何真实会话内容。
// ══════════════════════════════════════════════════════════════════════════

/**
 * 一个可编程的假 controller：让测试自己指定 wait 的返回值、events 的分页行为。
 *
 * @param {object} options
 * @param {string} [options.reason] wait 的 reason，默认 'idle'
 * @param {object} [options.state] wait 返回的 state，默认静止
 * @param {boolean} [options.outputTruncated] wait 的 output.truncated
 * @param {Array} [options.pages] events 的分页表：[{records, hasMore}]
 * @param {boolean} [options.legacyPage] events 只认旧的 {events, meta} 形状
 */
function scriptedController(options = {}) {
  const {
    reason = 'idle',
    state = { cursor: 0, active: false, running: false, queue: null, pendingInput: [] },
    outputTruncated = false,
    pages = null,
    legacyPage = false,
  } = options
  const controller = {
    calls: [],
    cancelled: [],
    async wait(request, signal) {
      this.calls.push(['wait', request, signal])
      return {
        reason,
        state,
        output: { records: [], truncated: outputTruncated },
      }
    },
    async state(request, signal) {
      this.calls.push(['state', request, signal])
      return state
    },
    async cancel(request) {
      this.cancelled.push(request)
      return { accepted: true }
    },
    async events(request, signal) {
      this.calls.push(['events', request, signal])
      if (pages) {
        // 宿主语义：seq 随时间递增，越早的记录 seq 越小。
        // beforeSeq 是排他上界：只返回 seq < beforeSeq 的记录。
        // pages 按「新 → 旧」排列；取第一条所有记录都落在上界内的页。
        const bound = Number.isInteger(request.beforeSeq) ? request.beforeSeq : Infinity
        const page = pages.find((p) => p.records.every((r) => r.event.seq < bound))
        if (!page) {
          return { cursor: -1, records: [], hasMore: false }
        }
        return {
          cursor: page.records.at(-1)?.event.seq ?? -1,
          records: page.records,
          hasMore: page.hasMore === true,
        }
      }
      if (legacyPage) {
        return { events: [], meta: null }
      }
      return { cursor: -1, records: [], hasMore: false }
    },
  }
  return controller
}

/** 造一条记录（与本文件顶部的 record() 同形）。 */
function ev(seq, type, data) {
  return { type: 'event', event: { type, seq, time: seq, data } }
}

/** 读一轮，返回工具结果。 */
async function readWith(controller, input) {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = controller
  const result = await definition.execute(
    { sessionId: 'session-test', ...input },
    { signal: new AbortController().signal },
  )
  dispose()
  return result
}

// ── D1：timeout ≠ idle，且 timeout 不得被当成「已完成」 ──────────────────

test('D1: wait 的 reason 透出，timeout 与 idle 严格区分', async () => {
  const idle = await readWith(
    scriptedController({ reason: 'idle' }),
    { waitMs: 1000 },
  )
  assert.equal(idle.ok, true)
  assert.equal(idle.reason, 'idle')

  const timeout = await readWith(
    scriptedController({
      reason: 'timeout',
      state: { cursor: 7, active: true, running: true, queue: null, pendingInput: [] },
    }),
    { waitMs: 1000 },
  )
  assert.equal(timeout.ok, true)
  assert.equal(timeout.reason, 'timeout')
  assert.notEqual(timeout.reason, 'idle', 'timeout 不能与 idle 混为一谈')
  assert.equal(timeout.running, true, 'timeout 时 running 必须仍然是宿主的说法')
})

test('D1b: 渲染文本里 timeout 明说「不是已完成」，且不再出现旧的截断提示', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = scriptedController({
    reason: 'timeout',
    state: { cursor: 7, active: true, running: true, queue: null, pendingInput: [] },
  })
  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 1000 },
    { signal: new AbortController().signal },
  )
  const text = definition.output.render({}, result).map((b) => b.text).join('\n')
  assert.match(text, /timeout/, '渲染里要出现 timeout')
  assert.match(text, /不是「已完成」/, 'timeout 必须明说不能当成已完成')
  assert.equal(
    text.includes('用更小的 maxMessages 或分段读取'),
    false,
    '旧的误导性提示必须消失',
  )
  dispose()
})

// ── D2：pendingInput / queue 透出 ────────────────────────────────────────

test('D2: pendingInput 与 queue 原样透出，渲染给出中文标签', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = scriptedController({
    reason: 'input-required',
    state: {
      cursor: 12,
      active: true,
      running: false,
      queue: [{ id: 'q1', placement: 'queued' }],
      pendingInput: ['approval', 'question'],
    },
  })
  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 1000 },
    { signal: new AbortController().signal },
  )
  assert.equal(result.ok, true)
  assert.equal(result.reason, 'input-required')
  assert.deepEqual(result.pendingInput, ['approval', 'question'])
  assert.equal(result.queue.length, 1)

  const text = definition.output.render({}, result).map((b) => b.text).join('\n')
  assert.match(text, /待批准/, 'approval 要有中文标签')
  assert.match(text, /待回答/, 'question 要有中文标签')
  assert.match(text, /队列中还有 1 条/, '队列长度要透出')
  dispose()
})

// ── D3：hasMore 与 outputTruncated 互相独立 ──────────────────────────────

test('D3: hasMore 与 outputTruncated 是两个独立来源，互不吞并', async () => {
  const both = await readWith(
    scriptedController({
      reason: 'idle',
      outputTruncated: true,
      pages: [{ records: [ev(1, 'turn/end', { turn: 1 })], hasMore: true }],
    }),
    { waitMs: 1000 },
  )
  assert.equal(both.hasMore, true)
  assert.equal(both.outputTruncated, true)
  assert.equal(both.truncated, true, '旧的 truncated 位是三者 OR')

  const onlyHasMore = await readWith(
    scriptedController({
      reason: 'idle',
      outputTruncated: false,
      pages: [{ records: [ev(1, 'turn/end', { turn: 1 })], hasMore: true }],
    }),
    { waitMs: 1000 },
  )
  assert.equal(onlyHasMore.hasMore, true)
  assert.equal(onlyHasMore.outputTruncated, false, '只有 hasMore 时 outputTruncated 必须是 false')
  assert.equal(onlyHasMore.truncated, true)

  const onlyOutput = await readWith(
    scriptedController({
      reason: 'idle',
      outputTruncated: true,
      pages: [{ records: [ev(1, 'turn/end', { turn: 1 })], hasMore: false }],
    }),
    { waitMs: 1000 },
  )
  assert.equal(onlyOutput.hasMore, false, '只有 outputTruncated 时 hasMore 必须是 false')
  assert.equal(onlyOutput.outputTruncated, true)
  assert.equal(onlyOutput.truncated, true)
})

test('D3b: 本地剪裁是第三个独立来源 clippedCount，与前两者互不吞并', async () => {
  const events = [
    ev(1, 'user/message', { content: [{ type: 'text', text: '一' }], source: { kind: 'user' } }),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: '二' }], source: { kind: 'model' } } }),
    ev(3, 'assistant/message', { message: { content: [{ type: 'text', text: '三' }], source: { kind: 'model' } } }),
  ]
  const controller = scriptedController({
    reason: 'idle',
    pages: [{ records: events, hasMore: false }],
  })
  const result = await readWith(controller, { waitMs: 0, maxMessages: 2 })
  assert.equal(result.clippedCount, 1, '本地剪掉的条数要单独报')
  assert.equal(result.returned, 2, '实际返回的条数要单独报')
  assert.equal(result.fetchedRaw, 3, '从宿主拿到的原始条数要单独报')
  assert.equal(result.hasMore, false)
  assert.equal(result.outputTruncated, false)
  assert.equal(result.truncated, true, '本地剪裁也算截断')
})

// ── D4：beforeSeq 翻页两页不重不漏 ────────────────────────────────────────

test('D4: beforeSeq 透传给宿主，往更早翻一页两页不重不漏', async () => {
  // 宿主里 seq 随时间递增，所以「更早的一页」seq 更小。
  const page2 = [
    ev(1, 'user/message', { content: [{ type: 'text', text: '旧页第一句' }], source: { kind: 'user' } }),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: '旧页第二句' }], source: { kind: 'model' } } }),
  ]
  const page1 = [
    ev(10, 'user/message', { content: [{ type: 'text', text: '新页第一句' }], source: { kind: 'user' } }),
    ev(11, 'assistant/message', { message: { content: [{ type: 'text', text: '新页第二句' }], source: { kind: 'model' } } }),
  ]
  const controller = scriptedController({
    reason: 'idle',
    pages: [
      { records: page1, hasMore: true },
      { records: page2, hasMore: false },
    ],
  })

  const first = await readWith(controller, { waitMs: 0, maxMessages: 500 })
  assert.equal(first.ok, true)
  assert.equal(first.hasMore, true)
  assert.deepEqual(
    first.transcript.messages.map((m) => m.text),
    ['新页第一句', '新页第二句'],
  )
  // cursor 是本页首条记录的 seq：往更早翻就传它。
  assert.equal(first.cursor, 10)
  assert.equal(first.pageCursor, 11, '宿主页游标是本页末条记录的 seq（含）')

  const second = await readWith(controller, {
    waitMs: 0,
    maxMessages: 500,
    beforeSeq: first.cursor,
  })
  assert.equal(second.ok, true)
  assert.equal(second.hasMore, false)
  assert.deepEqual(
    second.transcript.messages.map((m) => m.text),
    ['旧页第一句', '旧页第二句'],
    '第二页不能重复第一页的内容，也不能漏',
  )

  // beforeSeq 真的原样传给了宿主。
  const eventsCalls = controller.calls.filter(([name]) => name === 'events')
  assert.equal(eventsCalls.length, 2)
  assert.equal(eventsCalls[0][1].beforeSeq, undefined, '第一次不带 beforeSeq')
  assert.equal(eventsCalls[1][1].beforeSeq, 10, '第二次带上第一页的 cursor')
  assert.deepEqual(eventsCalls[1][1].address, { kind: 'session', sessionId: 'session-test' })
})

test('D4b: hasMore 时渲染提示「用 beforeSeq=<cursor> 继续」', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = scriptedController({
    reason: 'idle',
    pages: [
      {
        records: [ev(10, 'user/message', { content: [{ type: 'text', text: '一' }], source: { kind: 'user' } })],
        hasMore: true,
      },
    ],
  })
  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 0 },
    { signal: new AbortController().signal },
  )
  const text = definition.output.render({}, result).map((b) => b.text).join('\n')
  assert.match(text, /beforeSeq=10/, 'hasMore 时要给出可执行的 beforeSeq')
  dispose()
})

test('D4c: 没有 hasMore 时不得凭空建议 beforeSeq', async () => {
  const { definition, ctx, dispose } = await tool('dsh_session_read')
  ctx.sessionController = scriptedController({
    reason: 'idle',
    pages: [
      {
        records: [ev(10, 'user/message', { content: [{ type: 'text', text: '一' }], source: { kind: 'user' } })],
        hasMore: false,
      },
    ],
  })
  const result = await definition.execute(
    { sessionId: 'session-test', waitMs: 0 },
    { signal: new AbortController().signal },
  )
  const text = definition.output.render({}, result).map((b) => b.text).join('\n')
  assert.equal(text.includes('beforeSeq='), false, '没有更早记录时不该建议翻页')
  dispose()
})

// ── D5：读超时绝不 cancel 目标会话 ───────────────────────────────────────

test('D5: 读超时/取消都不触发 cancel，目标会话不被中止', async () => {
  const controller = scriptedController({ reason: 'timeout' })
  const result = await readWith(controller, { waitMs: 1000 })
  assert.equal(result.ok, true)
  assert.equal(
    controller.cancelled.length,
    0,
    '读超时不得取消目标会话',
  )
  assert.equal(
    controller.calls.some(([name]) => name === 'cancel'),
    false,
    '整个读取链路不允许出现 cancel 调用',
  )
})

test('D5b: wait 抛错时也不 cancel 目标会话', async () => {
  const controller = scriptedController({ reason: 'idle' })
  controller.wait = async () => {
    throw new Error('wait timed out')
  }
  const result = await readWith(controller, { waitMs: 1000 })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'read-failed')
  assert.equal(controller.cancelled.length, 0, 'wait 失败也不得 cancel 目标会话')
})

// ── D6：running 来自宿主，不再用 turn/start 启发式 ──────────────────────

test('D6: running 取宿主的 state.running，不看本页有没有 turn/end', async () => {
  // 这一页有 turn/start、没有 turn/end——旧启发式会说「还在跑」。
  const events = [ev(1, 'turn/start', { turn: 1 })]
  const controller = scriptedController({
    reason: 'idle',
    state: { cursor: 1, active: false, running: false, queue: null, pendingInput: [] },
    pages: [{ records: events, hasMore: false }],
  })
  const result = await readWith(controller, { waitMs: 1000 })
  assert.equal(result.running, false, '宿主说静止就是静止，不能用启发式覆盖')

  const busy = scriptedController({
    reason: 'idle',
    state: { cursor: 1, active: true, running: true, queue: null, pendingInput: [] },
    pages: [{ records: [ev(1, 'turn/end', { turn: 1 })], hasMore: false }],
  })
  const busyResult = await readWith(busy, { waitMs: 1000 })
  assert.equal(busyResult.running, true, '宿主说在跑就是在跑，即使这一页有 turn/end')
})

// ── D7：meta 来自 list()，没有 list 就给 null ─────────────────────────────

test('D7: meta 用 sessionController.list() 的 SessionSummary 补 id/cwd', async () => {
  const controller = scriptedController({ reason: 'idle' })
  controller.list = async () => ({
    items: [{ sessionId: 'session-other', cwd: '/tmp/other' }],
  })
  const hit = scriptedController({ reason: 'idle' })
  hit.list = async () => ({
    items: [
      { sessionId: 'session-other', cwd: '/tmp/other' },
      { sessionId: 'session-test', cwd: '/tmp/target' },
    ],
  })
  const result = await readWith(hit, { waitMs: 0 })
  assert.equal(result.ok, true)
  assert.ok(result.meta, 'list() 能找到会话时必须补 meta')
  assert.equal(result.meta.id, 'session-test')
  assert.equal(result.meta.cwd, '/tmp/target')
  assert.equal(result.meta.agentPreset, null, 'SessionSummary 没有 preset，缺就是缺')

  const noList = await readWith(controller, { waitMs: 0 })
  assert.equal(noList.meta, null, '没有 list() 时 meta 给 null，不留半成品')
})

test('D7b: list() 抛错时不影响读取本身', async () => {
  const controller = scriptedController({ reason: 'idle' })
  controller.list = async () => {
    throw new Error('list unavailable')
  }
  const result = await readWith(controller, { waitMs: 0 })
  assert.equal(result.ok, true, 'list() 失败不能连累读转录')
  assert.equal(result.meta, null)
})

// ══════════════════════════════════════════════════════════════════════════
// D8：beforeSeq 假绿防范（顾问第三次裁决）
//
// 为什么要防假绿：beforeSeq 是**排他**上界（只返回 seq < beforeSeq），
// cursor 是本页**末条**记录的 seq（含）。如果插件传错了游标，一个「只看
// 两条消息不相邻」的弱断言可能照样绿。所以这里用三件套钉死：
//   ① 严格假宿主：真的按 seq < beforeSeq 过滤，不是按「找第一条不匹配」
//   ② 间谍断言：抓插件真正发出去的 beforeSeq
//   ③ 全量 oracle：逐页拼起来必须与「一次全量读」逐项相等
// 再加两条负控：用错的游标（F−1 / cursor）时，oracle 比对**必须失败**。
// ══════════════════════════════════════════════════════════════════════════

/**
 * 严格分页的假宿主。
 *
 * 严格实现宿主的语义：
 *   - eligible = 所有 seq < beforeSeq 的记录（beforeSeq 省略时为全部）
 *   - 返回的页 = eligible 里 seq 最大的至多 pageSize 条（即紧挨着游标往下的一段）
 *   - cursor = 本页末条记录的 seq（含）
 *   - hasMore = eligible 里还有更早的没给
 *
 * @param {object} options
 * @param {Array} options.log 完整事件日志（seq 严格递增唯一）
 * @param {number} [options.pageSize] 每页条数
 */
function strictPagingHost(options) {
  const { log, pageSize = 3 } = options
  const calls = []
  const served = []
  return {
    log,
    calls,
    served,
    async wait() {
      return {
        reason: 'idle',
        state: { cursor: 0, active: false, running: false, queue: null, pendingInput: [] },
        output: { records: [], truncated: false },
      }
    },
    async state() {
      return { cursor: 0, active: false, running: false, queue: null, pendingInput: [] }
    },
    async events(request) {
      calls.push(request)
      const bound = Number.isInteger(request.beforeSeq) ? request.beforeSeq : Infinity
      const eligible = log.filter((r) => r.event.seq < bound)
      const budget = Math.min(pageSize, Number.isInteger(request.maxMessages) ? request.maxMessages : pageSize)
      const records = eligible.slice(-budget)
      const page = {
        cursor: records.length > 0 ? records.at(-1).event.seq : -1,
        records,
        hasMore: eligible.length > records.length,
      }
      served.push({ request, records, page })
      return page
    },
  }
}

/** 造一条带 seq 的消息记录（kind 可选）。 */
function msg(seq, role, text) {
  if (role === 'user') {
    return ev(seq, 'user/message', {
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }
  return ev(seq, 'assistant/message', {
    message: { content: [{ type: 'text', text }], source: { kind: 'model' } },
  })
}

/**
 * 从第一页开始一直往更早翻，翻到 hasMore=false 为止。
 *
 * @returns {Promise<{pages: any[], texts: string[]}>} pages 按读取顺序（新→旧）
 */
async function readAllPages(host, toolMaxMessages = 500) {
  const pages = []
  let beforeSeq
  for (let guard = 0; guard < 20; guard += 1) {
    const result = await readWith(
      host,
      beforeSeq === undefined
        ? { waitMs: 0, maxMessages: toolMaxMessages }
        : { waitMs: 0, maxMessages: toolMaxMessages, beforeSeq },
    )
    assert.equal(result.ok, true, `期望成功，实际：${JSON.stringify(result)}`)
    pages.push(result)
    if (result.hasMore !== true) break
    beforeSeq = result.cursor
  }
  // 读到的顺序是「新 → 旧」；按 seq 升序拼接就是反过来的页序。
  const texts = [...pages].reverse().flatMap((p) => p.transcript.messages.map((m) => m.text))
  return { pages, texts }
}

/** oracle：一次全量读，按 seq 升序取出全部正文。 */
function oracleTexts(log) {
  return log.map((r) => r.event.data.content?.[0]?.text ?? r.event.data.message?.content?.[0]?.text)
}

/** oracle 比对：长度相等且逐项相等。 */
function sameAsOracle(texts, oracle) {
  return texts.length === oracle.length && texts.every((t, i) => t === oracle[i])
}

test('D8: beforeSeq 假绿防范——严格宿主 + 间谍断言 + 全量 oracle 逐项相等', async () => {
  // 夹具：12 条，seq 严格递增唯一；pageSize=3 → 4 页；12 >= 3×3。
  const log = []
  for (let i = 1; i <= 12; i += 1) {
    log.push(msg(i, i % 2 === 1 ? 'user' : 'assistant', `消息${i}`))
  }
  const seqs = log.map((r) => r.event.seq)
  assert.equal(new Set(seqs).size, seqs.length, 'seq 必须唯一')
  assert.deepEqual(
    [...seqs].sort((a, b) => a - b),
    seqs,
    'seq 必须严格递增',
  )
  assert.ok(log.length >= 3 * 3, '夹具必须 >= 3×pageSize')
  assert.ok(3 >= 3, 'maxMessages（页大小）必须 >= 3')

  const host = strictPagingHost({ log, pageSize: 3 })
  const oracle = oracleTexts(log)

  const { pages, texts } = await readAllPages(host)

  // ② 间谍断言：插件发出的 beforeSeq 必须正好是第一页首条记录的 seq。
  const firstPage = host.served[0]
  assert.equal(
    host.served[1].request.beforeSeq,
    firstPage.records[0].event.seq,
    '第二次请求的 beforeSeq 必须等于第一页 records[0].event.seq',
  )
  assert.equal(
    host.served[1].request.beforeSeq,
    pages[0].cursor,
    '第二次请求的 beforeSeq 必须等于工具返回的 cursor',
  )
  assert.equal(host.served[0].request.beforeSeq, undefined, '第一次不带 beforeSeq')

  // ④ 显式断言 page2/page3 非空。
  assert.ok(host.served.length >= 3, `至少要翻出 3 页，实际 ${host.served.length} 页`)
  assert.ok(pages[1].transcript.messages.length > 0, 'page2 不能为空')
  assert.ok(pages[2].transcript.messages.length > 0, 'page3 不能为空')

  // ⑤ 两页 seq 集合无交集；cursor === 本页末条记录的 seq。
  for (let i = 0; i < host.served.length; i += 1) {
    const { records, page } = host.served[i]
    assert.equal(page.cursor, records.at(-1).event.seq, `第 ${i + 1} 页 cursor 必须是末条记录的 seq`)
    assert.equal(
      pages[i].pageCursor,
      page.cursor,
      `第 ${i + 1} 页工具返回的 pageCursor 必须等于宿主 cursor`,
    )
  }
  const page1Seqs = new Set(host.served[0].records.map((r) => r.event.seq))
  const page2Seqs = new Set(host.served[1].records.map((r) => r.event.seq))
  const overlap = [...page1Seqs].filter((s) => page2Seqs.has(s))
  assert.deepEqual(overlap, [], '两页 seq 集合不能有交集')

  // ③ 全量 oracle：逐页按 seq 升序拼接后，长度相等且逐项相等。
  assert.equal(texts.length, oracle.length, '拼接长度必须与 oracle 相等')
  assert.equal(sameAsOracle(texts, oracle), true, '拼接内容必须与 oracle 逐项相等')
  assert.deepEqual(texts, oracle)
})

test('D8b: 负控——用错的游标（F−1 / cursor）时 oracle 比对必须失败', async () => {
  const log = []
  for (let i = 1; i <= 12; i += 1) {
    log.push(msg(i, i % 2 === 1 ? 'user' : 'assistant', `消息${i}`))
  }
  const oracle = oracleTexts(log)

  /**
   * 用一种「翻页游标选法」把整段读完，返回拼起来的正文（按 seq 升序）。
   * @param {(info: {cursor: number, pageCursor: number}) => number} pick 选 next beforeSeq 的规则
   */
  async function traverseWith(pick) {
    const host = strictPagingHost({ log, pageSize: 3 })
    const pages = []
    let bound
    for (let guard = 0; guard < 30; guard += 1) {
      const result = await readWith(
        host,
        bound === undefined
          ? { waitMs: 0, maxMessages: 500 }
          : { waitMs: 0, maxMessages: 500, beforeSeq: bound },
      )
      assert.equal(result.ok, true)
      pages.push(result)
      if (result.hasMore !== true) break
      bound = pick({ cursor: result.cursor, pageCursor: result.pageCursor })
    }
    // 读到的顺序是「新 → 旧」；按 seq 升序拼接就是把页序反过来再摊平。
    return [...pages].reverse().flatMap((p) => p.transcript.messages.map((m) => m.text))
  }

  // 负控 ①：beforeSeq = F−1（F 是第一页首条 seq）。上界差一 → **跳过** seq===F−1。
  const wrong1 = await traverseWith(({ cursor }) => cursor - 1)
  assert.equal(sameAsOracle(wrong1, oracle), false, '负控 F−1 必须让 oracle 比对失败')
  assert.notDeepEqual(wrong1, oracle, 'F−1 策略读到的内容与 oracle 不同')
  // F−1 策略确实漏掉了记录（比 oracle 少），而不是读出多余的。
  assert.ok(wrong1.length < oracle.length, 'F−1 策略应当漏读')

  // 负控 ②：beforeSeq = cursor（页末 seq，含）。上界多含一条 → **重复**读回。
  const wrong2 = await traverseWith(({ pageCursor }) => pageCursor)
  assert.equal(sameAsOracle(wrong2, oracle), false, '负控 cursor 必须让 oracle 比对失败')
  assert.notDeepEqual(wrong2, oracle, 'cursor 策略读到的内容与 oracle 不同')
  // cursor 策略会读出重复内容（条数比 oracle 多）。
  assert.ok(wrong2.length > oracle.length, 'cursor 策略应当重复读')

  // 自证：同一条正确路径（用 cursor=页首）必须与 oracle 完全相等，
  // 否则上面的「负控失败」就没有说服力（可能只是路径本身也坏）。
  const right = await traverseWith(({ cursor }) => cursor)
  assert.equal(sameAsOracle(right, oracle), true, '正确路径必须与 oracle 逐项相等')
  assert.equal(right.length, oracle.length)
})
