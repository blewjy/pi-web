import { NextResponse } from "next/server";
import type { AppUpdateResponse } from "@/lib/api-types";
import {
  GITHUB_RELEASES_LATEST_URL,
  getPiWebReleaseUrl,
  isNewerStableVersion,
  parseReleaseTagFromUrl,
} from "@/lib/app-update";
import { createRefreshingCache } from "@/lib/refreshing-cache";
import { errorMessage } from "@/lib/errors";
import { isPiOffline } from "@/lib/pi-offline";

export const dynamic = "force-dynamic";

const CURRENT_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0";
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SKIP_VERSION_CHECK = process.env.PI_WEB_SKIP_VERSION_CHECK === "1" || isPiOffline();

async function fetchLatestVersion(): Promise<AppUpdateResponse> {
  const response = await fetch(GITHUB_RELEASES_LATEST_URL, {
    method: "HEAD",
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const location = response.status >= 300 && response.status < 400
    ? response.headers.get("location")
    : null;
  if (!location) throw new Error(`GitHub releases returned HTTP ${response.status}`);

  const latestVersion = parseReleaseTagFromUrl(location);
  const releaseUrl = latestVersion ? getPiWebReleaseUrl(latestVersion) : null;
  if (!latestVersion || !releaseUrl) throw new Error("GitHub releases returned an invalid tag");

  return {
    currentVersion: CURRENT_VERSION,
    latestVersion,
    updateAvailable: isNewerStableVersion(latestVersion, CURRENT_VERSION),
    releaseUrl,
  };
}

const loadUpdateStatus = createRefreshingCache("pi-web:app-update", CACHE_TTL_MS, fetchLatestVersion);

export async function GET() {
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json({
      currentVersion: CURRENT_VERSION,
      latestVersion: CURRENT_VERSION,
      updateAvailable: false,
      releaseUrl: "",
    } satisfies AppUpdateResponse);
  }
  try {
    return NextResponse.json(await loadUpdateStatus());
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 502 },
    );
  }
}
