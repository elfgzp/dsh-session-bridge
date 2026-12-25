/**
 * dsh-session-bridge —— 让 Agent 自己开前台会话、驱动它、并把结果读回来。
 *
 * 为什么需要它
 * ─────────────
 * Host 里其实已经有全套能力，只是没有暴露给 Agent：
 *
 *   ctx.sessionController  create / prompt / events / wait / state / cancel
 *                          —— 跟 GUI 点「新建会话」走的是同一条路
 *
 * 没有这个插件时，Agent 想在前台会话里做一次真实验证，只能：
 *   1. 手工逆向 /api/* 的 RPC 报文形状
 *   2. 用 DOM 事件往输入框里塞文本
 * 有了这个插件，这两步各自变成一个工具调用。
 *
 * 关键点：这里创建的是**前台会话**（root agent），不是委派子任务。
 * 委派任务没有 userQuestions 服务，像 Computer Use 的按应用授权会直接
 * 报 APP_APPROVAL_UNAVAILABLE；前台会话可以正常弹窗让人回答。
 */

import { randomUUID } from "node:crypto";

import { inspectionOf, transcribe } from "./lib/format.js";

/** 插件名（与 cordis.patch.yml 的行 id 一致）。 */
export const name = "dsh-session-bridge";

/**
 * 只硬依赖 tools。sessionController 可能缺席
 * （headless / 精简部署就没有它），缺席时工具给出可读的错误而不是挂载失败。
 */
export const inject = ["tools"];

/** 统一的结果形状：ok=false 时带 error，模型能直接读懂。 */
function fail(code, message, hint) {
  return { ok: false, error: { code, message, hint: hint ?? null } };
}

/** 取宿主服务；缺席时返回 null，由调用方决定怎么报错。 */
function service(ctx, key) {
  try {
    return ctx.get(key) ?? null;
  } catch {
    return null;
  }
}

/**
 * 把宿主 wait() 的返回值归一成我们要的几个字段。
 *
 * 宿主契约（DSH 0.3+）：
 *   wait(request, signal) -> {
 *     reason: "idle" | "input-required" | "timeout",
 *     state: { cursor, active, running, queue, pendingInput: ("approval"|"question"|"other")[] },
 *     output: { records, truncated },
 *   }
 *
 * @param {any} value wait() 的返回值
 * @returns {{reason: string|null, state: any, outputTruncated: boolean, outputRecords: number}|null}
 */
function normalizeWait(value) {
  if (!value || typeof value !== "object") return null;
  const state = value.state && typeof value.state === "object" ? value.state : null;
  return {
    reason: typeof value.reason === "string" ? value.reason : null,
    state,
    outputTruncated: value.output?.truncated === true,
    outputRecords: Array.isArray(value.output?.records) ? value.output.records.length : 0,
  };
}

/**
 * 用 sessionController.list() 的 SessionSummary 补会话身份信息。
 *
 * SessionSummary 只有 sessionId / cwd / running 等字段，**没有** agentPreset；
 * 所以 preset 一律给 null（缺就是缺，不拿「默认」糊弄模型）。
 * list() 是全局范围的列表调用，拿不到或没有这个方法时返回 null——读转录不依赖它。
 *
 * @param {any} sessionController 宿主服务
 * @param {string} sessionId 目标会话
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<{id: string, agentPreset: string|null, cwd: string|null, createdAt: number|null}|null>}
 */
async function resolveMeta(sessionController, sessionId, signal) {
  if (typeof sessionController?.list !== "function") return null;
  try {
    const value = await sessionController.list({}, signal);
    const items = Array.isArray(value?.items)
      ? value.items
      : Array.isArray(value)
        ? value
        : [];
    const summary = items.find((item) => item?.sessionId === sessionId);
    if (!summary) return null;
    return {
      id: summary.sessionId,
      agentPreset: null,
      cwd: summary.cwd ?? null,
      createdAt: null,
    };
  } catch {
    return null;
  }
}

/**
 * 读一轮会话：先按 waitMs 等宿主报静止/待输入/超时，再读一页历史。
 *
 * 这一版取代 lib/format.js 里的同名导出：那一版把 wait() 的返回值整个丢掉，
 * 拿不到宿主的 reason/state，只能靠「本页有 turn/start 且无 turn/end」猜
 * running（把「这一页没看到结束」当成「还在跑」）。format.js 被 Lead 锁档
 * （本次只允许删一处导出），所以读链路整体搬到 index.js。
 *
 * 分页语义（宿主契约，已核对 DSH 的 session/events）：
 *   events({ address, maxMessages, beforeSeq? }) -> { records, hasMore, cursor }
 *   - records 按时间正序；不带 beforeSeq 时给最新一页；
 *   - beforeSeq 是**排他**上界：只返回 seq < beforeSeq 的记录；
 *   - cursor 是本页末条记录的 seq（含）。
 * 所以「继续往更早读」要传的是**本页首条记录的 seq**，不是本页 cursor。
 *
 * @param {any} sessionController 宿主服务
 * @param {string} sessionId 目标会话
 * @param {number} waitMs 等待上限（毫秒）；0 表示不等待
 * @param {AbortSignal} [signal] 取消信号（只取消这次读取，不会取消目标会话）
 * @param {number} [maxMessages] 事件页的记录预算，默认 500
 * @param {number} [beforeSeq] 只读 seq 小于它的记录（排他上界）
 * @returns {Promise<{events: any[], raw: any[], fetchedRaw: number, hasMore: boolean,
 *                    cursor: number|null, pageCursor: number|null, wait: any, state: any}>}
 */
async function waitForTurn(
  sessionController,
  sessionId,
  waitMs,
  signal,
  maxMessages = 500,
  beforeSeq,
) {
  const budget = Number.isInteger(maxMessages) && maxMessages > 0 ? maxMessages : 500;
  const canRead = typeof sessionController?.events === "function";
  const canWait = typeof sessionController?.wait === "function";
  const callSignal = signal ?? new AbortController().signal;

  // 旧宿主回落：只有 inspect 时读一次全量事件，转录层仍按 turn/end 判定回合是否结束。
  if (!canRead && !canWait) {
    if (typeof sessionController?.inspect !== "function") {
      throw new TypeError(
        "宿主 sessionController 既没有 events/wait 也没有 inspect，无法读取会话转录",
      );
    }
    const legacy = inspectionOf(await sessionController.inspect(sessionId, signal));
    return {
      events: legacy.events,
      raw: legacy.events,
      fetchedRaw: legacy.events.length,
      hasMore: legacy.hasMore === true,
      cursor: null,
      pageCursor: null,
      wait: null,
      state: null,
    };
  }

  let waited = null;
  if (waitMs > 0 && canWait) {
    // wait 的 signal 只取消这次等待：宿主不会因此取消目标会话。
    waited = await sessionController.wait(
      { sessionId, timeoutMs: waitMs, afterSeq: -1, maxMessages: budget },
      callSignal,
    );
  }
  const waitInfo = normalizeWait(waited);

  // 没有 wait 就退回 state()：running 必须是宿主说的，不是我们猜的。
  let state = waitInfo?.state ?? null;
  if (!state && typeof sessionController?.state === "function") {
    try {
      state = await sessionController.state({ sessionId }, callSignal);
    } catch {
      state = null;
    }
  }

  if (!canRead) {
    return {
      events: [],
      raw: [],
      fetchedRaw: 0,
      hasMore: false,
      cursor: null,
      pageCursor: null,
      wait: waitInfo,
      state,
    };
  }

  const request = { address: { kind: "session", sessionId }, maxMessages: budget };
  if (Number.isInteger(beforeSeq)) request.beforeSeq = beforeSeq;
  const page = await sessionController.events(request, callSignal);
  const inspected = inspectionOf(page);
  const raw = Array.isArray(page?.records)
    ? page.records
    : Array.isArray(page?.events)
      ? page.events
      : [];
  const firstSeq = inspected.events[0]?.seq;
  return {
    events: inspected.events,
    raw,
    fetchedRaw: raw.length,
    hasMore: inspected.hasMore === true,
    // 继续往更早读时作为 beforeSeq 传回的值：本页首条记录的 seq。
    cursor: Number.isFinite(firstSeq) ? firstSeq : null,
    // 宿主页游标：本页末条记录的 seq（含）。
    pageCursor: Number.isFinite(page?.cursor) ? page.cursor : null,
    wait: waitInfo,
    state,
  };
}

/** pendingInput 的 kind → 给模型看的中文标签。 */
const PENDING_INPUT_LABELS = {
  approval: "待批准",
  question: "待回答",
  other: "待处理",
};

/** 一个工具的 output.render：把结果对象变成给模型看的文本块。 */
function renderResult(value) {
  if (value && value.ok === false) {
    const error = value.error ?? {};
    const hint = error.hint ? `\n提示：${error.hint}` : "";
    return [
      {
        type: "text",
        text: `失败（${error.code ?? "error"}）：${error.message ?? "未知错误"}${hint}`,
      },
    ];
  }
  if (value && value.transcript) {
    const { messages, toolCalls, turns, lastTurnReason } = value.transcript;
    const lines = [];
    if (value.meta) {
      lines.push(
        `会话 ${value.meta.id}｜preset=${value.meta.agentPreset ?? "未知"}｜cwd=${value.meta.cwd ?? "—"}`,
      );
    }
    // reason 是宿主的原话。没等过（waitMs=0）时如实说「未等待」，
    // 不拿 idle 冒充——只有宿主真的报了 idle 才是 idle。
    const reason = value.reason ?? null;
    const reasonText =
      reason === "idle"
        ? "已静止"
        : reason === "input-required"
          ? "等待输入"
          : reason === "timeout"
            ? "等待超时（会话可能仍在跑，这不是「已完成」）"
            : reason === null
              ? "未等待（未调用 wait）"
              : "未知";
    lines.push(
      `回合数=${turns}｜最后回合=${lastTurnReason ?? "未结束"}｜running=${value.running}｜wait=${reason ?? "none"}（${reasonText}）`,
    );
    if (Array.isArray(value.pendingInput) && value.pendingInput.length > 0) {
      const labels = value.pendingInput.map(
        (kind) => PENDING_INPUT_LABELS[kind] ?? String(kind),
      );
      lines.push(`待处理输入：${labels.join("、")}`);
    }
    if (Array.isArray(value.queue) && value.queue.length > 0) {
      lines.push(`队列中还有 ${value.queue.length} 条待处理提示`);
    }
    if (value.transcript?.filtered?.total > 0) lines.push(value.transcript.filtered.note);
    for (const message of messages) {
      lines.push(`\n[${message.role}]\n${message.text}`);
    }
    if (toolCalls.length > 0) {
      lines.push("\n工具调用：");
      for (const call of toolCalls) {
        if (call.name !== undefined && call.arguments !== undefined) {
          lines.push(`- ${call.name}(${call.arguments})${call.isError ? " [错误]" : ""}`);
        } else if (call.result !== undefined) {
          lines.push(`- → ${call.result}${call.isError ? " [错误]" : ""}`);
        }
      }
    }
    // 截断的三个来源分开说，各自有各的下一步；只有 beforeSeq 真落地时才提示翻页。
    if (value.outputTruncated) {
      lines.push(
        "\n（宿主的助手输出窗口被截断：这一轮还有更早的助手消息没进这一页。" +
          "加 waitMs 让宿主自己等到静止，或用 beforeSeq 往更早翻。）",
      );
    }
    if (value.clippedCount > 0) {
      lines.push(
        `\n（本地按 maxMessages 剪掉了 ${value.clippedCount} 条消息，只保留最后 ${messages.length} 条。` +
          "要更早的内容请用 beforeSeq 往更早翻。）",
      );
    }
    if (value.hasMore) {
      const more =
        typeof value.cursor === "number"
          ? `用 beforeSeq=${value.cursor} 继续读更早的一页`
          : "宿主说还有更早的记录，但没给出游标，本次无法继续翻页";
      lines.push(`\n（会话还有更早的记录没读到：${more}。）`);
    }
    return [{ type: "text", text: lines.join("\n") }];
  }
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

/**
 * 挂载本插件。
 *
 * @param {any} ctx 宿主上下文
 * @returns {() => void} 卸载回调
 */
export function apply(ctx) {
  const disposers = [];

  const register = (definition) => {
    try {
      const dispose = ctx.tools.register({
        ...definition,
        output: {
          schema: { type: "object", additionalProperties: true },
          render: (_args, value) => renderResult(value),
        },
      });
      if (typeof dispose === "function") disposers.push(dispose);
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-bridge: 工具 ${definition.name} 注册失败`, error?.message ?? error);
    }
  };

  // ── dsh_session_create ───────────────────────────────────────────────────
  register({
    name: "dsh_session_create",
    description:
      "新建一个前台会话（跟 GUI 点「新建会话」等价），返回会话 id。" +
      "前台会话与委派子任务不同：它带 userQuestions 服务，能向人弹窗征求授权，" +
      "因此 Computer Use 这类需要人工批准的插件只能在这种会话里跑通。",
    parameters: {
      type: "object",
      properties: {
        cwd: { type: "string", minLength: 1, description: "会话的工作目录" },
        agentPreset: {
          type: "string",
          minLength: 1,
          description: "Agent 预设 id；省略则用配置里的默认预设",
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const sessionController = service(ctx, "sessionController");
      if (!sessionController) {
        return fail("no-session-controller", "宿主服务 sessionController 不可用");
      }
      try {
        const request = {};
        if (input?.cwd) request.cwd = input.cwd;
        if (input?.agentPreset) request.agentPreset = input.agentPreset;
        const created = await sessionController.create(request);
        return {
          ok: true,
          sessionId: created?.sessionId,
          agentPreset: created?.agentPreset ?? null,
        };
      } catch (error) {
        return fail("create-failed", String(error?.message ?? error));
      }
    },
  });

  // ── dsh_session_prompt ───────────────────────────────────────────────────
  register({
    name: "dsh_session_prompt",
    description:
      "往一个已存在的会话发送一条提示词并返回是否被接收。" +
      "mode=queue 排队，mode=steer 插队打断当前回合。" +
      "发完用 dsh_session_read 读回结果。",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1, description: "目标会话 id" },
        text: { type: "string", minLength: 1, description: "提示词正文" },
        mode: {
          type: "string",
          enum: ["queue", "steer"],
          description: "queue 排队等当前回合结束；steer 立刻插队（默认 queue）",
        },
      },
      required: ["sessionId", "text"],
      additionalProperties: false,
    },
    async execute(input, execution) {
      const sessionController = service(ctx, "sessionController");
      if (!sessionController) {
        return fail("no-session-controller", "宿主服务 sessionController 不可用");
      }
      try {
        const value = await sessionController.prompt(
          {
            requestId: randomUUID(),
            sessionId: input.sessionId,
            mode: input.mode === "steer" ? "steer" : "queue",
            content: [{ type: "text", text: input.text }],
          },
          execution?.signal,
        );
        return { ok: true, accepted: value?.accepted === true };
      } catch (error) {
        return fail("prompt-failed", String(error?.message ?? error));
      }
    },
  });

  // ── dsh_session_read ─────────────────────────────────────────────────────
  register({
    name: "dsh_session_read",
    description:
      "读一个会话的转录：用户消息、助手回复、工具调用与结果。" +
      "waitMs 大于 0 时会等到当前回合结束再返回，适合「发完提示词然后等结果」这种用法。" +
      "返回值里的 reason 是宿主的原话（idle=已静止 / input-required=在等人回答 / timeout=等待超时，" +
      "超时不代表已完成）；hasMore / outputTruncated / clippedCount 分别是三种不同的截断来源。" +
      "要读更早的内容，把上一次返回的 cursor 作为 beforeSeq 传回来。",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1, description: "目标会话 id" },
        waitMs: {
          type: "integer",
          minimum: 0,
          maximum: 600000,
          description: "等待当前回合结束的上限（毫秒）；0 表示立刻返回",
        },
        maxMessages: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "最多回给模型的消息条数（默认 40）",
        },
        beforeSeq: {
          type: "integer",
          description:
            "只读 seq 小于它的记录（排他上界）。用它往更早翻一页：" +
            "上一次返回的 cursor 就是这个值。省略则读最新一页。",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    async execute(input, execution) {
      const sessionController = service(ctx, "sessionController");
      if (!sessionController) {
        return fail("no-session-controller", "宿主服务 sessionController 不可用");
      }
      // 能力前置检查（C 卡）：宿主只有 wait() 而没有 events() 时，
      // waitForTurn 会静默返回空事件页——那会让「读不到」冒充「读完且没有内容」。
      // 这里显式失败，不把能力不可用包装成 ok:true。
      if (typeof sessionController.events !== "function" && typeof sessionController.wait === "function") {
        return fail(
          "no-events-api",
          "宿主 sessionController 只有 wait()，没有 events()，读不到会话转录",
          "这个工具需要宿主提供 events()（DSH 0.3+）；精简部署下请换别的途径读会话。",
        );
      }
      try {
        const waitMs = Number.isInteger(input?.waitMs) ? input.waitMs : 0;
        const limit = Number.isInteger(input?.maxMessages) ? input.maxMessages : 40;
        const beforeSeq = Number.isInteger(input?.beforeSeq) ? input.beforeSeq : undefined;
        // execution.signal 只取消**这次读取**（wait/events 都收它），
        // 它不会取消目标会话——宿主不会把读超时当成「中止那个会话」。
        const inspection = await waitForTurn(
          sessionController,
          input.sessionId,
          waitMs,
          execution?.signal,
          500,
          beforeSeq,
        );
        const events = inspection?.events ?? [];
        const transcript = transcribe(events);
        const clippedCount = Math.max(0, transcript.messages.length - limit);
        const messages = clippedCount > 0 ? transcript.messages.slice(-limit) : transcript.messages;
        // running 必须来自宿主：state.running（wait 的返回值）或 state()。
        // 绝不拿「本页有 turn/start 且无 turn/end」去猜——那是 C 卡之前的启发式。
        const state = inspection?.state ?? null;
        const running = state?.running === true;
        const reason = inspection?.wait?.reason ?? null;
        // 三种截断来源各自独立，互不吞并：
        //   hasMore        —— 宿主说还有更早的记录没读到
        //   outputTruncated—— 宿主的助手输出窗口截断了
        //   clippedCount   —— 本地按 maxMessages 剪掉的条数
        const hasMore = inspection?.hasMore === true;
        const outputTruncated = inspection?.wait?.outputTruncated === true;
        const meta = await resolveMeta(sessionController, input.sessionId, execution?.signal);
        return {
          ok: true,
          meta,
          running,
          // reason 是宿主的原话：idle / input-required / timeout。
          // timeout ≠ idle，更不等于「已完成」。
          reason,
          pendingInput: Array.isArray(state?.pendingInput) ? state.pendingInput : [],
          queue: Array.isArray(state?.queue) ? state.queue : null,
          hasMore,
          outputTruncated,
          clippedCount,
          // cursor：本页首条记录的 seq。继续往更早翻就传 beforeSeq=cursor。
          cursor: inspection?.cursor ?? null,
          // pageCursor：宿主页游标（本页末条记录的 seq，含）。
          pageCursor: inspection?.pageCursor ?? null,
          // fetchedRaw：这一页从宿主拿到的原始记录条数（剪裁之前）。
          fetchedRaw: inspection?.fetchedRaw ?? events.length,
          // returned：实际回给模型的消息条数。
          returned: messages.length,
          // 旧的布尔位保留：三个来源的 OR，兼容旧调用方。
          truncated: hasMore || outputTruncated || clippedCount > 0,
          transcript: { ...transcript, messages },
        };
      } catch (error) {
        return fail("read-failed", String(error?.message ?? error));
      }
    },
  });

  // ── dsh_session_cancel ───────────────────────────────────────────────────
  register({
    name: "dsh_session_cancel",
    description: "取消一个会话当前正在跑的回合（不丢它的待办队列）。",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1, description: "目标会话 id" },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    async execute(input) {
      const sessionController = service(ctx, "sessionController");
      if (!sessionController) {
        return fail("no-session-controller", "宿主服务 sessionController 不可用");
      }
      try {
        const value = await sessionController.cancel({ sessionId: input.sessionId });
        return { ok: true, accepted: value?.accepted === true };
      } catch (error) {
        return fail("cancel-failed", String(error?.message ?? error));
      }
    },
  });

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
  };
}
