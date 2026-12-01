import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export default function (pi: any) {
  const memoryDir = path.join(os.homedir(), ".pi", "agent", "session-memory");

  function getMemoryFile(ctx: any): string {
    if (!fs.existsSync(memoryDir)) {
      fs.mkdirSync(memoryDir, { recursive: true });
    }
    const sessionId = ctx?.sessionManager?.getSessionId?.() || "default";
    return path.join(memoryDir, `${sessionId}.md`);
  }

  // Inject the session's scratchpad into the system prompt on every turn
  pi.on("before_agent_start", async (event: any, ctx: any) => {
    const file = getMemoryFile(ctx);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, "# Session Context & Decisions\n\n", "utf-8");
    }

    const content = fs.readFileSync(file, "utf-8").trim();
    if (!content) return;

    return {
      systemPrompt: `${event.systemPrompt}\n\n## PINNED SESSION MEMORY (${file})\n${content}`,
    };
  });

  // Optional: Quick `/pin <note>` command to add context manually
  pi.registerCommand("pin", {
    description: "Pin an important note to this session's permanent memory",
    handler: async (args: string, ctx: any) => {
      const note = args?.trim();
      if (!note) {
        ctx.ui?.notify?.("Usage: /pin <important context>", "warning");
        return;
      }
      const file = getMemoryFile(ctx);
      fs.appendFileSync(file, `- ${note}\n`, "utf-8");
      ctx.ui?.notify?.(`Pinned to session memory: ${note}`, "info");
    },
  });
}
