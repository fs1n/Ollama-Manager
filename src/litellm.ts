// Optional background sync of the local Ollama models into a LiteLLM proxy
// (LITELLM_URL + LITELLM_KEY): registers new models as "ollama/<name>" and
// removes entries this tool created for models that no longer exist.
import type { FetchFn } from "./http";
import { log } from "./http";

interface SyncDetail {
  status: "success" | "skipped" | "failed" | "info";
  message: string;
}

export interface SyncResult {
  time: number;
  success: number;
  failed: number;
  skipped: number;
  details: SyncDetail[];
}

// Entries this tool creates carry the "ollama/" name prefix and the
// model_info.managed_by marker — nothing else in LiteLLM is ever touched.
const PREFIX = "ollama/";
const MANAGED_BY = "ollama-manager";

interface LiteLLMEntry {
  model_name?: unknown;
  litellm_params?: { model?: unknown; api_base?: unknown } | null;
  model_info?: { id?: unknown; managed_by?: unknown } | null;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : "Network error");

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalizeHost(value: string): string {
  return value.replace(/\/+$/, "");
}

export function createLiteLLMSync({
  url,
  key,
  intervalMin,
  ollamaHost,
  fetchFn = fetch as FetchFn,
  timeoutMs = 30_000,
}: {
  url: string;
  key: string;
  intervalMin: number;
  ollamaHost: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}) {
  const enabled = !!(url && key);
  const normalizedHost = normalizeHost(ollamaHost);
  let lastSync: SyncResult | null = null;
  let inProgress = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const headers = (json = false): Record<string, string> => ({
    Authorization: `Bearer ${key}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  });

  // Every read and write gets its own timeout, including reading the body: a
  // hanging proxy or Ollama must never leave a sync (or its inProgress flag) stuck.
  async function fetchText(
    target: string,
    init: RequestInit = {},
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Request timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      const work = (async () => {
        const resp = await fetchFn(target, { ...init, signal: controller.signal });
        const text = await resp.text();
        return { ok: resp.ok, status: resp.status, text };
      })();
      return await Promise.race([work, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function post(path: string, body: unknown) {
    return fetchText(`${url}${path}`, {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify(body),
    });
  }

  async function loadOllamaModels(): Promise<string[]> {
    let res: { ok: boolean; status: number; text: string };
    try {
      res = await fetchText(`${normalizedHost}/api/tags`);
    } catch (e) {
      throw new Error(`Ollama unreachable: ${errorText(e)}`);
    }
    if (!res.ok) throw new Error(`Ollama unreachable: HTTP ${res.status}`);
    const body = parseJson(res.text) as { models?: unknown } | null;
    if (!body || !Array.isArray(body.models)) {
      throw new Error("Ollama returned an invalid model list (no models array)");
    }
    return body.models
      .map((m: { name?: unknown }) => (typeof m?.name === "string" ? m.name : ""))
      .filter(Boolean);
  }

  async function proxyIsEmpty(): Promise<boolean> {
    let res: { ok: boolean; status: number; text: string };
    try {
      res = await fetchText(`${url}/models`, { headers: headers() });
    } catch (e) {
      throw new Error(`LiteLLM /models check failed: ${errorText(e)}`);
    }
    if (res.status !== 200) throw new Error(`LiteLLM /models check failed: HTTP ${res.status}`);
    const body = parseJson(res.text) as { data?: unknown } | null;
    if (!body || !Array.isArray(body.data)) {
      throw new Error("LiteLLM /models check failed: invalid response (no data array)");
    }
    return body.data.length === 0;
  }

  async function loadLiteLLMEntries(): Promise<LiteLLMEntry[]> {
    let res: { ok: boolean; status: number; text: string };
    try {
      res = await fetchText(`${url}/model/info`, { headers: headers() });
    } catch (e) {
      throw new Error(`LiteLLM model list failed: ${errorText(e)}`);
    }
    if (!res.ok) {
      const notLoaded =
        res.text.includes("LLM Model List not loaded") ||
        res.text.includes("LLM Router is not loaded");
      if (res.status === 500 && notLoaded && (await proxyIsEmpty())) return [];
      throw new Error(
        `LiteLLM model list failed: HTTP ${res.status}${res.text ? ` — ${res.text.slice(0, 100)}` : ""}`,
      );
    }
    const body = parseJson(res.text) as { data?: unknown } | null;
    if (!body || !Array.isArray(body.data)) {
      throw new Error("LiteLLM model list failed: invalid response (no data array)");
    }
    return body.data as LiteLLMEntry[];
  }

  const entryName = (entry: LiteLLMEntry) =>
    typeof entry?.model_name === "string" ? entry.model_name : "";

  const apiBaseOf = (entry: LiteLLMEntry) => {
    const apiBase = entry?.litellm_params?.api_base;
    return typeof apiBase === "string" && normalizeHost(apiBase) === normalizedHost;
  };

  const isOurs = (entry: LiteLLMEntry) =>
    entry?.model_info?.managed_by === MANAGED_BY && apiBaseOf(entry);

  const isOlder = (entry: LiteLLMEntry) => {
    const marker = entry?.model_info?.managed_by;
    const model = entry?.litellm_params?.model;
    const name = entryName(entry);
    return (marker === undefined || marker === null) && model === name && apiBaseOf(entry);
  };

  async function sync(): Promise<SyncResult> {
    inProgress = true;
    const result: SyncResult = { time: 0, success: 0, failed: 0, skipped: 0, details: [] };
    const push = (status: SyncDetail["status"], message: string) =>
      result.details.push({ status, message });

    try {
      const ollamaModels = await loadOllamaModels();
      const entries = await loadLiteLLMEntries();
      if (ollamaModels.length === 0) push("info", "No models found in Ollama");

      const existing = new Set(entries.map(entryName).filter(Boolean));

      let aborted = false;
      for (const name of ollamaModels) {
        const fullName = `${PREFIX}${name}`;
        if (existing.has(fullName)) {
          result.skipped++;
          push("skipped", `${name} — already registered`);
          continue;
        }
        try {
          const resp = await post("/model/new", {
            model_name: fullName,
            litellm_params: { model: fullName, api_base: ollamaHost },
            model_info: { managed_by: MANAGED_BY },
          });
          if (resp.ok) {
            result.success++;
            push("success", `Registered ${name}`);
          } else {
            result.failed++;
            push("failed", `${name}: HTTP ${resp.status} — ${resp.text.slice(0, 100)}`);
          }
        } catch (e) {
          result.failed++;
          push("failed", `${name}: ${errorText(e)}`);
          aborted = true;
          break;
        }
      }
      if (aborted) return result;

      // De-registration only touches entries this tool created for this Ollama
      // host, and only while a non-empty Ollama list proves the model is gone.
      const current = new Set(ollamaModels.map((n) => `${PREFIX}${n}`));
      if (ollamaModels.length > 0) {
        for (const entry of entries) {
          const modelName = entryName(entry);
          if (!modelName.startsWith(PREFIX) || current.has(modelName)) continue;
          if (isOurs(entry)) {
            const id = entry.model_info?.id;
            if (typeof id !== "string" || !id) continue;
            try {
              const resp = await post("/model/delete", { id });
              if (resp.ok) {
                push("info", `Removed ${modelName} — no longer in Ollama`);
              } else {
                result.failed++;
                push("failed", `Failed to remove ${modelName}: HTTP ${resp.status}`);
              }
            } catch (e) {
              result.failed++;
              push("failed", `Failed to remove ${modelName}: ${errorText(e)}`);
              break;
            }
          } else if (isOlder(entry)) {
            push(
              "info",
              `Kept ${modelName} — no longer in Ollama; created by an older version, delete it in LiteLLM if stale`,
            );
          }
        }
      }
    } catch (e) {
      push("failed", `Sync error: ${errorText(e)}`);
    } finally {
      inProgress = false;
      result.time = Date.now();
      lastSync = result;
    }
    return result;
  }

  return {
    enabled,
    get inProgress() {
      return inProgress;
    },
    sync,
    status() {
      return {
        enabled,
        url,
        interval: intervalMin,
        inProgress,
        lastSync: lastSync ? { ...lastSync, details: lastSync.details.slice(-50) } : null,
      };
    },
    start(): void {
      if (!enabled || intervalMin <= 0 || timer) return;
      timer = setInterval(() => {
        if (inProgress) return;
        sync().catch((e: Error) =>
          log("error", "LiteLLM scheduled sync failed", { error: e.message }),
        );
      }, intervalMin * 60_000);
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

export type LiteLLMSync = ReturnType<typeof createLiteLLMSync>;

// ---------------------------------------------------------------------------
// Ollaya through LiteLLM's TypeSafe pass-through
//
// LiteLLM (≥ 1.103) forwards everything under /typesafe/* to TYPESAFE_API_BASE
// — not only the decision endpoints. Pointed straight at Ollaya, that also
// hands Ollaya's management API (pull, delete, create, copy) to every LiteLLM
// key holder. The manager's TypeSafe gateway (/api/typesafe/v1/*) only allows
// the three decision endpoints, so that is what LiteLLM should point at.

export type TypesafeState =
  | "litellm-not-configured"
  | "litellm-unreachable"
  | "no-passthrough"
  | "unauthorized"
  | "upstream-error"
  | "other-service"
  | "connected";

export interface TypesafeStatus {
  state: TypesafeState;
  /** Human-readable explanation of `state` */
  detail: string;
  /** Model names LiteLLM's pass-through reports */
  litellmModels: string[];
  /** Model names Ollaya reports on its own /v1/models */
  ollayaModels: string[];
  /**
   * True when LiteLLM's pass-through also reaches Ollaya's native
   * management API (it points at Ollaya directly, not at the gateway).
   */
  managementApiExposed: boolean;
}

/** Model names from a TypeSafe /v1/models body ({models:[{name}]} or {data:[{id}]}). */
export function typesafeModelNames(body: unknown): string[] {
  const b = (body ?? {}) as { models?: unknown; data?: unknown };
  const list = Array.isArray(b.models) ? b.models : Array.isArray(b.data) ? b.data : [];
  return list
    .map((m) => {
      const e = (m ?? {}) as { name?: unknown; id?: unknown };
      return typeof e.name === "string" ? e.name : typeof e.id === "string" ? e.id : "";
    })
    .filter(Boolean);
}

export async function probeTypesafe({
  litellmUrl,
  litellmKey,
  ollayaModels,
  fetchFn = fetch as FetchFn,
  timeoutMs = 5_000,
}: {
  litellmUrl: string;
  litellmKey: string;
  /** What Ollaya itself reports, to recognise it behind LiteLLM */
  ollayaModels: string[];
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<TypesafeStatus> {
  const base: TypesafeStatus = {
    state: "litellm-not-configured",
    detail: "",
    litellmModels: [],
    ollayaModels,
    managementApiExposed: false,
  };
  if (!litellmUrl || !litellmKey) {
    return { ...base, detail: "Set LITELLM_URL and LITELLM_KEY to check the LiteLLM side." };
  }
  const get = (path: string) =>
    fetchFn(`${litellmUrl}${path}`, {
      headers: { Authorization: `Bearer ${litellmKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });

  let resp: Response;
  try {
    resp = await get("/typesafe/v1/models");
  } catch (e) {
    return {
      ...base,
      state: "litellm-unreachable",
      detail: `LiteLLM unreachable: ${errorText(e)}`,
    };
  }
  if (resp.status === 404) {
    return {
      ...base,
      state: "no-passthrough",
      detail: "This LiteLLM has no /typesafe pass-through (added in LiteLLM 1.103).",
    };
  }
  if (resp.status === 401 || resp.status === 403) {
    return { ...base, state: "unauthorized", detail: "LiteLLM rejected LITELLM_KEY." };
  }
  if (!resp.ok) {
    return {
      ...base,
      state: "upstream-error",
      detail: `LiteLLM's pass-through answered HTTP ${resp.status} — TYPESAFE_API_BASE or TYPESAFE_API_KEY on the LiteLLM side is probably wrong.`,
    };
  }
  const litellmModels = typesafeModelNames(await resp.json().catch(() => null));

  // Does the pass-through also reach Ollaya's native management API?
  let managementApiExposed = false;
  try {
    const native = await get("/typesafe/api/tags");
    if (native.ok) {
      const body = (await native.json().catch(() => null)) as { models?: unknown } | null;
      managementApiExposed = Array.isArray(body?.models);
    }
  } catch {
    // unreachable here means not exposed as far as we can tell
  }

  const ours = new Set(ollayaModels);
  const same = litellmModels.length === ours.size && litellmModels.every((name) => ours.has(name));
  return {
    ...base,
    litellmModels,
    managementApiExposed,
    state: same ? "connected" : "other-service",
    detail: same
      ? "LiteLLM's /typesafe pass-through reaches this Ollaya."
      : "LiteLLM's /typesafe pass-through reaches a different TypeSafe service (e.g. the TypeSafe cloud or another Ollaya).",
  };
}
