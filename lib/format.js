/**
 * dsh-session-bridge 的纯函数层。
 *
 * 这里只放「输入 → 输出」的确定性函数（外加一个只依赖注入进来的
 * sessionController 的轮询等待），不 import 任何宿主包、不碰 ctx。
 * 这样它既可以在插件里复用，也可以被 node:test 直接测试。
 *
 * 约定：本文件所有导出都是具名导出，且自带 JSDoc 说明参数形状。
 */

/** 单条消息最多回给模型多少字符，避免一次读回把上下文撑爆。 */
export const MAX_TEXT = 4000;

/** tool/call 的 arguments 最多回给模型多少字符。 */
export const MAX_ARGS = 1200;

/**
 * user/message 的 source.kind 白名单：只有这里面的 kind 才是「人真的说的话」。
 *
 * 宿主 DSH 会把 <system-reminder> 之类的东西也当成 user/message 注入进来
 * （实测一次 dsh_session_read 会回灌 runtime-context / skill-catalog /
 * time-context 三条，把真正的对话淹没），所以这里做白名单而不是黑名单。
 *
 * agent-message 必须放行：它是别的 agent 用 relay 转发过来的正文
 * （source.form='relay'，source.senderSessionId=<来源会话>），在团队会话里
 * 它就是真实对话的一部分。实测它是最多的一类（150 个会话里 1165 条，
 * Lead 独立扫 1501 个会话统计为 13063 条），若按严格白名单只留 'user'，
 * 团队会话读回来会是空转录。
 *
 * 模块私有：导出的话，A 快照的旧 lib/format.js 没有这个导出，
 * 反向证据会变成 ERR_MODULE_NOT_FOUND 而不是断言失败。
 *
 * @type {ReadonlySet<string>}
 */
const USER_MESSAGE_KINDS = new Set(["user", "agent-message"]);

/**
 * assistant/message 的 source.kind 白名单：只有模型自己产出的才算。
 *
 * @type {ReadonlySet<string>}
 */
const ASSISTANT_MESSAGE_KINDS = new Set(["model"]);

/**
 * 已知会被丢弃的 source.kind，只用于给丢弃计数分类，不参与过滤。
 *
 * 不在集合里的 kind（宿主以后新增的）会进「未识别 kind」段，
 * 这样新 kind 不会被静默吞掉。llm-network-retry 就是实测到的新 kind。
 *
 * @type {ReadonlySet<string>}
 */
const KNOWN_INJECTION_KINDS = new Set([
  "agent-instructions",
  "compact-checkpoint",
  "cua-activity",
  "goal",
  "latest-reminder",
  "model-selection",
  "ptc-mode",
  "repeat-tool-reminder",
  "runtime-context",
  "schedule",
  "session-auto-resume",
  "skill-catalog",
  "skill-invocation",
  "subagent-settled",
  "system-prompt",
  "time-context",
  "tool-goal",
  "tool-jobs",
  "user-approval",
  "working-directory",
]);

/**
 * 从 ContentBlock[] 里抽出纯文本。
 *
 * @param {readonly any[]} content 内容块数组
 * @returns {string} 拼接后的文本；非数组按空处理
 */
function textOf(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

/**
 * 截断长文本，保留头尾并标注省略量。
 *
 * 头留 70%、尾留 20%，中间用一行中文省略标记补齐，这样模型既能看到
 * 开头（通常是结论/标题）也能看到结尾（通常是错误栈尾或结果）。
 *
 * @param {unknown} text 待截断内容；非字符串先 String() 化
 * @param {number} [limit] 目标长度上限，默认 MAX_TEXT
 * @returns {string} 原样或截断后的文本
 */
export function clip(text, limit = MAX_TEXT) {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (value.length <= limit) return value;
  const headEnd = cutBeforeSurrogate(value, Math.floor(limit * 0.7));
  const head = value.slice(0, headEnd);
  // 原来写的是 value.slice(-Math.floor(limit * 0.2))：尾巴长度为 0 时
  // slice(-0) === slice(0)，等于把全文又塞回尾巴，截断上界直接失效。
  // 所以这里显式算起点下标，limit < 5 时尾巴就是空的。
  const tailStart = cutAfterSurrogate(value, value.length - Math.max(0, Math.floor(limit * 0.2)));
  const tail = value.slice(tailStart);
  return `${head}\n…（省略 ${value.length - head.length - tail.length} 字符）…\n${tail}`;
}

/**
 * 把切点挪到代理对之前，保证切出来的两半都是合法 UTF-16。
 *
 * UTF-16 里一个 emoji 占两个 code unit（高代理 + 低代理）。如果切点正好落在
 * 两者之间，切出来的那半就会留下一个孤立代理：JSON.stringify 不会报错，
 * 但写文件 / 渲染时会变成 U+FFFD，看起来像乱码。
 *
 * 语义：切点若劈开了一对代理，就把切点往前挪一个 code unit，
 * 让这一对完整地留在右半边。
 *
 * @param {string} text 原文
 * @param {number} index 期望的切点（code unit 下标）
 * @returns {number} 修正后的切点，保证落在 [0, text.length] 且不劈开代理对
 */
function cutBeforeSurrogate(text, index) {
  const value = typeof text === "string" ? text : String(text ?? "");
  let at = Number.isFinite(index) ? Math.trunc(index) : 0;
  if (at <= 0) return 0;
  if (at >= value.length) return value.length;
  const prev = value.charCodeAt(at - 1);
  const next = value.charCodeAt(at);
  // 高代理 (0xD800–0xDBFF) 后紧跟低代理 (0xDC00–0xDFFF)：切点劈开了这一对。
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    return at - 1;
  }
  return at;
}

/**
 * 把切点挪到代理对之后，保证切出来的两半都是合法 UTF-16。
 *
 * 与 cutBeforeSurrogate 互补：这里用在「尾巴的起点」上——起点必须落在
 * 代理对的**后面**，否则尾巴的第一半会是一个孤立的高代理。
 *
 * @param {string} text 原文
 * @param {number} index 期望的切点（code unit 下标）
 * @returns {number} 修正后的切点，保证落在 [0, text.length] 且不劈开代理对
 */
function cutAfterSurrogate(text, index) {
  const value = typeof text === "string" ? text : String(text ?? "");
  let at = Number.isFinite(index) ? Math.trunc(index) : 0;
  if (at <= 0) return 0;
  if (at >= value.length) return value.length;
  const prev = value.charCodeAt(at - 1);
  const next = value.charCodeAt(at);
  // 高代理 (0xD800–0xDBFF) 后紧跟低代理 (0xDC00–0xDFFF)：切点劈开了这一对。
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    return at + 1;
  }
  return at;
}

/**
 * 把 turn/end 的 reason（一个 {kind:...} 对象）压成短标签。
 *
 * 形状来自宿主的 TurnEndReason：
 *   { kind: "completed" }
 *   { kind: "aborted", reason|cause: { kind: "user" } | "user" }
 *   { kind: "error", error: { message | code } }
 *
 * @param {unknown} reason turn/end 事件里的 data.reason
 * @returns {string|null} 短标签；无法识别时返回 null
 */
export function reasonLabel(reason) {
  if (typeof reason === "string") return reason;
  if (!reason || typeof reason !== "object") return null;
  const kind = typeof reason.kind === "string" ? reason.kind : null;
  if (kind === "aborted") {
    const cause = reason.reason ?? reason.cause;
    const causeKind = cause && typeof cause === "object" ? cause.kind : cause;
    return causeKind ? `aborted(${causeKind})` : "aborted";
  }
  if (kind === "error") {
    const message = reason.error?.message ?? reason.error?.code;
    return message ? `error(${message})` : "error";
  }
  return kind;
}

/**
 * 把一个会话的事件流压成模型能读的转录。
 *
 * @param {readonly any[]} [events] 会话事件
 * @returns {{ messages: any[], toolCalls: any[], turns: number, lastTurnReason: string|null,
 *            filtered: { total: number, byKind: Record<string, number>,
 *                        unknownKinds: Record<string, number>, note: string } }}
 *   messages 只含非空文本；toolCalls 同时收 tool/call 与 tool/result；
 *   turns 取所有 turn/end 的最大 turn；lastTurnReason 取最后一个 turn/end 的标签。
 *   filtered 是新增的可选字段：本次按 source.kind 白名单丢掉了多少条注入消息
 *   （byKind 按 kind 分类计数，unknownKinds 是宿主新增的未知 kind，note 是
 *   给模型看的摘要）。messages/toolCalls/turns/lastTurnReason 的语义不变。
 */
export function transcribe(events) {
  const messages = [];
  const toolCalls = [];
  const filteredKinds = new Map();
  const unknownKinds = new Map();
  let turns = 0;
  let lastTurnReason = null;

  /** 记一笔「因为白名单被丢掉」，按 kind 分类计数。 */
  const countFiltered = (kind) => {
    const key = typeof kind === "string" && kind.length > 0 ? kind : "unknown";
    filteredKinds.set(key, (filteredKinds.get(key) ?? 0) + 1);
  };

  /**
   * 记一笔「被丢掉、且这个 kind 不在已知清单里」。
   * 未知 kind 单独统计，方便宿主新增注入类型时立刻暴露出来，而不是被静默吞掉。
   */
  const countUnknown = (kind) => {
    const key = typeof kind === "string" && kind.length > 0 ? kind : "unknown";
    unknownKinds.set(key, (unknownKinds.get(key) ?? 0) + 1);
    filteredKinds.set(key, (filteredKinds.get(key) ?? 0) + 1);
  };

  for (const event of events ?? []) {
    const type = event?.type;
    const data = event?.data ?? {};
    switch (type) {
      case "user/message": {
        const text = textOf(data.content);
        const kind = sourceKind(data.source);
        if (kind === null) {
          // source 整体缺失（老记录）：按 user 收。
          // 但正文是 <system-reminder>，说明这条其实是宿主注入的上下文，丢掉。
          // 前缀判据**只**作用于没有 source 的记录；有 source 且 kind 在白名单内时
          // 绝不因为前缀被丢。
          if (looksInjected(text)) {
            countFiltered("legacy-system-reminder");
            break;
          }
        } else if (!USER_MESSAGE_KINDS.has(kind)) {
          // 宿主注入（runtime-context / skill-catalog / time-context 等）：丢掉。
          if (KNOWN_INJECTION_KINDS.has(kind)) countFiltered(kind);
          else countUnknown(kind);
          break;
        }
        if (text) messages.push({ role: "user", text: clip(text) });
        break;
      }
      case "assistant/message": {
        const message = data.message ?? {};
        const text = textOf(message.content);
        const kind = sourceKind(message.source);
        // 测量 f：assistant/message 缺 message.source 的条数 = 0，
        // 所以按字面处理——缺 source 即丢弃，计入 unknown-source。
        if (kind === null) {
          countUnknown("unknown-source");
          break;
        }
        if (!ASSISTANT_MESSAGE_KINDS.has(kind)) {
          if (KNOWN_INJECTION_KINDS.has(kind)) countFiltered(kind);
          else countUnknown(kind);
          break;
        }
        if (text) messages.push({ role: "assistant", text: clip(text) });
        break;
      }
      case "system/message": {
        // system-prompt 是宿主自己拼的提示词，不是对话，默认不回给模型。
        countFiltered("system-prompt");
        break;
      }
      case "tool/call": {
        toolCalls.push({
          turn: data.turn,
          step: data.step,
          name: data.name,
          arguments: clip(data.arguments, MAX_ARGS),
        });
        break;
      }
      case "tool/result": {
        const message = data.message ?? {};
        const text = textOf(message.content);
        toolCalls.push({
          turn: data.turn,
          step: data.step,
          name: message.source?.kind === "tool" ? message.source.toolName : undefined,
          result: clip(text, MAX_ARGS),
          isError: message.isError === true,
        });
        break;
      }
      case "turn/end": {
        turns = Math.max(turns, data.turn ?? 0);
        lastTurnReason = reasonLabel(data.reason);
        break;
      }
      default:
        break;
    }
  }
  const byKind = {};
  const entries = [...filteredKinds.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  for (const [kind, count] of entries) byKind[kind] = count;
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  const unknownByKind = {};
  const unknownEntries = [...unknownKinds.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  for (const [kind, count] of unknownEntries) unknownByKind[kind] = count;

  // note 是给模型看的摘要：前缀固定为「已过滤 N 条（」，明细按计数降序。
  // 未知 kind 单独一段「未识别 kind：a:1, b:2」。
  const knownEntries = entries.filter(([kind]) => !unknownKinds.has(kind));
  const parts = [];
  if (knownEntries.length > 0) {
    parts.push(knownEntries.map(([kind, count]) => `${kind}:${count}`).join(", "));
  }
  if (unknownEntries.length > 0) {
    parts.push(`未识别 kind：${unknownEntries.map(([kind, count]) => `${kind}:${count}`).join(", ")}`);
  }
  const note =
    total === 0
      ? "已过滤 0 条"
      : `已过滤 ${total} 条（${parts.join("；")}）`;
  return { messages, toolCalls, turns, lastTurnReason, filtered: { total, byKind, unknownKinds: unknownByKind, note } };
}

/**
 * 取出一条记录的 source.kind；没有可用 kind 时返回 null（老会话）。
 *
 * @param {unknown} source 记录里的 source 字段
 * @returns {string|null} kind 字符串；缺失或类型不对时返回 null
 */
function sourceKind(source) {
  if (!source || typeof source !== "object") return null;
  const kind = source.kind;
  return typeof kind === "string" && kind.length > 0 ? kind : null;
}

/**
 * 正文是不是宿主注入的 <system-reminder> 片段。
 *
 * 测量 b：无 source 的 user/message 总数为 0，没有观察到前导空白，
 * 所以按字面 startsWith 判定，不做 trimStart()。
 *
 * @param {string} text 记录正文
 * @returns {boolean} 以 <system-reminder> 开头时为 true
 */
function looksInjected(text) {
  return typeof text === "string" && text.startsWith("<system-reminder>");
}

/**
 * 把宿主返回的一页历史归一化成转录层要的形状。
 *
 * 当前契约：`events({ address, maxMessages, beforeSeq?, throughSeq? }, signal)`
 * 返回 `{ records: [{ type: 'event', event: SessionWireEvent }], hasMore, cursor }`。
 * 旧版 `inspect()` 直接返回 `{ events: SessionWireEvent[], meta }`。
 * `SessionWireEvent.data` 与旧 inspect 的 event.data 相同，转录层可直接复用。
 *
 * @param {any} page 当前 events 页、旧 inspect 结果或 follow 的 snapshot
 * @returns {{ events: any[], meta: object|null, hasMore: boolean }}
 */
export function inspectionOf(page) {
  const raw = Array.isArray(page?.records) ? page.records
    : Array.isArray(page?.events) ? page.events
    : [];
  const events = raw
    .map((entry) => entry?.event ?? entry)
    .filter((event) => event && typeof event === "object");
  const header = page?.header ?? page?.meta ?? null;
  return {
    events,
    meta: header
      ? {
          id: header.id,
          agentPreset: header.agentPreset ?? null,
          cwd: header.cwd ?? null,
          createdAt: header.createdAt ?? null,
        }
      : null,
    hasMore: page?.hasMore === true,
  };
}
