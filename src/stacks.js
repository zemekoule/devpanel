// Each stack the panel controls. A new stack = a new object here; the stack's own repository stays untouched.
export const STACKS = [{
  id: 'ps',
  name: 'PrestaShop',
  short: 'PS',
  defaultRoot: '~/dev/pes-projects-docker/ps-docker',
  param: 'PS',
  instLimit: 2,
  shared: [
    { n: 'Traefik', c: 'dev_traefik', traefik: true },
    { n: 'Adminer', c: 'adminer', url: 'http://adminer.localhost' },
    { n: 'Mailpit', c: 'mailpit', url: 'http://mailpit.localhost' },
    { n: 'MariaDB', c: 'dev_db', note: ':3308' },
  ],
  // Same repair bin/status suggests: recreates only Traefik, other stacks keep Adminer and Mailpit.
  traefikFix: 'docker compose -p devshared -f compose-shared.yml up -d --force-recreate traefik',

  async versions(api, root) {
    const files = (await api.listDir(root)).map(e => e.name)
      .filter(n => /^compose\.[a-z0-9]+\.yml$/.test(n) && n !== 'compose.base-ps.yml')
    const out = []
    for (const f of files) {
      const tag = f.slice(8, -4)
      const txt = await api.readText(`${root}/${f}`)
      const ver = (txt.match(/PS_VERSION:\s*"?([^"\s]+)/) || [])[1] || '?'
      const php = txt.match(/context:\s*\.\/images\/php(\d)(\d+)/) || [null, '8', '1']
      out.push({ tag, ver, name: 'PrestaShop ' + ver.replace(/-.*$/, ''), php: `${php[1]}.${php[2]}` })
    }
    return out.sort((a, b) => b.ver.localeCompare(a.ver, undefined, { numeric: true }))
  },

  // Reads the blocks bin/dev and bin/api-target manage in defines_custom.inc.php.
  async versionState(api, root, tag) {
    let t
    try { t = await api.readText(`${root}/src/${tag}/config/defines_custom.inc.php`) } catch { return { installed: false } }
    const block = (start, end) => {
      const i = t.indexOf(start)
      if (i < 0) return ''
      const j = t.indexOf(end, i)
      return t.slice(i, j < 0 ? undefined : j)
    }
    const dev = (block('// >>> packetery-dev DEV MODE', '// <<< packetery-dev DEV MODE').match(/true|false/) || [])[0]
    const stage = /define\('_PACKETERY_SOAP_WSDL_URL_'/.test(block('// >>> packetery-dev SOAP WSDL override', '// <<< packetery-dev SOAP WSDL override'))
    return { installed: true, dev: dev === 'true' ? true : dev === 'false' ? false : null, api: stage ? 'stage' : 'prod' }
  },

  primary: env => env.DEFAULT_PS,
  url: t => `https://${t}.localhost`,
  admin: (t, env) => `https://${t}.localhost/${env.PS_FOLDER_ADMIN || 'admin'}`,

  // v = takes a version (PS=), inst = also an agent instance, term = interactive, opens in Terminal,
  // all = works on the whole stack, so it never runs together with another operation.
  commands: [
    { g: 'Běh', m: 'up', t: 'Spustit verzi', d: 'Nahodí sdílené služby, MariaDB a verzi.', v: 1 },
    { g: 'Běh', m: 'down', t: 'Zastavit verzi', d: 'Data zůstanou.', v: 1 },
    { g: 'Běh', m: 'down-all', t: 'Zastavit vše', d: 'Všechny verze + infra. Instance agentů nechá běžet.', all: 1 },
    { g: 'Běh', m: 'build', t: 'Přestavět image', d: 'Po úpravě Dockerfile.', v: 1 },
    { g: 'Běh', m: 'status', t: 'Stav (make status)', d: 'Výpis stavu, jak ho znáš z terminálu.' },
    { g: 'Běh', m: 'drop', t: 'Smazat verzi', d: 'Schéma, src/ i image. Primární verzi odmítne.', v: 1, danger: 'Nevratně smaže schéma, src/ i image' },
    { g: 'Kvalita modulu', m: 'check', t: 'Kontroly (check:all)', d: 'PHPStan, coding standard, lint.', v: 1, inst: 1 },
    { g: 'Kvalita modulu', m: 'fix', t: 'Opravit styl (fix:all)', d: 'Automatické opravy coding standardu.', v: 1, inst: 1 },
    { g: 'Kvalita modulu', m: 'test', t: 'Unit testy', d: 'PHPUnit — PHP 8.3+ (ps91).', v: 1, inst: 1 },
    { g: 'Kvalita modulu', m: 'test-coverage', t: 'Pokrytí testy', d: 'HTML report do coverage/index.html.', v: 1, inst: 1 },
    { g: 'Kvalita modulu', m: 'translations', t: 'Chybějící překlady', d: 'Missing a orphan stringy CZ/SK na aktuální větvi.', v: 1, inst: 1 },
    { g: 'Konfigurace', m: 'configure', t: 'Aplikovat profil', d: 'Srovná shop podle tools/profiles. ARGS="--dry-run" jen vypíše.', v: 1, args: '--dry-run' },
    { g: 'Konfigurace', m: 'carriers', t: 'Dostupní dopravci', d: 'Výpis Zásilkovna dopravců — odsud packeta_id.', v: 1, country: 1 },
    { g: 'Konfigurace', m: 'api-stage', t: 'API → stage', d: 'SOAP/WSDL cíl modulu na stage.', v: 1 },
    { g: 'Konfigurace', m: 'api-prod', t: 'API → produkce', d: 'Zpět na produkční URL.', v: 1 },
    { g: 'Konfigurace', m: 'dev-on', t: 'Dev režim zapnout', d: '_PS_MODE_DEV_ = true, bez restartu.', v: 1 },
    { g: 'Konfigurace', m: 'dev-off', t: 'Dev režim vypnout', d: '_PS_MODE_DEV_ = false.', v: 1 },
    { g: 'Upgrade PS', m: 'au-new-version', t: 'Dostupné updaty PS', d: 'Autoupgrade CLI.', v: 1 },
    { g: 'Upgrade PS', m: 'au-modules', t: 'Kontrola modulů', d: 'Autoupgrade CLI.', v: 1 },
    { g: 'Upgrade PS', m: 'au-backups', t: 'Zálohy autoupgrade', d: 'Rollback body z předchozích upgradů.', v: 1 },
    { g: 'Upgrade PS', m: 'ps-upgrade', t: 'Upgradovat PS', d: 'In-place v rámci majoru, předtím záloha. Ptá se.', v: 1, term: 1 },
    { g: 'E2E', m: 'e2e', t: 'E2E testy', d: 'Playwright. Volá PRODUKČNÍ Packeta API.', v: 1, inst: 1, args: 'packet-submit-flow --headed' },
    { g: 'E2E', m: 'e2e-install', t: 'Připravit E2E', d: 'Node deps + prohlížeč (jednorázově).' },
    { g: 'E2E', m: 'e2e-report', t: 'Report posledního běhu', d: 'Spustí server s reportem.', v: 1, inst: 1, term: 1 },
    { g: 'Nástroje', m: 'shell', t: 'Shell v kontejneru', d: 'Bash jako www-data.', v: 1, inst: 1, term: 1 },
    { g: 'Nástroje', m: 'logs', t: 'Logy verze', d: 'docker logs -f.', v: 1, inst: 1, term: 1 },
    { g: 'Nástroje', m: 'php', t: 'PHP CLI', d: 'Např. ARGS="bin/console cache:clear".', v: 1, inst: 1, term: 1, args: 'bin/console ' },
    { g: 'Nástroje', m: 'mysql', t: 'MariaDB konzole', d: 'root / asdf.', term: 1 },
    { g: 'Nástroje', m: 'certs', t: 'HTTPS certifikáty', d: 'mkcert pro domény všech verzí.' },
    { g: 'Nástroje', m: 'shared', t: 'Spustit sdílené služby', d: 'Traefik, Adminer, Mailpit.', all: 1 },
    { g: 'Nástroje', m: 'shared-down', t: 'Shodit sdílené služby', d: 'Traefik, Adminer, Mailpit — i pro wp-docker.', all: 1, danger: 'Odstřihne i běžící wp-docker' },
  ],
}]
