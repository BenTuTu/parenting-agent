import "dotenv/config";
import express from "express";
import { user, run, Runner } from "@openai/agents";
import { parentingAgent } from "./agent.js";
import { logStep } from "./logger.js";
import {
  buildTraceStart,
  isTracedTool,
  readToolCall,
  summarizeResult,
  type ToolTrace,
} from "./tool-trace.js";
import {
  getHistory,
  saveHistory,
  clearSession,
  listSessions,
  sessionStoreInfo,
} from "./sessions/session-store.js";
import { wikiPageCount } from "./tools/wiki.js";

const app = express();
app.use(express.json());

// 跨域白名单（逗号分隔），例如 CORS_ORIGINS=https://bentutu.github.io
// 默认放行：文档站（GitHub Pages）与本地 Rspress dev server；其余来源需显式配置。
const corsOrigins = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .concat([
    "https://bentutu.github.io",
    // 本地文档站固定 5173；Playground 在「设置」里填远端地址时走跨域
    "http://localhost:5173",
    "http://127.0.0.1:5173",
  ])
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (corsOrigins.includes("*") || corsOrigins.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    // https 页面访问 localhost 等私有网络地址时，Chrome 的预检要求此头
    res.setHeader("Access-Control-Allow-Private-Network", "true");
  }
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

// 部署自检：只报告"配置是否存在"，不泄露密钥内容。
app.get("/api/health", (_req, res) => {
  const hasKey = Boolean(process.env.OPENAI_API_KEY);
  res.status(hasKey ? 200 : 503).json({
    ok: hasKey,
    model: process.env.MODEL_NAME ?? "gpt-5.6-sol",
    env: {
      OPENAI_API_KEY: hasKey,
      OPENAI_BASE_URL: Boolean(process.env.OPENAI_BASE_URL),
      CORS_ORIGINS: Boolean(process.env.CORS_ORIGINS),
    },
    wikiPages: wikiPageCount,
    sessions: listSessions().length,
    sessionStore: sessionStoreInfo(),
    runtime: {
      node: process.version,
      cwd: process.cwd(),
      region: process.env.VERCEL_REGION ?? null,
      serverless: Boolean(process.env.VERCEL),
    },
  });
});

app.get("/", (_req, res) => {
  res.json({
    name: "parenting-agent",
    endpoints: [
      "POST /api/agent/chat",
      "DELETE /api/agent/chat/:sessionId",
      "GET /api/health",
    ],
  });
});

app.post("/api/agent/chat", async (req, res) => {
  const { sessionId, message, stream, verbose } = req.body ?? {};
  if (typeof sessionId !== "string" || typeof message !== "string") {
    res
      .status(400)
      .json({ error: "sessionId and message are required strings" });
    return;
  }
  try {
    logStep(`run_start: session=${sessionId}`, message);
    const startedAt = Date.now();
    const input = [...getHistory(sessionId), user(message)];

    if (stream === true) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();

      const send = (payload: unknown) =>
        res.write(`data: ${JSON.stringify(payload)}\n\n`);

      // 工具事件必须按单次运行订阅：parentingAgent 是模块单例，用 agent.on 会让并发
      // 请求的工具事件串流到别的客户端的响应里。Runner 实例的作用域就是这一次运行。
      const traceEnabled = verbose === true;
      const runner = new Runner();
      const pending = new Map<string, ToolTrace>();

      const onToolStart = (
        _ctx: unknown,
        _agent: unknown,
        tool: { name: string },
        details: unknown,
      ) => {
        if (!isTracedTool(tool.name)) return;
        const { callId, args } = readToolCall(details);
        const trace = buildTraceStart(callId, tool.name, args);
        pending.set(callId, trace);
        send({
          tool: {
            phase: "start",
            callId,
            name: tool.name,
            arguments: trace.args,
          },
        });
      };

      const onToolEnd = (
        _ctx: unknown,
        _agent: unknown,
        tool: { name: string },
        result: string,
        details: unknown,
      ) => {
        if (!isTracedTool(tool.name)) return;
        const { callId } = readToolCall(details);
        pending.delete(callId);
        send({
          tool: {
            phase: "end",
            callId,
            name: tool.name,
            result: summarizeResult(tool.name, result ?? ""),
          },
        });
      };

      if (traceEnabled) {
        runner.on("agent_tool_start", onToolStart);
        runner.on("agent_tool_end", onToolEnd);
      }

      try {
        const result = await runner.run(parentingAgent, input, {
          stream: true,
        });
        for await (const chunk of result.toTextStream()) {
          send({ delta: chunk });
        }
        await result.completed;
        saveHistory(sessionId, result.history);
        logStep(`run_end: session=${sessionId}`, {
          durationMs: Date.now() - startedAt,
          historyItems: result.history.length,
          streamed: true,
        });
        send({ done: true, sessionId });
      } finally {
        if (traceEnabled) {
          runner.off("agent_tool_start", onToolStart);
          runner.off("agent_tool_end", onToolEnd);
        }
      }
      res.end();
      return;
    }

    const result = await run(parentingAgent, input);
    saveHistory(sessionId, result.history);
    logStep(`run_end: session=${sessionId}`, {
      durationMs: Date.now() - startedAt,
      historyItems: result.history.length,
    });
    res.json({ sessionId, reply: result.finalOutput });
  } catch (err) {
    logStep(`run_error: session=${sessionId}`, String(err));
    console.error(err);
    // 最常见的线上故障是环境变量没配到当前环境（或配置后没重新部署），
    // 这里把这一类错误单独点出来，避免只看到一句 Agent run failed。
    const detail = err instanceof Error ? err.message : String(err);
    const configIssue =
      /Missing credentials|OPENAI_API_KEY|Incorrect API key|401|unauthorized/i.test(
        detail,
      );
    const payload = {
      error: "Agent run failed",
      ...(configIssue
        ? {
            hint: "模型凭证缺失或无效：确认 OPENAI_API_KEY / OPENAI_BASE_URL 已在 Vercel 当前环境配置，并重新部署。",
          }
        : {}),
    };
    if (res.headersSent) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      res.end();
    } else {
      res.status(500).json(payload);
    }
  }
});

app.delete("/api/agent/chat/:sessionId", (req, res) => {
  clearSession(req.params.sessionId);
  res.json({ ok: true });
});

const port = Number(process.env.PORT ?? 3000);

// Vercel 会把默认导出的 Express app 包成一个 Function，不需要（也不应该）自己监听端口。
// 本地 `pnpm dev` / `tsx src/server.ts` 仍然走 app.listen。
export default app;

if (!process.env.VERCEL) {
  app.listen(port, () => {
    console.log(`parenting-agent server listening on http://localhost:${port}`);
  });
}
