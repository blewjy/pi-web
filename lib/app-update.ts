const STABLE_VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const RELEASE_TAG_PATH_PATTERN = /\/releases\/tag\/v?([^/?#]+)$/;

export const GITHUB_RELEASES_LATEST_URL = "https://github.com/blewjy/pi-web/releases/latest";

function parseStableVersion(version: string): [number, number, number] | null {
  const match = STABLE_VERSION_PATTERN.exec(version);
  if (!match) return null;

  const parts = match.slice(1).map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  return parts as [number, number, number];
}

export function isNewerStableVersion(candidate: string, current: string): boolean {
  const candidateParts = parseStableVersion(candidate);
  const currentParts = parseStableVersion(current);
  if (!candidateParts || !currentParts) return false;

  for (let index = 0; index < candidateParts.length; index += 1) {
    if (candidateParts[index] !== currentParts[index]) {
      return candidateParts[index] > currentParts[index];
    }
  }
  return false;
}

export function parseReleaseTagFromUrl(location: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(location, "https://github.com").pathname;
  } catch {
    return null;
  }
  const match = RELEASE_TAG_PATH_PATTERN.exec(pathname);
  if (!match) return null;
  const version = decodeURIComponent(match[1]);
  return parseStableVersion(version) ? version : null;
}

export function getPiWebReleaseUrl(version: string): string | null {
  if (!parseStableVersion(version)) return null;
  return `https://github.com/blewjy/pi-web/releases/tag/v${version}`;
}
