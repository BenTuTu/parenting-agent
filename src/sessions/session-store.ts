import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentInputItem } from "@openai/agents";

// 会话历史默认落盘到 ./.sessions（本地）。
// Serverless 上代码目录是只读的（Vercel 是 /var/task，连 mkdir 都会 ENOENT/EROFS），
// 所以不能假定一个固定目录可用：启动时按 "SESSIONS_DIR → ./.sessions → /tmp" 逐个试探，
// 全都不行就退化成进程内存，保证"存档失败"永远不会变成一次 500。
// 注意 /tmp 与内存都是实例级的：会话在任何 Serverless 平台上都不跨实例持久化。

type Backend = { kind: "file"; dir: string } | { kind: "memory" };

const TMP_DIR = path.join(os.tmpdir(), "parenting-agent-sessions");
const configuredDir = process.env.SESSIONS_DIR;

const memory = new Map<string, AgentInputItem[]>();
let backend: Backend | null = null;

function assertValidId(sessionId: string): void {
  if (!/^[\w.-]{1,128}$/.test(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`);
  }
}

function canWrite(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function getBackend(): Backend {
  if (backend) {
    return backend;
  }
  const candidates = [
    ...(configuredDir ? [path.resolve(configuredDir)] : []),
    path.resolve(".sessions"),
    TMP_DIR,
  ];
  for (const dir of candidates) {
    if (canWrite(dir)) {
      backend = { kind: "file", dir };
      return backend;
    }
  }
  console.warn(
    "[session-store] 没有可写目录，会话历史改为进程内存存储（进程回收后丢失）",
  );
  backend = { kind: "memory" };
  return backend;
}

function sessionFile(dir: string, sessionId: string): string {
  assertValidId(sessionId);
  return path.join(dir, `${sessionId}.jsonl`);
}

function readLines(file: string): string[] {
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

export function getHistory(sessionId: string): AgentInputItem[] {
  assertValidId(sessionId);
  const store = getBackend();
  if (store.kind === "memory") {
    return [...(memory.get(sessionId) ?? [])];
  }
  return readLines(sessionFile(store.dir, sessionId)).map(
    (line) => JSON.parse(line) as AgentInputItem,
  );
}

export function saveHistory(
  sessionId: string,
  history: AgentInputItem[],
): void {
  assertValidId(sessionId);
  const store = getBackend();
  if (store.kind === "memory") {
    memory.set(sessionId, [...history]);
    return;
  }

  const file = sessionFile(store.dir, sessionId);
  const existingCount = readLines(file).length;
  const newItems = history.slice(existingCount);
  if (newItems.length === 0) {
    return;
  }
  const lines = newItems.map((item) => JSON.stringify(item)).join("\n") + "\n";
  try {
    fs.appendFileSync(file, lines, "utf8");
  } catch (err) {
    // 运行期磁盘变为只读/配额耗尽：降级到内存，别让本轮回复因为存档失败而失败
    console.error("[session-store] 写盘失败，降级为内存存储：", err);
    backend = { kind: "memory" };
    memory.set(sessionId, [...history]);
  }
}

export function clearSession(sessionId: string): void {
  assertValidId(sessionId);
  memory.delete(sessionId);
  const store = getBackend();
  if (store.kind === "file") {
    fs.rmSync(sessionFile(store.dir, sessionId), { force: true });
  }
}

export function listSessions(): string[] {
  const store = getBackend();
  const ids = new Set(memory.keys());
  if (store.kind === "file" && fs.existsSync(store.dir)) {
    for (const name of fs.readdirSync(store.dir)) {
      if (name.endsWith(".jsonl")) {
        ids.add(name.slice(0, -".jsonl".length));
      }
    }
  }
  return [...ids];
}

// 给 /api/health 用：不主动创建目录，只报告已解析的存储形态
export function sessionStoreInfo(): { kind: "file" | "memory" | "unresolved"; dir: string | null } {
  if (!backend) {
    return { kind: "unresolved", dir: null };
  }
  return backend.kind === "file"
    ? { kind: "file", dir: backend.dir }
    : { kind: "memory", dir: null };
}
