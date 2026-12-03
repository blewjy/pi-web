import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { stripJsonComments } from "./jsonc";
import { invalidateModelsCache } from "./model-registry";
import { isRecord } from "./is-record";
import { errorMessage } from "./errors";
import { normalizeModelsConfigCosts, validateAndNormalizeModelsConfig } from "./models-config-schema";

export { normalizeModelsConfigCosts, validateAndNormalizeModelsConfig };

export function getModelsConfigPath(): string {
  return join(getAgentDir(), "models.json");
}

/** models.json exists but its contents cannot be used, so it must not be replaced. */
export class ModelsConfigReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelsConfigReadError";
  }
}

/**
 * Reads models.json with the same leniency as pi's loader (BOM, `//` comments,
 * trailing commas). `stripJsonComments` also drops block comments, which pi
 * rejects, and returns pi's own result for every file pi accepts. A file pi
 * accepts must never read as empty here: the panel saves its whole draft, so
 * an empty read would delete every provider on the next save. Unusable
 * contents throw instead.
 */
export function readModelsConfig(
  modelsPath = getModelsConfigPath(),
): Record<string, unknown> {
  if (!existsSync(modelsPath)) return { providers: {} };
  let parsed: unknown;
  try {
    const content = readFileSync(modelsPath, "utf8").replace(/^\uFEFF/, "");
    if (!content.trim()) return { providers: {} };
    parsed = JSON.parse(stripJsonComments(content));
  } catch (error) {
    throw new ModelsConfigReadError(
      `Failed to read ${modelsPath}: ${errorMessage(error)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new ModelsConfigReadError(`Failed to read ${modelsPath}: expected a JSON object`);
  }
  return parsed;
}

export function writeModelsConfig(
  data: Record<string, unknown>,
  modelsPath = getModelsConfigPath(),
): void {
  // Refuse to replace a file this panel could not read: the draft being saved
  // was not built from it, so writing would silently discard its contents.
  readModelsConfig(modelsPath);
  const normalized = validateAndNormalizeModelsConfig(data);
  const dir = dirname(modelsPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // models.json may be a symbolic link (a dotfiles setup). The atomic write
  // renames a temp file over the destination path, which would replace the
  // link itself and leave its target holding the old contents, so write
  // through the resolved path instead. A dangling link is refused: the read
  // guard above reports it as missing, and replacing it would silently break
  // the user's link.
  let writePath = modelsPath;
  if (lstatSync(modelsPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    try {
      writePath = realpathSync(modelsPath);
    } catch {
      throw new ModelsConfigReadError(`Failed to write ${modelsPath}: dangling symbolic link`);
    }
  }
  writePrivateFileAtomicSync(writePath, JSON.stringify(normalized, null, 2));
  invalidateModelsCache();
}
