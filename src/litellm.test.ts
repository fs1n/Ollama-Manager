import { describe, expect, test } from "bun:test";
import type { FetchFn } from "./http";
import { createLiteLLMSync, probeTypesafe, typesafeModelNames } from "./litellm";

interface InfoEntry {
  model_name?: string;
  litellm_params?: { model?: string; api_base?: string };
  model_info?: { id?: string; managed_by?: string };
}

interface Call {
  url: string;
  body?: unknown;
  method: string;
  auth?: string | null;
}

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      url,
      body,
      method: init.method || "GET",
      auth: new Headers(init.headers).get("authorization"),
    });
    return handler(url, init);
  };
  return { fetchFn, calls };
}

function fakeLiteLLM({
  ollamaModels = [],
  info = [],
  onNew,
  onDelete,
  infoResponse,
  modelsResponse,
  tagsResponse,
}: {
  ollamaModels?: string[];
  info?: InfoEntry[];
  onNew?: (name: string) => Response | Promise<Response>;
  onDelete?: (id: string) => Response | Promise<Response>;
  infoResponse?: () => Response | Promise<Response>;
  modelsResponse?: () => Response | Promise<Response>;
  tagsResponse?: () => Response | Promise<Response>;
}) {
  return mockFetch((url, init) => {
    if (url === "http://ollama/api/tags") {
      return tagsResponse
        ? tagsResponse()
        : Response.json({ models: ollamaModels.map((name) => ({ name })) });
    }
    if (url === "http://litellm/model/info") {
      return infoResponse ? infoResponse() : Response.json({ data: info });
    }
    if (url === "http://litellm/models") {
      return modelsResponse ? modelsResponse() : Response.json({ data: [] });
    }
    if (url === "http://litellm/model/new") {
      const name = (JSON.parse(String(init.body)) as { model_name: string }).model_name;
      return onNew ? onNew(name) : Response.json({});
    }
    if (url === "http://litellm/model/delete") {
      const id = (JSON.parse(String(init.body)) as { id: string }).id;
      return onDelete ? onDelete(id) : Response.json({});
    }
    return new Response("", { status: 404 });
  });
}

const base = { url: "http://litellm", key: "k", intervalMin: 30, ollamaHost: "http://ollama" };

const messages = (result: { details: { status: string; message: string }[] }) =>
  result.details.map((d) => `${d.status}: ${d.message}`).join("\n");

describe("LiteLLM sync", () => {
  test("registers missing models with the marker and skips names that exist from any origin", async () => {
    const { fetchFn, calls } = fakeLiteLLM({
      ollamaModels: ["llama3:latest", "qwen3:8b"],
      info: [
        {
          model_name: "ollama/llama3:latest",
          litellm_params: { model: "openai/gpt-4o" },
          model_info: { id: "hand-added" },
        },
      ],
    });
    const sync = createLiteLLMSync({ ...base, fetchFn });
    const result = await sync.sync();
    expect(result).toMatchObject({ success: 1, skipped: 1, failed: 0 });
    expect(calls.find((c) => c.url.endsWith("/model/new"))?.body).toEqual({
      model_name: "ollama/qwen3:8b",
      litellm_params: { model: "ollama/qwen3:8b", api_base: "http://ollama" },
      model_info: { managed_by: "ollama-manager" },
    });
    expect(calls.filter((c) => c.url === "http://litellm/model/delete")).toEqual([]);
    const litellmCalls = calls.filter((c) => c.url.startsWith("http://litellm"));
    expect(litellmCalls.every((c) => c.auth === "Bearer k")).toBe(true);
    expect(litellmCalls.some((c) => c.url.endsWith("/models"))).toBe(false);
  });

  test("removes only marked stale entries for this OLLAMA_HOST and reports kept older ones", async () => {
    const { fetchFn, calls } = fakeLiteLLM({
      ollamaModels: ["keep:latest", "keepold:latest"],
      info: [
        {
          model_name: "ollama/gone:latest",
          litellm_params: { model: "ollama/gone:latest", api_base: "http://ollama/" },
          model_info: { id: "id-gone", managed_by: "ollama-manager" },
        },
        {
          model_name: "ollama/keep:latest",
          litellm_params: { model: "ollama/keep:latest", api_base: "http://ollama" },
          model_info: { id: "id-keep", managed_by: "ollama-manager" },
        },
        {
          model_name: "ollama/otherhost:latest",
          litellm_params: { model: "ollama/otherhost:latest", api_base: "http://other" },
          model_info: { id: "id-other", managed_by: "ollama-manager" },
        },
        {
          model_name: "ollama/hand:latest",
          litellm_params: { model: "openai/gpt-4o", api_base: "http://ollama" },
          model_info: { id: "id-hand" },
        },
        {
          model_name: "ollama/old:latest",
          litellm_params: { model: "ollama/old:latest", api_base: "http://ollama/" },
          model_info: { id: "id-old" },
        },
        {
          model_name: "ollama/keepold:latest",
          litellm_params: { model: "ollama/keepold:latest", api_base: "http://ollama" },
          model_info: { id: "id-keepold" },
        },
        { model_name: "gpt-4o", model_info: { id: "id-foreign" } },
      ],
    });
    const sync = createLiteLLMSync({ ...base, fetchFn });
    const result = await sync.sync();
    expect(result).toMatchObject({ success: 0, skipped: 2, failed: 0 });
    const deletes = calls.filter((c) => c.url === "http://litellm/model/delete").map((c) => c.body);
    expect(deletes).toEqual([{ id: "id-gone" }]);
    const text = messages(result);
    expect(text).toContain("Kept ollama/old:latest");
    expect(text).toContain("delete it in LiteLLM if stale");
    expect(text).not.toContain("Kept ollama/keepold:latest");
  });

  test("an empty Ollama list removes nothing", async () => {
    const { fetchFn, calls } = fakeLiteLLM({
      ollamaModels: [],
      info: [
        {
          model_name: "ollama/gone:latest",
          litellm_params: { model: "ollama/gone:latest", api_base: "http://ollama" },
          model_info: { id: "id-gone", managed_by: "ollama-manager" },
        },
        {
          model_name: "ollama/old:latest",
          litellm_params: { model: "ollama/old:latest", api_base: "http://ollama" },
          model_info: { id: "id-old" },
        },
      ],
    });
    const result = await createLiteLLMSync({ ...base, fetchFn }).sync();
    expect(result).toMatchObject({ success: 0, skipped: 0, failed: 0 });
    expect(messages(result)).toContain("No models found in Ollama");
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  test("a failed LiteLLM list registers nothing and removes nothing", async () => {
    const failures: Array<() => Response | Promise<Response>> = [
      () => new Response("boom", { status: 500 }),
      () => Response.json({ nope: true }),
      () => Response.json({ data: "not-an-array" }),
      () => {
        throw new Error("ECONNREFUSED");
      },
    ];
    for (const infoResponse of failures) {
      const { fetchFn, calls } = fakeLiteLLM({ ollamaModels: ["a:1"], infoResponse });
      const result = await createLiteLLMSync({ ...base, fetchFn }).sync();
      expect(result.details.some((d) => d.status === "failed")).toBe(true);
      expect(result.success).toBe(0);
      expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    }
  });

  test("an unloaded empty LiteLLM proxy is accepted only with an empty /models answer", async () => {
    for (const phrase of ["LLM Model List not loaded in yet", "LLM Router is not loaded in yet"]) {
      const { fetchFn, calls } = fakeLiteLLM({
        ollamaModels: ["a:1"],
        infoResponse: () => new Response(phrase, { status: 500 }),
        modelsResponse: () => Response.json({ data: [] }),
      });
      const result = await createLiteLLMSync({ ...base, fetchFn }).sync();
      expect(result).toMatchObject({ success: 1, failed: 0 });
      expect(calls.some((c) => c.url === "http://litellm/models")).toBe(true);
    }

    const nonEmpty = fakeLiteLLM({
      ollamaModels: ["a:1"],
      infoResponse: () => new Response("LLM Router is not loaded in yet", { status: 500 }),
      modelsResponse: () => Response.json({ data: [{ id: "existing" }] }),
    });
    const r1 = await createLiteLLMSync({ ...base, fetchFn: nonEmpty.fetchFn }).sync();
    expect(r1.details.some((d) => d.status === "failed")).toBe(true);
    expect(nonEmpty.calls.filter((c) => c.method === "POST")).toEqual([]);

    const invalid = fakeLiteLLM({
      ollamaModels: ["a:1"],
      infoResponse: () => new Response("LLM Model List not loaded in yet", { status: 500 }),
      modelsResponse: () => Response.json({}),
    });
    const r2 = await createLiteLLMSync({ ...base, fetchFn: invalid.fetchFn }).sync();
    expect(r2.details.some((d) => d.status === "failed")).toBe(true);
    expect(invalid.calls.filter((c) => c.method === "POST")).toEqual([]);

    const down = fakeLiteLLM({
      ollamaModels: ["a:1"],
      infoResponse: () => new Response("LLM Model List not loaded in yet", { status: 500 }),
      modelsResponse: () => new Response("nope", { status: 503 }),
    });
    const r3 = await createLiteLLMSync({ ...base, fetchFn: down.fetchFn }).sync();
    expect(r3.details.some((d) => d.status === "failed")).toBe(true);
    expect(down.calls.filter((c) => c.method === "POST")).toEqual([]);

    const wrongStatus = fakeLiteLLM({
      ollamaModels: ["a:1"],
      infoResponse: () => new Response("LLM Model List not loaded in yet", { status: 400 }),
    });
    const r4 = await createLiteLLMSync({ ...base, fetchFn: wrongStatus.fetchFn }).sync();
    expect(r4.details.some((d) => d.status === "failed")).toBe(true);
    expect(wrongStatus.calls.some((c) => c.url === "http://litellm/models")).toBe(false);
  });

  test("an Ollama answer without a models array fails the run", async () => {
    const responses: Array<() => Response> = [
      () => Response.json({ unexpected: true }),
      () => new Response("not json"),
    ];
    for (const tagsResponse of responses) {
      const { fetchFn, calls } = fakeLiteLLM({ tagsResponse });
      const result = await createLiteLLMSync({ ...base, fetchFn }).sync();
      expect(result.details.some((d) => d.status === "failed")).toBe(true);
      expect(messages(result)).toContain("no models array");
      expect(calls.filter((c) => c.url.startsWith("http://litellm"))).toEqual([]);
    }
  });

  test("HTTP errors on writes stay per-model failures and do not end the run", async () => {
    const { fetchFn, calls } = fakeLiteLLM({
      ollamaModels: ["bad:1", "good:2"],
      onNew: (name) =>
        name === "ollama/bad:1" ? new Response("nope", { status: 500 }) : Response.json({}),
    });
    const result = await createLiteLLMSync({ ...base, fetchFn }).sync();
    expect(result).toMatchObject({ success: 1, failed: 1, skipped: 0 });
    expect(calls.filter((c) => c.url === "http://litellm/model/new")).toHaveLength(2);
    expect(messages(result)).toContain("bad:1: HTTP 500 — nope");
  });

  test("a network error on a write ends the run before the next model", async () => {
    const { fetchFn, calls } = fakeLiteLLM({
      ollamaModels: ["a:1", "b:2"],
      onNew: (name) => {
        if (name === "ollama/a:1") throw new Error("ECONNRESET");
        return Response.json({});
      },
    });
    const result = await createLiteLLMSync({ ...base, fetchFn }).sync();
    expect(result).toMatchObject({ success: 0, failed: 1 });
    expect(messages(result)).toContain("a:1: ECONNRESET");
    expect(calls.filter((c) => c.url === "http://litellm/model/new")).toHaveLength(1);
  });

  test("a hanging write times out, ends the run, and the next run can start", async () => {
    let hang = true;
    const { fetchFn, calls } = fakeLiteLLM({
      ollamaModels: ["a:1", "b:2"],
      info: [
        {
          model_name: "ollama/stale:latest",
          litellm_params: { model: "ollama/stale:latest", api_base: "http://ollama" },
          model_info: { id: "id-stale", managed_by: "ollama-manager" },
        },
      ],
      onNew: () => (hang ? new Promise<Response>(() => {}) : Response.json({})),
    });
    const sync = createLiteLLMSync({ ...base, fetchFn, timeoutMs: 20 });
    const first = await sync.sync();
    expect(
      first.details.some((d) => d.status === "failed" && d.message.includes("timed out")),
    ).toBe(true);
    expect(first.success).toBe(0);
    expect(calls.filter((c) => c.url === "http://litellm/model/new")).toHaveLength(1);
    expect(calls.some((c) => c.url === "http://litellm/model/delete")).toBe(false);
    expect(sync.inProgress).toBe(false);

    hang = false;
    const second = await sync.sync();
    expect(second).toMatchObject({ success: 2, failed: 0 });
    expect(
      second.details.some(
        (d) => d.status === "info" && d.message.includes("Removed ollama/stale:latest"),
      ),
    ).toBe(true);
  });

  test("hanging reads and bodies time out and do not leave the sync in progress", async () => {
    const hangingFetch = fakeLiteLLM({
      ollamaModels: ["a:1"],
      tagsResponse: () => new Promise<Response>(() => {}),
    });
    const sync1 = createLiteLLMSync({ ...base, fetchFn: hangingFetch.fetchFn, timeoutMs: 20 });
    const r1 = await sync1.sync();
    expect(r1.details.some((d) => d.status === "failed" && d.message.includes("timed out"))).toBe(
      true,
    );
    expect(sync1.inProgress).toBe(false);

    const hangingBody = fakeLiteLLM({
      ollamaModels: ["a:1"],
      infoResponse: () => new Response(new ReadableStream({ start() {} })),
    });
    const sync2 = createLiteLLMSync({ ...base, fetchFn: hangingBody.fetchFn, timeoutMs: 20 });
    const r2 = await sync2.sync();
    expect(r2.details.some((d) => d.status === "failed" && d.message.includes("timed out"))).toBe(
      true,
    );
    expect(hangingBody.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(sync2.inProgress).toBe(false);
  });

  test("a failing delete is reported per model, and a hanging delete ends the run", async () => {
    const perModel = fakeLiteLLM({
      ollamaModels: ["keep:1"],
      info: [
        {
          model_name: "ollama/fail:1",
          litellm_params: { model: "ollama/fail:1", api_base: "http://ollama" },
          model_info: { id: "id-fail", managed_by: "ollama-manager" },
        },
        {
          model_name: "ollama/ok:1",
          litellm_params: { model: "ollama/ok:1", api_base: "http://ollama" },
          model_info: { id: "id-ok", managed_by: "ollama-manager" },
        },
      ],
      onDelete: (id) =>
        id === "id-fail" ? new Response("no", { status: 500 }) : Response.json({}),
    });
    const r1 = await createLiteLLMSync({ ...base, fetchFn: perModel.fetchFn }).sync();
    expect(r1).toMatchObject({ success: 1, failed: 1 });
    expect(perModel.calls.filter((c) => c.url === "http://litellm/model/delete")).toHaveLength(2);
    expect(messages(r1)).toContain("Failed to remove ollama/fail:1: HTTP 500");

    const hanging = fakeLiteLLM({
      ollamaModels: ["keep:1"],
      info: [
        {
          model_name: "ollama/fail:1",
          litellm_params: { model: "ollama/fail:1", api_base: "http://ollama" },
          model_info: { id: "id-fail", managed_by: "ollama-manager" },
        },
        {
          model_name: "ollama/next:1",
          litellm_params: { model: "ollama/next:1", api_base: "http://ollama" },
          model_info: { id: "id-next", managed_by: "ollama-manager" },
        },
      ],
      onDelete: () => new Promise<Response>(() => {}),
    });
    const r2 = await createLiteLLMSync({
      ...base,
      fetchFn: hanging.fetchFn,
      timeoutMs: 20,
    }).sync();
    expect(r2.details.some((d) => d.status === "failed" && d.message.includes("timed out"))).toBe(
      true,
    );
    expect(hanging.calls.filter((c) => c.url === "http://litellm/model/delete")).toHaveLength(1);
  });

  test("status exposes the last run and is disabled without URL and key", async () => {
    const { fetchFn } = fakeLiteLLM({ ollamaModels: ["a:1"], info: [] });
    const sync = createLiteLLMSync({ ...base, fetchFn });
    expect(sync.status().lastSync).toBeNull();
    await sync.sync();
    expect(sync.status().lastSync?.time).toBeGreaterThan(0);
    expect(createLiteLLMSync({ ...base, url: "" }).enabled).toBe(false);
  });
});

describe("probeTypesafe (Ollaya behind LiteLLM's /typesafe pass-through)", () => {
  const probe = (
    respond: (url: string) => Response | Promise<Response>,
    ollayaModels = ["laya:en"],
  ) =>
    probeTypesafe({
      litellmUrl: "http://litellm",
      litellmKey: "k",
      ollayaModels,
      fetchFn: async (url) => respond(url),
    });
  const models = (...names: string[]) => Response.json({ models: names.map((name) => ({ name })) });

  test("not configured without URL and key", async () => {
    const r = await probeTypesafe({ litellmUrl: "", litellmKey: "", ollayaModels: [] });
    expect(r.state).toBe("litellm-not-configured");
  });

  test("the states LiteLLM's answers map to", async () => {
    expect((await probe(() => new Response("", { status: 404 }))).state).toBe("no-passthrough");
    expect((await probe(() => new Response("", { status: 401 }))).state).toBe("unauthorized");
    expect((await probe(() => new Response("", { status: 500 }))).state).toBe("upstream-error");
    expect(
      (
        await probe(() => {
          throw new Error("ECONNREFUSED");
        })
      ).state,
    ).toBe("litellm-unreachable");
  });

  test("same models: connected; other models: a different TypeSafe service", async () => {
    const ok = await probe((url) =>
      url.endsWith("/v1/models") ? models("laya:en") : new Response("", { status: 401 }),
    );
    expect(ok).toMatchObject({ state: "connected", managementApiExposed: false });
    const cloud = await probe((url) =>
      url.endsWith("/v1/models") ? models("jev-latest") : new Response("", { status: 404 }),
    );
    expect(cloud).toMatchObject({ state: "other-service", litellmModels: ["jev-latest"] });
  });

  test("flags a pass-through that also reaches Ollaya's management API", async () => {
    const r = await probe((url) =>
      url.endsWith("/api/tags") ? models("laya:en") : models("laya:en"),
    );
    expect(r).toMatchObject({ state: "connected", managementApiExposed: true });
  });

  test("model names from either TypeSafe list shape", () => {
    expect(typesafeModelNames({ models: [{ name: "a" }, {}] })).toEqual(["a"]);
    expect(typesafeModelNames({ data: [{ id: "b" }] })).toEqual(["b"]);
    expect(typesafeModelNames(null)).toEqual([]);
  });
});
