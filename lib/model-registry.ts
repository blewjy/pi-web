import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  createAgentSessionServices,
  getAgentDir,
  SettingsManager,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { serializeByKey } from "./key-serializer";
import { resolveVisibleModels, selectInitialModelScope, type InitialModelScopeOptions } from "./model-scope";
import { isPiOffline } from "./pi-offline";
import { llamaCppExtension } from "./pi-sdk-internals";
import { LLAMA_CPP_PROVIDER_ID, type ProviderCredentialType, type ProviderListingInput } from "./provider-listing";

/* ── Types ──────────────────────────────────────────────────────────────────── */

export interface ModelsData {
  models: Record<string, string>;
  modelList: { id: string; name: string; provider: string; providerName: string; input?: string[] }[];
  defaultModel: { provider: string; modelId: string } | null;
  /** Resolved thinking level a new session starts with when the user has not picked one. */
  defaultThinkingLevel: string | null;
  /** `defaultThinkingLevel` as saved in settings, which the reasoning selector's star marks. */
  savedDefaultThinkingLevel: string | null;
  thinkingLevels: Record<string, string[]>;
  thinkingLevelMaps: Record<string, Record<string, string | null>>;
  /** `provider/modelId` → thinking level pinned by an `enabledModels` `:level` suffix. */
  thinkingLevelPins: Record<string, string>;
  modelError?: string;
  /** Warnings from resolving the `enabledModels` scope (e.g. a pattern matched nothing). */
  modelScopeWarnings?: string[];
  /** True when enabledModels is active and restricting the model list. */
  isScoped?: boolean;
}

export interface CatalogModel {
  id: string;
  name: string;
  provider: string;
}

export interface CatalogRefreshResult {
  /** Every provider either refreshed or was skipped cleanly — nothing failed or was aborted. */
  completed: boolean;
  /** The visible model list moved, so cached `/api/models` payloads were dropped. */
  changed: boolean;
  /** Set when the pass could not run at all. `offline` means `PI_OFFLINE` is set. */
  reason?: "offline" | "runtime";
}

export interface CatalogRefreshOptions {
  /** Restrict the pass to these provider ids. Defaults to every refreshable provider. */
  providers?: readonly string[];
  signal?: AbortSignal;
}

type RuntimeModel = Awaited<ReturnType<ModelRuntime["getAvailable"]>>[number];

interface SharedModelRuntime {
  agentDir: string;
  runtime: Promise<ModelRuntime>;
  queueKey: string;
  expiresAt: number;
}

interface ModelRegistryState {
  cacheEntries: Map<string, { data: ModelsData; expiresAt: number }>;
  cacheInFlight: Map<string, Promise<ModelsData>>;
  cacheGeneration: number;
  sharedRuntime: SharedModelRuntime | undefined;
  deferredModels: Map<string, RuntimeModel[]>;
  deferredNames: Map<string, string>;
  refreshPasses: Map<string, Promise<CatalogRefreshResult>>;
}

declare global {
  var __piWebModelRegistry: ModelRegistryState | undefined;
}

const MODELS_CACHE_TTL_MS = 60_000;
const MAX_MODELS_CACHE_ENTRIES = 32;
const SHARED_MODEL_RUNTIME_TTL_MS = 60 * 60_000;
const CATALOG_REFRESH_TIMEOUT_MS = 15_000;
const REFRESH_QUEUE_KEY: symbol = Symbol.for("pi-web:shared-model-runtime-refresh");
// Never interpolate the caught error here; SDK errors can contain paths and provider details.
const SAFE_MODEL_LOAD_FAILURE_MESSAGE = "Model list is temporarily unavailable. Check your configuration and try again.";

function getRegistryState(): ModelRegistryState {
  if (!globalThis.__piWebModelRegistry) {
    globalThis.__piWebModelRegistry = {
      cacheEntries: new Map(),
      cacheInFlight: new Map(),
      cacheGeneration: 0,
      sharedRuntime: undefined,
      deferredModels: new Map(),
      deferredNames: new Map(),
      refreshPasses: new Map(),
    };
  }
  return globalThis.__piWebModelRegistry;
}

/* ── Models listing cache ───────────────────────────────────────────────────── */

export function invalidateModelsCache(): void {
  const state = getRegistryState();
  state.cacheGeneration += 1;
  state.cacheEntries.clear();
  state.cacheInFlight.clear();
}

/** Invalidate both the shared extension-loaded runtime and cached `/api/models` payloads. */
export function invalidateModelRegistry(): void {
  const state = getRegistryState();
  state.sharedRuntime = undefined;
  invalidateModelsCache();
}

/** Reset all registry state (cache, shared runtime, deferred models, refresh passes). Intended for tests. */
export function resetModelRegistry(): void {
  globalThis.__piWebModelRegistry = undefined;
}

/** Build the shared runtime again on its next use, and drop stale model listings. */
export function invalidateModelRuntimeWithExtensions(): void {
  invalidateModelRegistry();
}

export function withModelRuntimeError(data: ModelsData, modelError: string | undefined): ModelsData {
  return modelError ? { ...data, modelError } : data;
}

export function withSafeModelLoadFailure(data: ModelsData): ModelsData {
  return { ...data, modelError: SAFE_MODEL_LOAD_FAILURE_MESSAGE };
}

export function loadModelsWithCache(cwd: string, loader: () => Promise<ModelsData>): Promise<ModelsData> {
  const state = getRegistryState();
  const cached = state.cacheEntries.get(cwd);
  if (cached) {
    if (cached.expiresAt > Date.now()) return Promise.resolve(cached.data);
    state.cacheEntries.delete(cwd);
  }

  const existingLoad = state.cacheInFlight.get(cwd);
  if (existingLoad) return existingLoad;

  const generation = state.cacheGeneration;
  const loadPromise: Promise<ModelsData> = Promise.resolve()
    .then(loader)
    .then((data) => {
      if (state.cacheGeneration === generation && state.cacheInFlight.get(cwd) === loadPromise) {
        const now = Date.now();
        for (const [key, entry] of state.cacheEntries) {
          if (entry.expiresAt <= now) state.cacheEntries.delete(key);
        }
        while (state.cacheEntries.size >= MAX_MODELS_CACHE_ENTRIES) {
          const oldestKey = state.cacheEntries.keys().next().value;
          if (oldestKey === undefined) break;
          state.cacheEntries.delete(oldestKey);
        }
        state.cacheEntries.set(cwd, { data, expiresAt: now + MODELS_CACHE_TTL_MS });
      }
      return data;
    })
    .finally(() => {
      if (state.cacheInFlight.get(cwd) === loadPromise) state.cacheInFlight.delete(cwd);
    });

  state.cacheInFlight.set(cwd, loadPromise);
  return loadPromise;
}

/* ── Deferred extension provider models ─────────────────────────────────────── */

/** Record extension providers and virtual models for runtimes that have not registered them yet. */
export async function rememberProviderModels(runtime: ModelRuntime): Promise<void> {
  const state = getRegistryState();
  const extensionProviders = new Set(runtime.getRegisteredProviderIds());
  const byProvider = new Map<string, RuntimeModel[]>();
  for (const model of await runtime.getAvailable()) {
    if (model.provider === LLAMA_CPP_PROVIDER_ID) continue;
    if (!extensionProviders.has(model.provider)) {
      if (!runtime.getModel(model.provider, model.id) || runtime.getPhysicalModel(model.provider, model.id)) continue;
    }
    byProvider.set(model.provider, [...(byProvider.get(model.provider) ?? []), model]);
  }
  for (const provider of runtime.getProviders?.() ?? []) {
    if (byProvider.has(provider.id) && provider.name.trim()) {
      state.deferredNames.set(provider.id, provider.name.trim());
    }
  }
  const added = [...byProvider.keys()].some((provider) => !state.deferredModels.has(provider));
  for (const [provider, models] of byProvider) state.deferredModels.set(provider, models);
  if (added) invalidateModelsCache();
}

export function deferredProviderModels(runtime: ModelRuntime): RuntimeModel[] {
  const state = getRegistryState();
  const registered = new Set(runtime.getModels().map((model) => model.provider));
  return [...state.deferredModels].flatMap(([provider, models]) => (registered.has(provider) ? [] : models));
}

export function providerDisplayNames(runtime: ModelRuntime): Map<string, string> {
  const state = getRegistryState();
  const names = new Map(state.deferredNames);
  for (const provider of runtime.getProviders()) names.set(provider.id, provider.name.trim() || provider.id);
  return names;
}

/** The runtime as a model listing should see it: its own available models plus deferred ones. */
export function withDeferredProviderModels(runtime: ModelRuntime): ModelRuntime {
  return new Proxy(runtime, {
    get(target, property, receiver) {
      if (property === "getAvailable") {
        return async (...args: Parameters<ModelRuntime["getAvailable"]>) => {
          const [providerId] = args;
          const deferred = deferredProviderModels(target).filter((model) => !providerId || model.provider === providerId);
          return [...await target.getAvailable(...args), ...deferred];
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function findDeferredModel(runtime: ModelRuntime, provider: string, modelId: string): RuntimeModel | undefined {
  return deferredProviderModels(runtime).find((model) => model.provider === provider && model.id === modelId);
}

export async function findDeferredStartupModel(
  runtime: ModelRuntime,
  enabledModels: string[] | undefined,
  options: Omit<InitialModelScopeOptions, "thinkingLevel">,
): Promise<{ model: RuntimeModel; thinkingLevelPin?: ThinkingLevel } | undefined> {
  if (deferredProviderModels(runtime).length === 0) return undefined;
  let selected: ReturnType<typeof selectInitialModelScope>;
  try {
    selected = selectInitialModelScope(await resolveVisibleModels(withDeferredProviderModels(runtime), enabledModels), options);
  } catch {
    return undefined;
  }
  const model = selected.model && findDeferredModel(runtime, selected.model.provider, selected.model.id);
  return model ? { model, ...(selected.thinkingLevel ? { thinkingLevelPin: selected.thinkingLevel } : {}) } : undefined;
}

/* ── Extension-loaded ModelRuntime ──────────────────────────────────────────── */

export async function createModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  const services = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    resourceLoaderOptions: { extensionFactories: [llamaCppExtension] },
  });
  await rememberProviderModels(services.modelRuntime);
  return services.modelRuntime;
}

export function createLoginOptions(agentDir = getAgentDir()) {
  const settingsManager = SettingsManager.create(agentDir, agentDir);
  return {
    options: { getDeviceId: () => settingsManager.getOrCreateDeviceId() },
    flush: () => settingsManager.flush(),
  };
}

function buildSharedModelRuntime(agentDir: string): SharedModelRuntime {
  const state = getRegistryState();
  const entry: SharedModelRuntime = {
    agentDir,
    runtime: createModelRuntimeWithExtensions(),
    queueKey: `${agentDir}\0${randomUUID()}`,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  entry.runtime.then(
    () => {
      entry.expiresAt = Date.now() + SHARED_MODEL_RUNTIME_TTL_MS;
    },
    () => {
      if (state.sharedRuntime === entry) state.sharedRuntime = undefined;
    },
  );
  return entry;
}

export async function getModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const state = getRegistryState();
  const agentDir = getAgentDir();
  let entry = state.sharedRuntime;
  if (!entry || entry.agentDir !== agentDir || entry.expiresAt <= Date.now()) {
    entry = buildSharedModelRuntime(agentDir);
    state.sharedRuntime = entry;
  }
  const shared = await entry.runtime;
  return serializeByKey(REFRESH_QUEUE_KEY, entry.queueKey, async () => {
    await shared.refresh({ allowNetwork: false });
    await rememberProviderModels(shared);
    return shared;
  });
}

/* ── Remote catalog refresh ─────────────────────────────────────────────────── */

export function modelCatalogSignature(models: readonly CatalogModel[]): string {
  return models
    .map((model) => `${model.provider}\u0000${model.id}\u0000${model.name}`)
    .sort()
    .join("\n");
}

export async function refreshModelCatalogs(
  options: CatalogRefreshOptions = {},
): Promise<CatalogRefreshResult> {
  if (isPiOffline()) return { completed: false, changed: false, reason: "offline" };

  const timeout = AbortSignal.timeout(CATALOG_REFRESH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let runtime: ModelRuntime;
  try {
    runtime = await createModelRuntimeWithExtensions();
  } catch {
    return { completed: false, changed: false, reason: "runtime" };
  }

  const before = modelCatalogSignature(runtime.getModels());
  let completed = false;
  try {
    const result = await runtime.refresh({
      ...(options.providers ? { providers: options.providers } : {}),
      force: true,
      signal,
    });
    completed = !result.aborted && result.errors.size === 0;
  } catch {
    completed = false;
  }

  const changed = modelCatalogSignature(runtime.getModels()) !== before;
  if (changed) invalidateModelsCache();
  return { completed, changed };
}

export function shareModelCatalogRefresh(
  options: CatalogRefreshOptions = {},
): Promise<CatalogRefreshResult> {
  const key = options.providers ? [...options.providers].sort().join(",") : "";
  const passes = getRegistryState().refreshPasses;
  const running = passes.get(key);
  if (running) return running;

  const pass = refreshModelCatalogs({ ...options, signal: undefined }).finally(() => {
    if (passes.get(key) === pass) passes.delete(key);
  });
  passes.set(key, pass);
  return pass;
}

/* ── Provider listing adapter ───────────────────────────────────────────────── */

export async function collectProviderListingInputs(
  modelRuntime: ModelRuntime,
): Promise<ProviderListingInput[]> {
  const models = modelRuntime.getModels();

  const credentialTypes = new Map<string, ProviderCredentialType>();
  try {
    for (const credential of await modelRuntime.listCredentials()) {
      if (credential.type === "api_key" || credential.type === "oauth") {
        credentialTypes.set(credential.providerId, credential.type);
      }
    }
  } catch {
    // A damaged auth.json must not empty the provider list; fall back to the
    // per-provider auth status only.
  }

  return modelRuntime.getProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    hasApiKeyLogin: Boolean(provider.auth.apiKey?.login),
    hasOAuth: Boolean(provider.auth.oauth),
    ...(provider.auth.oauth?.name ? { oauthName: provider.auth.oauth.name } : {}),
    status: modelRuntime.getProviderAuthStatus(provider.id),
    ...(credentialTypes.has(provider.id)
      ? { credentialType: credentialTypes.get(provider.id) }
      : {}),
    modelCount: models.filter((model) => model.provider === provider.id).length,
  }));
}
