import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { mock } from './mock.js'

export const inApp = isTauri()

// Rust assigns process ids (unique across page reloads). Events can come before spawn() returns the id, so they wait in `early`.
const handlers = {}
const early = {}
const deliver = (id, ev) => {
  const h = handlers[id]
  if (!h) { (early[id] ??= []).push(ev); return }
  if (ev.exit) { delete handlers[id]; h.onExit(ev.code) } else h.onData(ev.data)
}

if (inApp) {
  listen('proc-data', e => deliver(e.payload.id, { data: e.payload.data }))
  listen('proc-exit', e => deliver(e.payload.id, { exit: true, code: e.payload.code }))
}

// In the app the calls go to Rust, in the browser (UI development) to sample data.
export const api = inApp ? {
  readText: path => invoke('read_text', { path }),
  writeText: (path, content) => invoke('write_text', { path, content }),
  listDir: path => invoke('list_dir', { path }),
  exists: path => invoke('exists', { path }),
  resolve: path => invoke('resolve', { path }),
  exec: (script, cwd, timeout) => invoke('exec', { script, cwd, timeout }),
  async spawn(script, cwd, key, onData, onExit) {
    const id = await invoke('spawn', { script, cwd, key })
    api.attach(id, onData, onExit)
    return id
  },
  attach(id, onData, onExit) {
    handlers[id] = { onData, onExit }
    for (const ev of early[id] ?? []) deliver(id, ev)
    delete early[id]
  },
  listProcs: () => invoke('list_procs'),
  kill: id => invoke('kill', { id }),
  openUrl: url => invoke('open_url', { url }),
  terminal: (cwd, command) => invoke('open_terminal', { cwd, command }),
} : mock
