import { isRecord } from "./is-record";

/**
 * Client/server schema validation, normalization, and field helpers for
 * `~/.pi/agent/models.json`. Consolidates provider-entry checks, context-window
 * overrides, image size limits, blank-model sanitization, and cost-group
 * normalization behind one `validateAndNormalizeModelsConfig()` entry point.
 */

export class ModelsConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelsConfigValidationError";
  }
}

/* ── Provider entry validation ──────────────────────────────────────────────── */

export type ProviderEntryProblem = "empty" | "baseUrl";

const PROBLEM_MESSAGES: Record<ProviderEntryProblem, (provider: string) => string> = {
  empty: (provider) => `Provider ${provider} needs a Base URL or at least one model`,
  baseUrl: (provider) => `Provider ${provider} needs a Base URL`,
};

/** `provider` is the entry's id, so a refused save can select it. */
export class ProviderEntryError extends ModelsConfigValidationError {
  readonly provider: string;
  readonly problem: ProviderEntryProblem;

  constructor(provider: string, problem: ProviderEntryProblem) {
    super(PROBLEM_MESSAGES[problem](provider));
    this.name = "ProviderEntryError";
    this.provider = provider;
    this.problem = problem;
  }
}

/** The store drops models with a blank id before writing, so pi never sees them. */
function isWrittenModel(model: unknown): boolean {
  return !isRecord(model) || typeof model.id !== "string" || model.id.trim().length > 0;
}

/** Throws a ProviderEntryError for the first provider entry pi would refuse to load. */
export function checkProviderEntries(config: { providers?: unknown }): void {
  if (!isRecord(config.providers)) return;
  for (const [providerId, entry] of Object.entries(config.providers)) {
    if (!isRecord(entry)) continue;
    if (entry.oauth && !entry.baseUrl) throw new ProviderEntryError(providerId, "baseUrl");
    const hasModels = Array.isArray(entry.models) && entry.models.some(isWrittenModel);
    const hasOverrides = isRecord(entry.modelOverrides) && Object.keys(entry.modelOverrides).length > 0;
    if (!hasModels && !entry.baseUrl && !entry.headers && !entry.compat && !hasOverrides
      && !entry.apiKey && !entry.oauth && entry.authHeader === undefined) {
      throw new ProviderEntryError(providerId, "empty");
    }
  }
}

/* ── Context-window overrides ───────────────────────────────────────────────── */

export interface ModelContextConfig {
  providers?: Record<string, { modelOverrides?: Record<string, unknown> }>;
}

export function withContextWindowOverride<T extends ModelContextConfig>(
  config: T,
  providerId: string,
  modelId: string,
  value: string | number | undefined,
): T {
  const providers = { ...config.providers };
  const provider = { ...(Object.hasOwn(providers, providerId) ? providers[providerId] : {}) };
  const modelOverrides = { ...provider.modelOverrides };
  const previous = Object.hasOwn(modelOverrides, modelId) ? modelOverrides[modelId] : undefined;
  if (previous !== undefined && !isRecord(previous)) throw new Error("Model override must be an object");
  const override: Record<string, unknown> = { ...previous as Record<string, unknown> | undefined };
  if (value === undefined) delete override.contextWindow;
  else override.contextWindow = value;
  if (Object.keys(override).length) Object.defineProperty(modelOverrides, modelId, { value: override, enumerable: true, configurable: true });
  else delete modelOverrides[modelId];
  if (Object.keys(modelOverrides).length) provider.modelOverrides = modelOverrides;
  else delete provider.modelOverrides;
  if (Object.keys(provider).length) Object.defineProperty(providers, providerId, { value: provider, enumerable: true, configurable: true });
  else delete providers[providerId];
  return { ...config, providers };
}

/** `model` is the override's `provider/modelId`, so a refused save can name the field. */
export class ContextWindowError extends ModelsConfigValidationError {
  readonly model: string;

  constructor(model: string) {
    super(`Context window of ${model} must be a positive number of tokens`);
    this.name = "ContextWindowError";
    this.model = model;
  }
}

/**
 * The field's draft is text and must be a whole token count. A value already
 * in models.json only has to pass pi's own check, any positive number
 * (400000.5 loads), so one hand-edited override never blocks an unrelated save.
 * Undefined when the value is neither.
 */
export function parseContextWindow(value: unknown): number | undefined {
  if (typeof value === "string") {
    const parsed = /^\d+$/.test(value.trim()) ? Number(value.trim()) : 0;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function normalizeContextWindowOverrides<T extends ModelContextConfig>(config: T): T {
  const result = structuredClone(config);
  if (!isRecord(result.providers)) return result;
  for (const [providerId, provider] of Object.entries(result.providers)) {
    if (!isRecord(provider) || !isRecord(provider.modelOverrides)) continue;
    for (const [modelId, override] of Object.entries(provider.modelOverrides)) {
      if (!isRecord(override) || !Object.hasOwn(override, "contextWindow")) continue;
      const parsed = parseContextWindow(override.contextWindow);
      if (parsed === undefined) throw new ContextWindowError(`${providerId}/${modelId}`);
      override.contextWindow = parsed;
    }
  }
  return result;
}

/* ── Image size limits ──────────────────────────────────────────────────────── */

/** pi's `DEFAULT_MAX_BYTES` (pi-coding-agent's image-resize-core). */
export const DEFAULT_IMAGE_MAX_BYTES = 4.5 * 1024 * 1024;

/** The raw value in the model entry, a draft string included. */
export function imageMaxBytes(model: { inputLimits?: unknown }): unknown {
  const images = isRecord(model.inputLimits) ? model.inputLimits.images : undefined;
  const resize = isRecord(images) ? images.resize : undefined;
  return isRecord(resize) ? resize.maxBytes : undefined;
}

/**
 * Sets or (undefined) removes `maxBytes`, keeping the other limits and pruning
 * containers left empty. Text that is not a byte count stays a string, so the
 * field keeps showing it and Save refuses it.
 */
export function withImageMaxBytes<T extends { inputLimits?: unknown }>(model: T, value: string | undefined): T {
  const inputLimits = { ...(isRecord(model.inputLimits) ? model.inputLimits : {}) };
  const images = { ...(isRecord(inputLimits.images) ? inputLimits.images : {}) };
  const resize = { ...(isRecord(images.resize) ? images.resize : {}) };
  if (value === undefined) delete resize.maxBytes;
  else resize.maxBytes = parseImageMaxBytes(value) ?? value;
  if (Object.keys(resize).length) images.resize = resize;
  else delete images.resize;
  if (Object.keys(images).length) inputLimits.images = images;
  else delete inputLimits.images;
  const next = { ...model };
  if (Object.keys(inputLimits).length) next.inputLimits = inputLimits;
  else delete next.inputLimits;
  return next;
}

/** A whole number of bytes, at least 1; undefined for anything pi would refuse. */
export function parseImageMaxBytes(value: unknown): number | undefined {
  const parsed = typeof value === "string"
    ? (/^\d+$/.test(value.trim()) ? Number(value.trim()) : 0)
    : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

/** `512 KiB`, `4.5 MiB`: the help line and the Advanced summary. */
export function formatImageBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 ? String(value) : String(Math.round(value * 10) / 10);
  return `${rounded} ${units[unit]}`;
}

/** `model` is the entry's `provider/id`, so a refused save can name the field. */
export class ImageMaxBytesError extends ModelsConfigValidationError {
  readonly model: string;

  constructor(model: string) {
    super(`Image size limit of ${model} must be a positive whole number of bytes`);
    this.name = "ImageMaxBytesError";
    this.model = model;
  }
}

/** Throws for the first custom model whose limit pi would refuse. */
export function checkImageMaxBytes(config: { providers?: unknown }): void {
  if (!isRecord(config.providers)) return;
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!isRecord(model) || (typeof model.id === "string" && !model.id.trim())) continue;
      const value = imageMaxBytes(model);
      if (value !== undefined && parseImageMaxBytes(value) === undefined) {
        throw new ImageMaxBytesError(`${providerId}/${typeof model.id === "string" ? model.id : "?"}`);
      }
    }
  }
}

/* ── Cost normalization & blank-model sanitization ──────────────────────────── */

const MODEL_COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

function normalizeModelCost(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const providedKeys = MODEL_COST_KEYS.filter((key) => value[key] !== undefined);
  if (providedKeys.length === 0) return undefined;
  if (providedKeys.some((key) => (
    typeof value[key] !== "number" || !Number.isFinite(value[key])
  ))) return undefined;

  return Object.fromEntries([
    ...Object.entries(value),
    ...MODEL_COST_KEYS.map((key) => [key, value[key] ?? 0]),
  ]);
}

/** Complete partial cost groups with zero; omit a cost group only when it is empty. */
export function normalizeModelsConfigCosts(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = structuredClone(data);
  if (!isRecord(normalized.providers)) return normalized;

  for (const provider of Object.values(normalized.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!isRecord(model) || !("cost" in model)) continue;
      const cost = normalizeModelCost(model.cost);
      if (cost) model.cost = cost;
      else delete model.cost;
    }
  }
  return normalized;
}

function sanitizeModelsConfig(data: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(data.providers)) return data;

  const providers = Object.fromEntries(Object.entries(data.providers).map(([providerId, provider]) => {
    if (!isRecord(provider) || !Array.isArray(provider.models)) return [providerId, provider];
    const models = provider.models.filter(isWrittenModel);
    return [providerId, { ...provider, models }];
  }));

  return { ...data, providers };
}

/**
 * Validates and normalizes a complete `models.json` payload in one pass.
 * Throws a `ModelsConfigValidationError` subclass on any rule pi would reject.
 */
export function validateAndNormalizeModelsConfig(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const withContext = normalizeContextWindowOverrides(data);
  checkProviderEntries(withContext);
  checkImageMaxBytes(withContext);
  return normalizeModelsConfigCosts(sanitizeModelsConfig(withContext));
}
