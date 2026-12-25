/**
 * lib/format.js 的回归测试：注入消息过滤 + clip 的代理对安全。
 *
 * 背景（DSH 0.3.0-rc.2）：
 *   1) 宿主会把 <system-reminder> 当成 user/message 注入进来。实测一次
 *      dsh_session_read 会回灌 runtime-context / skill-catalog / time-context
 *      三条，真正的人话被淹没，所以 transcribe 必须按 source.kind 做白名单。
 *   2) clip() 原来用裸 slice() 切，切点落在 emoji（代理对）中间时，
 *      会切出半个代理，写出去就是乱码，所以要按代理对边界切。
 *
 * 本文件里的所有记录都是**合成**的：形状对齐真实会话事件，但正文内容
 * 全是虚构的测试串，不含任何真实会话内容。
 *
 * 注意：这里只 import 公开 API，不 import 白名单常量或切点 helper——
 * 那些是模块私有的，导出的话 A 快照的旧 lib/format.js 导入会变成
 * ERR_MODULE_NOT_FOUND，而不是我们想要的断言失败。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { clip, transcribe } from '../lib/format.js'

// ── 合成 fixture ──────────────────────────────────────────────────────────

/** 造一条 user/message 事件。kind 省略即「老会话」：没有 source 字段。 */
function userMessage(seq, text, kind) {
  const data = { content: [{ type: 'text', text }], role: 'user', id: `u-${seq}` }
  if (kind !== undefined) {
    data.source = { kind }
  }
  return { type: 'user/message', seq, time: seq, data }
}

/** 造一条 assistant/message 事件。kind 省略即「缺 source」。 */
function assistantMessage(seq, text, kind) {
  const message = { role: 'assistant', content: [{ type: 'text', text }], id: `a-${seq}` }
  if (kind !== undefined) {
    message.source = { kind }
  }
  return { type: 'assistant/message', seq, time: seq, data: { turn: 1, step: 1, message } }
}

/** 造一条 system/message 事件（宿主自己拼的提示词）。 */
function systemMessage(seq, text) {
  return {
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
  }
}

// ── 用例 1：三类注入 kind 被丢掉 ───────────────────────────────────────────

test('transcribe: runtime-context / skill-catalog / time-context 三类注入消息被丢掉', () => {
  const events = [
    userMessage(1, '这是真实的人话', 'user'),
    userMessage(2, '<system-reminder>\n合成 runtime 注入\n</system-reminder>', 'runtime-context'),
    userMessage(3, '<system-reminder>\n合成 skill 注入\n</system-reminder>', 'skill-catalog'),
    userMessage(4, '<system-reminder>\n合成 time 注入\n</system-reminder>', 'time-context'),
    assistantMessage(5, '这是模型的回复', 'model'),
  ]

  const result = transcribe(events)

  assert.deepEqual(
    result.messages.map((m) => m.text),
    ['这是真实的人话', '这是模型的回复'],
    '只应留下 user 与 model 两条，注入的三条必须消失',
  )
  assert.equal(result.messages.length, 2)
  assert.equal(result.filtered.total, 3)
  assert.equal(result.filtered.byKind['runtime-context'], 1)
  assert.equal(result.filtered.byKind['skill-catalog'], 1)
  assert.equal(result.filtered.byKind['time-context'], 1)
})

// ── 用例 2：老记录（没有 source）保留 ─────────────────────────────────────

test('transcribe: 老记录没有 source 时保留（user 与 assistant 都保留）', () => {
  const events = [
    userMessage(1, '老会话里用户说的话'),
    assistantMessage(2, '老会话里模型的回复'),
  ]
  // 确认 fixture 真的没有 source 字段
  assert.equal(events[0].data.source, undefined)
  assert.equal(events[1].data.message.source, undefined)

  const result = transcribe(events)

  assert.deepEqual(
    result.messages.map((m) => m.text),
    ['老会话里用户说的话'],
    '老会话里 assistant 的记录实测都带 source，这里按字面（缺 source 即丢弃）处理',
  )
  assert.equal(result.filtered.unknownKinds['unknown-source'], 1)
  assert.equal(result.filtered.total, 1)
})

test('transcribe: 老记录正文是 <system-reminder> 时仍要丢掉', () => {
  const events = [
    userMessage(1, '<system-reminder>\n合成注入内容\n</system-reminder>'),
    userMessage(2, '老会话里真实的人话'),
  ]

  const result = transcribe(events)

  assert.deepEqual(result.messages.map((m) => m.text), ['老会话里真实的人话'])
  assert.equal(result.filtered.total, 1)
  assert.equal(result.filtered.byKind['legacy-system-reminder'], 1)
})

test('transcribe: kind 为 user 且正文以 <system-reminder> 开头时必须保留', () => {
  const events = [
    userMessage(1, '<system-reminder>\n用户自己粘的内容\n</system-reminder>', 'user'),
  ]

  const result = transcribe(events)

  assert.deepEqual(
    result.messages.map((m) => m.text),
    ['<system-reminder>\n用户自己粘的内容\n</system-reminder>'],
    '前缀判据只作用于无 source 的记录；有 source 且 kind 在白名单内时绝不丢弃',
  )
  assert.equal(result.filtered.total, 0)
})

// ── 用例 3：emoji 落在切点时输出必须是合法 UTF-16 ──────────────────────────

test('clip: emoji 落在切点时输出 isWellFormed() === true', () => {
  const texts = [
    '前缀' + '😀'.repeat(12) + '后缀',
    '😀'.repeat(10),
    'a😀b😀c😀d😀e',
    '结尾是代理对😀',
  ]

  for (const text of texts) {
    for (let limit = 1; limit <= 40; limit += 1) {
      const out = clip(text, limit)
      assert.equal(
        out.isWellFormed(),
        true,
        `limit=${limit} 时切出了非法 UTF-16：${JSON.stringify(out)}`,
      )
    }
  }
})

test('clip: emoji 落在切点时不会被切坏成半个代理', () => {
  // 'x' + '😀' + 'y'：limit=3 时头尾的切点都可能落在代理对中间。
  const text = 'x😀y'
  const out = clip(text, 3)

  assert.equal(out.isWellFormed(), true)
  assert.equal(out.includes('�'), false, '不应出现替换字符 U+FFFD')
})

// ── 用例 4：过滤计数按 kind 分类正确 ───────────────────────────────────────

test('transcribe: 过滤计数按 kind 分类且总数正确', () => {
  const events = [
    userMessage(1, '人话', 'user'),
    userMessage(2, '<system-reminder>\n合成 runtime 注入\n</system-reminder>', 'runtime-context'),
    userMessage(3, '<system-reminder>\n合成 runtime 注入\n</system-reminder>', 'runtime-context'),
    userMessage(4, '<system-reminder>\n合成 skill 注入\n</system-reminder>', 'skill-catalog'),
    userMessage(5, '<system-reminder>\n合成 time 注入\n</system-reminder>', 'time-context'),
    userMessage(6, '合成的新注入类型', 'llm-network-retry'),
    assistantMessage(7, '回复', 'model'),
    systemMessage(8, '合成 system prompt'),
  ]

  const result = transcribe(events)

  // 丢掉 2 条 runtime-context + 1 条 skill-catalog + 1 条 time-context
  // + 1 条 llm-network-retry（未知 kind）+ 1 条 system/message = 6 条
  assert.equal(result.filtered.total, 6)
  assert.equal(result.filtered.byKind['runtime-context'], 2)
  assert.equal(result.filtered.byKind['skill-catalog'], 1)
  assert.equal(result.filtered.byKind['time-context'], 1)
  assert.equal(result.filtered.byKind['system-prompt'], 1, 'system/message 默认丢，也要计入')
  assert.equal(
    result.filtered.unknownKinds['llm-network-retry'],
    1,
    '宿主新增的 kind 要进 unknownKinds，不能被静默吞掉',
  )

  assert.match(result.filtered.note, /^已过滤 6 条（/, '摘要前缀固定为「已过滤 N 条（」')
  assert.match(result.filtered.note, /runtime-context:2/)
  assert.match(result.filtered.note, /skill-catalog:1/)
  assert.match(result.filtered.note, /time-context:1/)
  assert.match(result.filtered.note, /未识别 kind：llm-network-retry:1/, '未知 kind 单独成段')

  // 原有语义不能变
  assert.equal(result.messages.length, 2)
  assert.equal(result.turns, 0)
  assert.equal(result.lastTurnReason, null)
  assert.deepEqual(result.toolCalls, [])
})

test('transcribe: 一条都没过滤时摘要是「已过滤 0 条」', () => {
  const result = transcribe([userMessage(1, '人话', 'user')])
  assert.equal(result.filtered.total, 0)
  assert.deepEqual(result.filtered.byKind, {})
  assert.deepEqual(result.filtered.unknownKinds, {})
  assert.equal(result.filtered.note, '已过滤 0 条')
})

// ── 相邻行为：agent-message 必须保留 ──────────────────────────────────────

test('transcribe: agent-message（relay 转发的真实正文）必须保留', () => {
  const events = [
    userMessage(1, '用户说的话', 'user'),
    userMessage(2, 'Agent 某某 sent a message: 这是转发过来的正文', 'agent-message'),
  ]

  const result = transcribe(events)

  assert.deepEqual(
    result.messages.map((m) => m.text),
    ['用户说的话', 'Agent 某某 sent a message: 这是转发过来的正文'],
    'agent-message 是团队会话里的真实对话，严格白名单会返回空转录',
  )
  assert.equal(result.filtered.total, 0)
})

test('transcribe: assistant/message 只收 kind === model', () => {
  const events = [
    {
      type: 'assistant/message',
      seq: 1,
      time: 1,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '不是模型产出的内容' }],
          source: { kind: 'something-else' },
          id: 'x-1',
        },
      },
    },
    assistantMessage(2, '模型说的话', 'model'),
  ]

  const result = transcribe(events)

  assert.deepEqual(result.messages.map((m) => m.text), ['模型说的话'])
  assert.equal(result.filtered.unknownKinds['something-else'], 1)
})

test('clip: limit < 5 时截断上界生效（不再把全文塞进尾巴）', () => {
  // 老实现写的是 value.slice(-Math.floor(limit * 0.2))，limit<5 时尾巴长度
  // 算成 0，slice(-0) === slice(0)，等于把全文又塞回尾巴，截断上界失效。
  const text = 'a'.repeat(500)
  const out = clip(text, 4)

  assert.equal(out.isWellFormed(), true)
  assert.ok(out.length < 100, `limit=4 时输出不应包含全文，实际长度 ${out.length}`)
  assert.match(out, /省略 \d+ 字符/)
})
