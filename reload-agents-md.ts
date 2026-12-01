import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const agentsPath = path.join(os.homedir(), ".pi", "agent", "AGENTS.md");

  pi.on("before_agent_start", async (event) => {
    if (!fs.existsSync(agentsPath)) return;

    const notes = fs.readFileSync(agentsPath, "utf-8").trim();
    if (!notes) return;

    return {
      systemPrompt: `${event.systemPrompt}\n\n# Live Global Notes\n${notes}`,
    };
  });
}
