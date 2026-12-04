import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";

const MODELS_JSON_PATH = path.join(os.homedir(), ".pi", "agent", "models.json");
const SETTINGS_JSON_PATH = path.join(os.homedir(), ".pi", "agent", "settings.json");
const DEFAULT_LMSTUDIO_BASE_URL = "http://127.0.0.1:1234/v1";

/** Resolves the provider baseUrl from a parsed models.json root. */
function resolveBaseUrl(existingRoot) {
  return existingRoot?.providers?.lmstudio?.baseUrl || DEFAULT_LMSTUDIO_BASE_URL;
}

// Fallbacks used only when the native /api/v0/models endpoint is unavailable
// (older LM Studio versions) and nothing is saved in models.json.
//
// Auto-managed values are derived from live server metadata:
//   - load target context: provider defaults.loadContextLength
//       (clamped to the model's architecture max)
//   - contextWindow: loaded_context_length when the model is loaded, else the
//       load target — reported to pi for accurate compaction, NEVER persisted
//       as the next load target (a huge loaded context must not stick)
//   - maxTokens: min(max_context_length, max(minMaxTokens, round(contextWindow * maxTokensFraction)))
//
// Per-model manual control: add "pinned": true to a model entry in models.json to
// keep its contextWindow/maxTokens/loadContextLength untouched by sync.
const DEFAULT_LOAD_CONTEXT_LENGTH = 16384;
const DEFAULT_MAX_TOKENS_FRACTION = 0.5;
const DEFAULT_MIN_MAX_TOKENS = 8192;

// Default thinking configuration applied only when a model doesn't define its own overrides
const DEFAULT_THINKING_CONFIG = {
  reasoning: true,
  thinkingFormat: "openai",
  thinkingLevelMap: {
    minimal: null,
    off: "none",
    low: "low",
    medium: "medium",
    high: "xhigh"
  }
};

/**
 * Safely reads and parses a JSON file from disk.
 * Returns { data, error } so callers can abort writes if the user left a syntax typo
 * instead of overwriting their file with a blank object.
 */
function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return { data: {}, error: null };
    }
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) {
      return { data: {}, error: null };
    }
    return { data: JSON.parse(raw), error: null };
  } catch (err) {
    return { data: null, error: err };
  }
}

/**
 * Runs the LM Studio CLI (`lms`) safely across Windows, macOS, and Linux.
 */
function runLms(args) {
  try {
    return execFileSync("lms", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
  } catch (err) {
    // Fallback for Windows when `lms` resolves via a .cmd/.bat shim
    if (process.platform === "win32" && err.code === "ENOENT") {
      const quotedArgs = args.map((arg) =>
        /\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg
      );
      try {
        return execFileSync("lms", quotedArgs, {
          encoding: "utf8",
          shell: true,
          stdio: ["ignore", "pipe", "pipe"]
        }).trim();
      } catch (winErr) {
        const stderr = winErr.stderr ? String(winErr.stderr).trim() : "";
        throw new Error(stderr || winErr.message || `lms ${args.join(" ")} failed`);
      }
    }

    const stderr = err.stderr ? String(err.stderr).trim() : "";
    throw new Error(stderr || err.message || `lms ${args.join(" ")} failed`);
  }
}

/**
 * Queries downloaded local quants from `lms ls --json` when the HTTP server has no active models.
 */
function getLocalModelChoices() {
  try {
    const raw = runLms(["ls", "--json"]);
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed) ? parsed : parsed.models || [];
    return entries
      .map((m) => m.modelKey || m.id || m.path)
      .filter(Boolean)
      .map((id) => ({ value: id, description: "Downloaded local quant" }));
  } catch {
    return [];
  }
}

/**
 * Fetches models from LM Studio with real capacity metadata.
 *
 * Preferred: native REST API `/api/v0/models` (LM Studio >= 0.3.6), which returns
 * max_context_length (architecture limit), loaded_context_length (what the server
 * actually enforces right now), type (llm/vlm/embeddings), and capabilities.
 *
 * Fallback: OpenAI-compatible `/v1/models`, which only exposes ids.
 *
 * Returns [{ id, type, capabilities, maxContextLength, loadedContextLength, loaded }]
 * or null when the server is unreachable.
 */
async function fetchLmStudioModels(baseUrl) {
  // 1. Native API with metadata
  try {
    const response = await fetch(`${baseUrl.replace(/\/v1\/?$/, "")}/api/v0/models`);
    if (response.ok) {
      const data = await response.json();
      const raw = Array.isArray(data.data) ? data.data : [];
      const models = raw
        .filter((m) => m.type !== "embeddings")
        .map((m) => ({
          id: m.id,
          type: m.type === "vlm" ? "vlm" : "llm",
          capabilities: Array.isArray(m.capabilities) ? m.capabilities : [],
          maxContextLength: Number.isFinite(m.max_context_length) && m.max_context_length > 0
            ? m.max_context_length
            : null,
          loadedContextLength: Number.isFinite(m.loaded_context_length) && m.loaded_context_length > 0
            ? m.loaded_context_length
            : null,
          loaded: m.state === "loaded"
        }));
      if (models.length > 0) return models;
      return []; // server reachable, but no models known yet
    }
  } catch {
    // fall through to /v1/models
  }

  // 2. OpenAI-compatible fallback (bare ids, no capacity info)
  try {
    const response = await fetch(`${baseUrl}/models`);
    if (response.ok) {
      const data = await response.json();
      const raw = Array.isArray(data.data) ? data.data : [];
      return raw
        .filter((m) => !/embed/i.test(m.id))
        .map((m) => ({
          id: m.id,
          type: "llm",
          capabilities: [],
          maxContextLength: null,
          loadedContextLength: null,
          loaded: false
        }));
    }
  } catch {
    // server offline
  }

  return null;
}

/**
 * Non-destructively merges updates into ~/.pi/agent/settings.json without touching other keys.
 */
function syncSettingsJson(patch = {}, ctx = null) {
  const { data: current, error } = readJsonSafe(SETTINGS_JSON_PATH);
  if (error) {
    if (ctx) {
      ctx.ui.notify(
        `Skipped updating settings.json due to invalid JSON: ${error.message}`,
        "warning"
      );
    }
    return false;
  }

  const updated = {
    ...current,
    httpIdleTimeoutMs: current.httpIdleTimeoutMs ?? "disabled",
    ...patch
  };

  if (JSON.stringify(current) !== JSON.stringify(updated)) {
    fs.mkdirSync(path.dirname(SETTINGS_JSON_PATH), { recursive: true });
    fs.writeFileSync(SETTINGS_JSON_PATH, JSON.stringify(updated, null, 2) + "\n", "utf8");
  }

  return true;
}

/**
 * Derives per-model capacity values from live server metadata + saved config.
 *
 * Auto-managed fields (contextWindow / maxTokens / loadContextLength) are
 * recomputed on every sync unless the model entry has "pinned": true.
 * The currently-loaded context size is reported via contextWindow but is
 * deliberately NOT reused as the next load target — reloading a model loaded
 * at an oversized context would otherwise reproduce the same OOM crash.
 */
function deriveModelCapacity(model, prev = {}, providerDefaults = {}) {
  const loadContextLength = providerDefaults.loadContextLength ?? DEFAULT_LOAD_CONTEXT_LENGTH;
  const maxTokensFraction = providerDefaults.maxTokensFraction ?? DEFAULT_MAX_TOKENS_FRACTION;
  const minMaxTokens = providerDefaults.minMaxTokens ?? DEFAULT_MIN_MAX_TOKENS;
  const archMax = model.maxContextLength;
  const pinned = prev.pinned === true;

  const clampToArch = (n) => (archMax ? Math.min(n, archMax) : n);

  // Context we ask `lms load` for: explicit pinned intent > provider default.
  // NOT the currently-loaded size (see docstring above).
  let loadTarget = pinned && Number.isFinite(prev.loadContextLength)
    ? prev.loadContextLength
    : loadContextLength;
  loadTarget = clampToArch(loadTarget);

  // What pi should assume for this session: the size the server can actually
  // honor right now (loaded) or the size we will request on load.
  const liveContextWindow = model.loaded && model.loadedContextLength
    ? model.loadedContextLength
    : loadTarget;

  const contextWindow = pinned && Number.isFinite(prev.contextWindow)
    ? prev.contextWindow
    : liveContextWindow;

  const maxTokens = pinned && Number.isFinite(prev.maxTokens)
    ? prev.maxTokens
    : Math.min(clampToArch(Math.max(minMaxTokens, Math.round(contextWindow * maxTokensFraction))), contextWindow);

  const input = model.type === "vlm" ? ["text", "image"] : ["text"];

  return {
    loadContextLength: loadTarget,
    contextWindow,
    maxTokens,
    pinned,
    input
  };
}

/**
 * Non-destructively syncs LM Studio models into ~/.pi/agent/models.json:
 * 1. Preserves all other providers (e.g., Anthropic, OpenRouter) in models.json.
 * 2. Preserves custom provider-level properties on `providers.lmstudio`
 *    (baseUrl, compat, defaults with loadContextLength / maxTokensFraction / minMaxTokens).
 * 3. Derives contextWindow/maxTokens from live server metadata (auto-managed);
 *    manual per-model values only win when the entry has "pinned": true.
 * 4. Skips writing to disk if nothing actually changed.
 */
async function syncModelsToConfig(ctx) {
  const { data: existingRoot, error: readError } = readJsonSafe(MODELS_JSON_PATH);
  if (readError) {
    if (ctx) {
      ctx.ui.notify(
        `Skipped syncing models.json due to invalid JSON: ${readError.message}`,
        "warning"
      );
    }
    return false;
  }

  const existingProviders = existingRoot?.providers ?? {};
  const existingLmStudio = existingProviders.lmstudio ?? {};
  const baseUrl = resolveBaseUrl(existingRoot);

  const liveModels = await fetchLmStudioModels(baseUrl);
  if (liveModels === null) {
    if (ctx) {
      ctx.ui.notify("LM Studio Local Server is offline. Cannot sync models.", "error");
    }
    return false;
  }

  const existingModelsMap = new Map(
    (existingLmStudio.models ?? []).map((m) => [m.id, m])
  );

  const modelList = liveModels.map((model) => {
    const prev = existingModelsMap.get(model.id) ?? {};
    const capacity = deriveModelCapacity(model, prev, existingLmStudio.defaults ?? {});
    // Capacity fields are auto-managed: strip them from the saved entry so stale
    // hardcoded values can't win. "pinned": true opts a model out of auto-sync.
    const { contextWindow: _cw, maxTokens: _mt, loadContextLength: _lc, ...prevRest } = prev;
    return {
      // 1. Extension defaults (auto-managed live capacity)
      name: model.id,
      input: capacity.input,
      contextWindow: capacity.contextWindow,
      maxTokens: capacity.maxTokens,
      loadContextLength: capacity.loadContextLength,
      ...DEFAULT_THINKING_CONFIG,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0
      },
      // 2. Saved customizations — other fields (thinking config, name, etc.)
      //    always take precedence; capacity fields only when pinned
      ...(capacity.pinned
        ? { contextWindow: prev.contextWindow, maxTokens: prev.maxTokens, pinned: true }
        : {}),
      ...prevRest,
      // 3. Always-authoritative fields
      name: prev.name ?? model.id,
      id: model.id
    };
  });

  const configData = {
    ...existingRoot,
    providers: {
      ...existingProviders,
      lmstudio: {
        baseUrl,
        api: "openai-completions",
        apiKey: "lm-studio",
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          maxTokensField: "max_tokens"
        },
        // Keep any manual provider-level overrides (custom baseUrl, compat,
        // defaults { loadContextLength, maxTokensFraction, minMaxTokens }, etc.)
        ...existingLmStudio,
        models: modelList
      }
    }
  };

  // Only write to disk if the resulting config actually changed
  if (JSON.stringify(existingRoot) !== JSON.stringify(configData)) {
    fs.mkdirSync(path.dirname(MODELS_JSON_PATH), { recursive: true });
    fs.writeFileSync(MODELS_JSON_PATH, JSON.stringify(configData, null, 2) + "\n", "utf8");
  }

  if (ctx?.modelRegistry?.refresh) {
    ctx.modelRegistry.refresh();
  }

  return true;
}

export default async function init(pi) {
  await syncModelsToConfig(null);
  syncSettingsJson();

  pi.registerCommand("lmstudio", {
    description: "Manage and switch local LM Studio model states",
    arguments: async () => {
      const { data: existingRoot } = readJsonSafe(MODELS_JSON_PATH);
      const baseUrl =
        existingRoot?.providers?.lmstudio?.baseUrl || DEFAULT_LMSTUDIO_BASE_URL;

      let choices = [];
      const liveModels = await fetchLmStudioModels(baseUrl);
      if (liveModels) {
        const savedMap = new Map(
          (existingRoot?.providers?.lmstudio?.models ?? []).map((m) => [m.id, m])
        );
        choices = liveModels.map((m) => {
          const ctxLen = m.loaded ? m.loadedContextLength : (m.maxContextLength ?? null);
          const ctxLabel = ctxLen ? `${Math.round(ctxLen / 1024)}K ctx` : "ctx ?";
          const caps = m.capabilities.includes("tool_use") ? " tools" : "";
          return {
            value: m.id,
            description: `${m.type.toUpperCase()}${caps} · ${ctxLabel}${m.loaded ? " · loaded" : ""} · ${
              savedMap.has(m.id) ? "saved" : "new"
            }`
          };
        });
      }

      if (choices.length === 0) {
        choices = getLocalModelChoices();
      }

      if (choices.length === 0) {
        choices = [{ value: "error", description: "LM Studio offline or no local models found" }];
      }

      choices.unshift({ value: "--all", description: "Unload every model from memory" });

      return [
        {
          name: "action",
          description: "Action to take",
          required: true,
          choices: [
            { value: "load", description: "Load model to VRAM and set as active" },
            { value: "unload", description: "Unload model / flush VRAM" }
          ]
        },
        {
          name: "model",
          description: "Target model from local disk storage",
          required: false,
          choices
        }
      ];
    },

    handler: async (args, ctx) => {
      let action = "";
      let modelName = "";

      if (Array.isArray(args)) {
        action = args[0] ? String(args[0]) : "";
        modelName = args.slice(1).join(" ");
      } else if (typeof args === "string") {
        const parts = args.trim().split(/\s+/);
        action = parts[0] ? String(parts[0]) : "";
        modelName = parts.slice(1).join(" ");
      } else if (args && typeof args === "object") {
        action = typeof args.action === "string" ? args.action : "";
        modelName = typeof args.model === "string" ? args.model : "";
      }

      action = action.toLowerCase().trim();
      modelName = modelName.trim();

      if (action !== "load" && action !== "unload") {
        ctx.ui.notify("Usage: /lmstudio [load|unload] [model-name]", "error");
        return;
      }

      if (action === "unload") {
        const unloadAll = !modelName || modelName === "--all";
        ctx.ui.notify(
          unloadAll ? "Flushing VRAM: Unloading all models..." : `Unloading ${modelName}...`,
          "info"
        );
        try {
          runLms(unloadAll ? ["unload", "--all"] : ["unload", modelName]);
          await syncModelsToConfig(ctx);
          ctx.ui.notify(
            unloadAll ? "Successfully unloaded all models." : `Successfully unloaded ${modelName}.`,
            "success"
          );
        } catch (err) {
          ctx.ui.notify(`Failed to unload: ${err.message}`, "error");
        }
        return;
      }

      if (!modelName || modelName === "error") {
        ctx.ui.notify("Please specify a valid model name to load.", "error");
        return;
      }

      // Context size to request from `lms load`: derived target (pinned explicit
      // intent or provider default), clamped to the model's architecture max.
      // Deliberately NOT the currently-loaded size — see deriveModelCapacity.
      const { data: existingRoot } = readJsonSafe(MODELS_JSON_PATH);
      const savedModel = existingRoot?.providers?.lmstudio?.models?.find(
        (m) => m.id === modelName
      );
      const providerDefaults = existingRoot?.providers?.lmstudio?.defaults ?? {};
      const liveModels = (await fetchLmStudioModels(resolveBaseUrl(existingRoot))) ?? [];
      const liveMeta = liveModels.find((m) => m.id === modelName);
      const capacity = deriveModelCapacity(
        liveMeta ?? { id: modelName, type: "llm", capabilities: [], maxContextLength: null, loadedContextLength: null, loaded: false },
        savedModel ?? {},
        providerDefaults
      );
      const targetContextWindow = capacity.loadContextLength;

      ctx.ui.notify(
        `Loading ${modelName} (ctx: ${targetContextWindow}) into LM Studio...`,
        "info"
      );

      try {
        runLms([
          "load",
          modelName,
          "--context-length",
          String(targetContextWindow),
          "--identifier",
          modelName,
          "--yes"
        ]);
        ctx.ui.notify(`Model loaded into VRAM: ${modelName}`, "success");

        const synced = await syncModelsToConfig(ctx);
        if (!synced) return;

        const targetModel =
          ctx.modelRegistry?.find?.("lmstudio", modelName) ??
          ctx.modelRegistry?.getAll?.().find(
            (m) => m.provider === "lmstudio" && m.id === modelName
          );

        if (!targetModel) {
          ctx.ui.notify(
            `Synced models.json, but "${modelName}" was not found in Pi's registry. Run /reload if needed.`,
            "warning"
          );
          return;
        }

        const switched = await pi.setModel(targetModel);
        if (switched === false) {
          ctx.ui.notify(`Pi could not switch to "${modelName}" (check provider apiKey).`, "error");
          return;
        }

        syncSettingsJson(
          {
            defaultProvider: "lmstudio",
            defaultModel: modelName
          },
          ctx
        );

        ctx.ui.notify(`Active & default model set to: ${modelName}`, "success");
      } catch (err) {
        ctx.ui.notify(`Error loading "${modelName}": ${err.message}`, "error");
      }
    }
  });
}
