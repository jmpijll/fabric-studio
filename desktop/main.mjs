/**
 * FortiAgent Studio — Cross-Platform Electron Desktop Main Process (Windows / macOS / Linux)
 *
 * Security & Architecture (inspired by pingdotgg/t3code desktop):
 *   - Runs our zero-Python `server.mjs` in-process on an ephemeral 127.0.0.1 port
 *   - Stores Fortinet device API tokens encrypted via OS Keychain (`safeStorage`:
 *     Windows DPAPI / macOS Keychain / Linux Secret Service) — zero plaintext tokens!
 *   - Human-in-the-Loop approvals execute EXCLUSIVELY over hardened `ipcMain` from our
 *     own BrowserWindow (`desktopIpcSecret` blocks raw localhost HTTP approval attempts)
 *   - System Tray keeps scheduled Fortinet Routines running cleanly in the background
 */

import { app, BrowserWindow, ipcMain, Menu, nativeImage, nativeTheme, safeStorage, shell, Tray } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStudioServer } from "../server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

// Single-instance lock
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// --- OS Keychain Secret Store (DPAPI / Keychain / Secret Service) ---
function createKeychainStore(storeFile) {
  const readMap = () => {
    try {
      if (fs.existsSync(storeFile)) return JSON.parse(fs.readFileSync(storeFile, "utf8"));
    } catch {}
    return {};
  };
  const writeMap = (obj) => {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const tmp = `${storeFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, storeFile);
  };

  const isKeychainReady = () =>
    typeof safeStorage.isAsyncEncryptionAvailable === "function"
      ? safeStorage.isAsyncEncryptionAvailable()
      : safeStorage.isEncryptionAvailable();

  return {
    available: isKeychainReady,
    listKeys: () => Object.keys(readMap()).sort(),
    get: (key) => {
      if (!key) return null;
      const blob = readMap()[key];
      if (!blob) return null;
      try {
        if (!isKeychainReady()) return null;
        return safeStorage.decryptString(Buffer.from(blob, "base64"));
      } catch {
        return null;
      }
    },
    set: (key, value) => {
      if (!isKeychainReady()) {
        throw new Error("OS Keychain encryption is unavailable on this machine.");
      }
      const k = String(key || "").trim();
      if (!k) throw new Error("Secret key name is required.");
      const map = readMap();
      map[k] = safeStorage.encryptString(String(value || "")).toString("base64");
      writeMap(map);
      return true;
    },
    remove: (key) => {
      const map = readMap();
      delete map[key];
      writeMap(map);
      return true;
    },
  };
}

// Minimal crisp Fortinet-red geometric icon as PNG-compatible SVG data URL for Tray & Window
const ICON_SVG = `data:image/svg+xml;base64,${Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
    <rect width="64" height="64" rx="14" fill="#141416"/>
    <rect x="14" y="16" width="10" height="8" rx="2" fill="#DA291C"/>
    <rect x="27" y="16" width="10" height="8" rx="2" fill="#DA291C"/>
    <rect x="40" y="16" width="10" height="8" rx="2" fill="#DA291C"/>
    <rect x="14" y="28" width="10" height="8" rx="2" fill="#E5E5E7"/>
    <rect x="40" y="28" width="10" height="8" rx="2" fill="#E5E5E7"/>
    <rect x="14" y="40" width="10" height="8" rx="2" fill="#DA291C"/>
    <rect x="27" y="40" width="10" height="8" rx="2" fill="#DA291C"/>
    <rect x="40" y="40" width="10" height="8" rx="2" fill="#DA291C"/>
  </svg>`,
).toString("base64")}`;

let mainWindow = null;
let tray = null;
let studio = null;
let isQuitting = false;

function boundsFile() {
  return path.join(app.getPath("userData"), "window-bounds.json");
}

function loadBounds() {
  try {
    if (fs.existsSync(boundsFile())) return JSON.parse(fs.readFileSync(boundsFile(), "utf8"));
  } catch {}
  return { width: 1440, height: 900 };
}

function saveBounds(win) {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
  try {
    fs.writeFileSync(boundsFile(), JSON.stringify(win.getBounds()), "utf8");
  } catch {}
}

function isTrustedSender(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on("before-quit", async () => {
  isQuitting = true;
  if (studio) {
    try { await studio.stop(); } catch {}
  }
});

app.whenReady().then(async () => {
  const userData = app.getPath("userData");
  const useWorkspaceData = process.env.FORTIAGENT_USE_WORKSPACE_DATA !== "0" && fs.existsSync(path.join(APP_ROOT, "data"));
  const dataDir = useWorkspaceData ? path.join(APP_ROOT, "data") : path.join(userData, "data");
  const skillsDir = useWorkspaceData ? path.join(APP_ROOT, "skills") : path.join(userData, "skills");

  const keychain = createKeychainStore(path.join(userData, "secrets.enc.json"));
  const ipcSecret = crypto.randomBytes(24).toString("hex");

  studio = createStudioServer({
    port: Number(process.env.FORTIAGENT_DESKTOP_PORT || 0), // ephemeral localhost port
    dataDir,
    skillsDir,
    tokenResolver: (envName, deviceId) => keychain.get(envName) || keychain.get(`device:${deviceId}`) || null,
    secretStore: keychain,
    desktopIpcSecret: ipcSecret,
  });

  const { url } = await studio.start();
  console.log(`FortiAgent Studio Desktop backend ready at ${url}`);

  // Hardened IPC handlers (strictly scoped to our own BrowserWindow!)
  ipcMain.handle("fortiagent:approve", async (event, { permission_id, approved }) => {
    if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
    const out = await studio.executeApproval(permission_id, Boolean(approved));
    if (out.status >= 400) throw new Error(out.body?.error || `Approval failed (${out.status})`);
    return out.body;
  });

  ipcMain.handle("fortiagent:secret:set", (event, { key, value }) => {
    if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
    keychain.set(key, value);
    return { ok: true, keys: keychain.listKeys() };
  });

  ipcMain.handle("fortiagent:secret:delete", (event, { key }) => {
    if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
    keychain.remove(key);
    return { ok: true, keys: keychain.listKeys() };
  });

  ipcMain.handle("fortiagent:secret:list", (event) => {
    if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
    return { available: keychain.available(), keys: keychain.listKeys() };
  });

  const bounds = loadBounds();
  const appIcon = nativeImage.createFromDataURL(ICON_SVG);

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 960,
    minHeight: 640,
    title: "FortiAgent Studio",
    icon: appIcon,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111214" : "#ffffff",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  // Open external links in the user's default browser, never inside Electron
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith("http://") || target.startsWith("https://")) {
      shell.openExternal(target).catch(() => {});
    }
    return { action: "deny" };
  });

  mainWindow.on("close", (e) => {
    saveBounds(mainWindow);
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  // System Tray so scheduled Fortinet Routines continue running when window is closed
  try {
    tray = new Tray(appIcon.resize({ width: 16, height: 16 }));
    tray.setToolTip("FortiAgent Studio — Security Fabric Agent");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open FortiAgent Studio", click: () => { mainWindow?.show(); mainWindow?.focus(); } },
        { type: "separator" },
        { label: "Quit FortiAgent Studio", click: () => { isQuitting = true; app.quit(); } },
      ]),
    );
    tray.on("click", () => {
      if (mainWindow?.isVisible()) mainWindow.focus();
      else mainWindow?.show();
    });
  } catch {
    tray = null;
  }

  await mainWindow.loadURL(url);

  // Smoke-test mode: verify boot + DOM + IPC and exit cleanly
  if (process.env.FORTIAGENT_SMOKE_TEST === "1") {
    const title = await mainWindow.webContents.executeJavaScript("document.title");
    const hasDesktopBridge = await mainWindow.webContents.executeJavaScript("Boolean(window.fortiagentDesktop?.approve)");
    console.log("ELECTRON_SMOKE_OK", JSON.stringify({ title, hasDesktopBridge, keychainAvailable: keychain.available(), url }));
    isQuitting = true;
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && isQuitting) app.quit();
});
