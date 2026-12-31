/**
 * Sandboxed Electron Preload Bridge for FortiAgent Studio.
 * Exposes ONLY hardened IPC methods for Human-in-the-Loop approvals and OS Keychain secrets.
 */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("fortiagentDesktop", {
  platform: process.platform,
  approve: (permission_id, approved) =>
    ipcRenderer.invoke("fortiagent:approve", { permission_id, approved }),
  saveSecret: (key, value) =>
    ipcRenderer.invoke("fortiagent:secret:set", { key, value }),
  deleteSecret: (key) =>
    ipcRenderer.invoke("fortiagent:secret:delete", { key }),
  listSecrets: () =>
    ipcRenderer.invoke("fortiagent:secret:list"),
});
