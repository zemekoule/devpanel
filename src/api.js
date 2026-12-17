import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { mock } from './mock.js'

export const inApp = isTauri()

const handlers = {}
let seq = 0

if (inApp) {
  listen('proc-data', e => handlers[e.payload.id]?.onData(e.payload.data))
  listen('proc-exit', e => {
    const h = handlers[e.payload.id]
    delete handlers[e.payload.id]
    h?.onExit(e.payload.code)
  })
}

// In the app the calls go to Rust, in the browser (UI development) to sample data.
export const api = inApp ? {
  readText: path => invoke('read_text', { path }),
  listDir: path => invoke('list_dir', { path }),
  exists: path => invoke('exists', { path }),
  resolve: path => invoke('resolve', { path }),
  exec: (script, cwd, timeout) => invoke('exec', { script, cwd, timeout }),
  spawn(script, cwd, onData, onExit) {
    const id = ++seq
    handlers[id] = { onData, onExit }
    invoke('spawn', { id, script, cwd }).catch(err => {
      delete handlers[id]
      onData(`✗ ${err}\n`)
      onExit(null)
    })
    return id
  },
  kill: id => invoke('kill', { id }),
  openUrl: url => invoke('open_url', { url }),
  terminal: (cwd, command) => invoke('open_terminal', { cwd, command }),
} : mock
