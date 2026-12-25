# dsh-session-bridge

Let a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agent open
**foreground** sessions, drive them, and read the result back.

## Why

The Host already has everything needed: `ctx.sessionController` can create, prompt,
read events / wait for quiescence and cancel a session. None of it is reachable
from a model tool.

Without this plugin, an agent that wants to verify something in a real foreground
session has to:

1. reverse-engineer the `/api/*` RPC envelope and its `_request` argument shape;
2. poke the DOM to get text into the composer, then read the rendered transcript.

Each of those is one tool call here.

## Tools

| Tool | What it does |
| --- | --- |
| `dsh_session_create` | Create a foreground session. Returns its id. |
| `dsh_session_prompt` | Send a prompt to a session (`queue` or `steer`). |
| `dsh_session_read` | Read a session's transcript. `waitMs` waits for the current turn to finish. |
| `dsh_session_cancel` | Cancel a session's running turn. |

### The web GUI URL

The web GUI address is already available to every session through the runtime
context (`DSH_WEB_URL` and the GUI URL section of the session's environment
block), so this plugin does not hand out a web URL itself.

The former web-URL tool was retired: the Host no longer exposes the
authenticated-URL contract, so the tool could only ever return the
unauthenticated origin while claiming that the token was included. A tool that
reports success for a capability it does not have is worse than no tool at all.

### Tests

```sh
npm test        # node --test test/*.test.mjs
```

`lib/format.js` holds the pure functions (`clip`, `reasonLabel`, `transcribe`,
`inspectionOf`); it imports nothing from the Host, so the suite runs
on plain Node 20 with no dependencies. `test/format.test.mjs` covers the
transcript filtering rules and the surrogate-pair-safe `clip()`.
`test/session-read.test.mjs` drives `dsh_session_read` with a fake
`sessionController` that only exposes the current DSH `events`/`wait`/`state`
contract — it is the regression test for the removed `inspect()` API.

## Foreground vs delegated

This is the part that matters. A **foreground** session is a root agent: it has
the `userQuestions` service, so a plugin that needs human consent can actually
ask. A **delegated** task (a subagent, a workflow agent) does not, and gets:

```
APP_APPROVAL_UNAVAILABLE: Application approval is unavailable in delegated tasks; ask the main task to perform this operation
```

So plugins like [dsh-cua-macos](https://github.com/elfgzp/dsh-cua-macos) can only
be exercised end to end from a foreground session — which is exactly what these
tools create.

## Install

```sh
dsh plugin --profile <profile> add github:elfgzp/dsh-session-bridge
```

Restart DSH afterwards. The plugin has no dependencies.

## Example

```
你手上有一个只能在前台会话里验证的功能。请：
1. 用 dsh_session_create 建一个会话
2. 用 dsh_session_prompt 让它做那件事
3. 用 dsh_session_read（waitMs=120000）把结果读回来
```

## Notes

- `dsh_session_read` truncates long text and returns at most `maxMessages`
  messages (default 40). Read a long session in pieces.
- The transcript includes tool calls and their results, so a session that used
  other tools is still auditable from here.
- `dsh_session_read` needs the Host's `events()` API. A host that only offers
  `wait()` gets an explicit `no-events-api` failure instead of an empty
  transcript that looks like a finished turn.

## License

MIT — see [LICENSE](LICENSE).
