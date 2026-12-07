"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn, spawnSync } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getOpenUrl } = require("./run-records");

// Next.js prints "Ready" before it has loaded its request handlers, and the
// first request then also waits out the pi SDK import that instrumentation
// starts (#964): half a second on macOS, seconds on a slow disk, and a first
// navigation that outlasts the service worker's 8 s timeout shows
// offline.html (#1358). Past this limit the browser opens anyway.
const FIRST_PAGE_TIMEOUT_MS = 30_000;
const FIRST_PAGE_RETRY_MS = 250;

const XML_ENTITY_MAP = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

function decodeXmlEntities(value) {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITY_MAP[entity] || entity);
}

function parseOrigin(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function extractPlistUrlsFromXml(xml) {
  const urls = [];
  const pattern = /<key>(?:CrAppModeShortcutURL|start_url|AppURL)<\/key>\s*<string>([^<]+)<\/string>/g;
  let match;
  while ((match = pattern.exec(xml)) !== null) {
    urls.push(decodeXmlEntities(match[1].trim()));
  }
  return urls;
}

function readMacPwaUrls(plistPath, targetHost, { readFile = fs.readFileSync, run = spawnSync } = {}) {
  let content;
  try {
    content = readFile(plistPath);
  } catch {
    return [];
  }
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  if (buf.subarray(0, 6).toString("ascii") === "bplist") {
    // Skip binary plists that don't even mention the target host:port so we
    // never spawn plutil for unrelated apps in ~/Applications.
    if (!buf.includes(targetHost)) return [];
    const result = run("plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
      timeout: 2_000,
    });
    if (result.error || result.status !== 0 || !result.stdout) return [];
    try {
      const parsed = JSON.parse(result.stdout);
      return [
        parsed.CrAppModeShortcutURL,
        parsed.Manifest && parsed.Manifest.start_url,
        parsed.LSTemplateApplicationParameters && parsed.LSTemplateApplicationParameters.AppURL,
      ].filter((value) => typeof value === "string");
    } catch {
      return [];
    }
  }
  return extractPlistUrlsFromXml(buf.toString("utf8"));
}

function listDirEntries(dirPath, readdir) {
  try {
    return readdir(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function findMacInstalledPwa(targetOrigin, targetHost, {
  homeDir = os.homedir(),
  readdir = fs.readdirSync,
  readFile = fs.readFileSync,
  run = spawnSync,
} = {}) {
  const appsRoot = path.join(homeDir, "Applications");
  const candidates = [];

  for (const entry of listDirEntries(appsRoot, readdir)) {
    if (!entry.isDirectory()) continue;
    const entryPath = path.join(appsRoot, entry.name);
    if (entry.name.endsWith(".app")) {
      candidates.push(entryPath);
    } else if (entry.name.includes("Apps")) {
      // Chromium-family browsers (Chrome, Edge, Brave, Vivaldi, Chromium, ...)
      // install PWA shims under ~/Applications/<Browser> Apps.localized/*.app.
      for (const child of listDirEntries(entryPath, readdir)) {
        if (child.isDirectory() && child.name.endsWith(".app")) {
          candidates.push(path.join(entryPath, child.name));
        }
      }
    }
  }

  for (const appPath of candidates) {
    const plistPath = path.join(appPath, "Contents", "Info.plist");
    const urls = readMacPwaUrls(plistPath, targetHost, { readFile, run });
    if (urls.some((candidateUrl) => parseOrigin(candidateUrl) === targetOrigin)) {
      return appPath;
    }
  }

  return null;
}

// Locates an installed PWA bundle for `url`'s exact origin, or returns null
// when none is installed on this machine.
function findInstalledPwa(url, {
  platform = process.platform,
  homeDir = os.homedir(),
  readdir = fs.readdirSync,
  readFile = fs.readFileSync,
  run = spawnSync,
} = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (platform === "darwin") {
    return findMacInstalledPwa(parsed.origin, parsed.host, { homeDir, readdir, readFile, run });
  }
  return null;
}

function spawnBrowserUrl(url, platform, spawnImpl) {
  // Avoid `shell: true` to suppress Node.js DEP0190 deprecation
  // ("Passing args to a child process with shell option true can lead to
  // security vulnerabilities, as the arguments are not escaped").
  // Pass a structured argv so Node.js handles escaping instead of
  // concatenating the args into a shell command string.
  let opener;
  if (platform === "win32") {
    // `start` is a cmd.exe built-in, so invoke cmd directly. The empty
    // title argument is required by `start` before the target URL.
    opener = spawnImpl(process.env.ComSpec || "cmd.exe", ["/c", "start", "", url], {
      stdio: "ignore",
      detached: true,
    });
  } else {
    opener = spawnImpl(platform === "darwin" ? "open" : "xdg-open", [url], {
      stdio: "ignore",
      detached: true,
    });
  }

  opener.on("error", (error) => {
    console.warn(`Could not open browser automatically: ${error.message}`);
  });

  opener.unref();
}

function openInBrowser(url, platform = process.platform, {
  findPwa = findInstalledPwa,
  spawnImpl = spawn,
} = {}) {
  if (platform === "darwin") {
    const pwaAppPath = findPwa(url, { platform });
    if (pwaAppPath) {
      const opener = spawnImpl("open", ["-a", pwaAppPath], {
        stdio: "ignore",
        detached: true,
      });
      opener.on("error", () => {
        spawnBrowserUrl(url, platform, spawnImpl);
      });
      opener.unref();
      return;
    }
  }

  spawnBrowserUrl(url, platform, spawnImpl);
}

// Resolves true once url has answered a GET with any HTTP status and the whole
// body has arrived, or false when nothing answered within timeoutMs. Never
// rejects. Redirects are followed: with PI_WEB_PASSWORD, / redirects to /login,
// the page the browser lands on, and the proxy sends that redirect while the
// pi SDK import is still running.
async function waitForFirstPage(url, {
  fetchImpl = fetch,
  timeoutMs = FIRST_PAGE_TIMEOUT_MS,
  retryMs = FIRST_PAGE_RETRY_MS,
} = {}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  while (!deadline.aborted) {
    try {
      const response = await fetchImpl(url, { signal: deadline });
      // The page has rendered once its body has arrived, not its headers.
      await response.arrayBuffer();
      return true;
    } catch {
      if (!deadline.aborted) await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
  return false;
}

// Opens the browser once the server has served its first page, so the
// browser's own first navigation finds the page route loaded. A wildcard bind
// is asked on loopback. Port 0 leaves the real port unknown, so that browser
// opens at once. The launcher exits with Next.js, which ends the wait too.
function openWhenServing({ hostname, port, url, open = openInBrowser, wait = waitForFirstPage }) {
  const served = port === "0" ? Promise.resolve() : wait(`${getOpenUrl(hostname, port)}/`);
  return served.then(() => open(url));
}

module.exports = { findInstalledPwa, openInBrowser, openWhenServing, waitForFirstPage };
