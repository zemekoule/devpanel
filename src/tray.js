import { TrayIcon } from '@tauri-apps/api/tray'
import { Menu, Submenu, MenuItem, PredefinedMenuItem } from '@tauri-apps/api/menu'
import { getCurrentWindow } from '@tauri-apps/api/window'

let tray = null
let last = ''
let owned = []

// Menu bar item: how many versions run, start/stop and links per version.
export async function updateTray(stack, S, act) {
  const on = S.versions.filter(v => S.cont[v.tag] === 'running')
  const key = JSON.stringify([S.root, S.docker, on.map(v => v.tag), S.versions.map(v => v.tag)])
  if (key === last && tray) return

  const items = [], made = []
  for (const v of S.docker ? S.versions : []) {
    const r = S.cont[v.tag] === 'running'
    const sub = [await MenuItem.new({ text: r ? 'Zastavit' : 'Spustit', action: () => (r ? act.stop : act.start)(v.tag) })]
    if (r) {
      sub.push(await MenuItem.new({ text: 'Obchod', action: () => act.open(stack.url(v.tag)) }))
      sub.push(await MenuItem.new({ text: 'Administrace', action: () => act.open(stack.admin(v.tag, S.env)) }))
    }
    made.push(...sub)
    items.push(await Submenu.new({ text: `${v.tag} — ${r ? 'běží' : 'zastaveno'}`, items: sub }))
  }
  if (items.length) items.push(await PredefinedMenuItem.new({ item: 'Separator' }))
  items.push(await MenuItem.new({ text: 'Otevřít panel', action: async () => { const w = getCurrentWindow(); await w.show(); await w.setFocus() } }))
  const menu = await Menu.new({ items })
  made.push(...items, menu)
  const title = S.docker ? `${stack.short} ${on.length}/${S.versions.length}` : `${stack.short} –`
  const tooltip = !S.docker ? 'Stav Dockeru nejde zjistit' : on.length ? 'Běží: ' + on.map(v => v.tag).join(', ') : 'Nic neběží'

  // A reloaded page finds the item it created before instead of adding a second one.
  if (!tray) tray = await TrayIcon.getById('devpanel')
  if (!tray) tray = await TrayIcon.new({ id: 'devpanel', title, tooltip, menu })
  else {
    await tray.setTitle(title)
    await tray.setTooltip(tooltip)
    await tray.setMenu(menu)
  }
  // Remembered only now: a failed update is retried on the next probe.
  last = key
  // Menu objects are native resources: the replaced menu has to be released explicitly.
  const old = owned
  owned = made
  for (const r of old) r.close().catch(() => {})
}
