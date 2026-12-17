# Dev panel

Aplikace pro macOS na ovládání lokálních dev-stacků: přehled verzí a jejich stavu, spouštění a zastavování, přepínání API Packety a dev režimu, katalog `make` příkazů s paletou ⌘K, editor konfiguračních profilů a ikona v menu baru. Zatím umí PrestaShop dev-stack (`ps-docker`).

Panel je jen nadstavba. Spouští stávající `make` příkazy stacku a čte soubory, které stack už má (`compose.*.yml`, `.env`, `src/<tag>/config/defines_custom.inc.php`, `instances/`). Do stacku nic nepřidává, takže kdo panel nepoužívá, nic nepozná.

- Příkazy běží přes `/bin/zsh -l` ve složce stacku, výstup je v konzoli dole. Běžící příkaz jde zastavit (zastaví i to, co pod ním make spustil).
- Interaktivní příkazy (shell, logy, mysql, ps-upgrade, php) se otevřou v Terminálu. Poprvé se macOS zeptá, jestli smí Dev panel ovládat Terminál.
- Zavřením okna se panel jen skryje, běžící příkazy i ikona v menu baru zůstanou. Ukončení je ⌘Q.
- Když Docker Desktop neběží, panel to oznámí a sám ho nespouští.
- Složka stacku je v Nastavení (⌘,), výchozí `~/dev/pes-projects-docker/ps-docker`.
- Profily (`tools/profiles/base.yml` a `<tag>.yml`) se upravují ve formuláři. Uložení mění jen upravené hodnoty, komentáře, pořadí a styl řádků zůstanou (na stávajících profilech je výstup bez úprav shodný se vstupem; neobvykle ručně formátovaný YAML může serializer sjednotit). Přepínačem nahoře se volí, zda upravuješ nastavení pro všechny verze, nebo jen pro jednu; u jedné verze jsou společné hodnoty jen ke čtení a „Upravit jen pro …“ je zkopíruje do jejího souboru. Když se soubor mezitím změnil mimo panel, uložení odmítne. „Ukázat, co se změní“ a „Použít“ spustí `make configure` (nanečisto / naostro) v kontejneru vybrané verze; neuložené změny nejdřív uloží.

Další stack se přidá jako další objekt v [`src/stacks.js`](src/stacks.js).

## Struktura

- `src/` – rozhraní (Vite, čistý JavaScript). `api.js` volá Rust v aplikaci, v prohlížeči ukázková data z `mock.js`.
- `src-tauri/` – aplikace pro macOS (Tauri 2): čtení souborů, spouštění příkazů, Terminál, aktualizace.

## Vývoj

Vše běží v Dockeru, na počítači není potřeba Rust ani Node.

```sh
docker compose up web
```

Rozhraní je na http://localhost:5191 s ukázkovými daty. Skutečné příkazy a soubory fungují jen v aplikaci, protože běží na Macu, ne v kontejneru.

```sh
docker compose run --rm --no-deps web npm run build   # build rozhraní
docker compose run --rm rust                          # cargo check Tauri části (Linux)
```

## Build

Aplikaci staví GitHub Actions (`.github/workflows/build.yml`) po pushi značky `v*`, `.dmg` je pak v Releases. Aplikace má ad-hoc podpis (bez účtu u Applu).

Aplikace se aktualizuje sama: při spuštění a z menu („Zkontrolovat aktualizace…“) se podívá na `latest.json` v posledním Release a novou verzi po potvrzení nainstaluje. Aktualizace podepisuje build klíčem z tajemství repozitáře `TAURI_SIGNING_PRIVATE_KEY` (bez hesla), veřejná část je v `tauri.conf.json`. Při ztrátě klíče je potřeba nový pár a jedna ruční instalace.

Verze je v `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` a `src-tauri/Cargo.lock` (u balíčku `devpanel`) – při vydání zvyš všechny tři shodně.
