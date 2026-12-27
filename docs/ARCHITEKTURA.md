# Konfigurator boneIO — architektura

## Idea

Każdy obwód i każdy przycisk opisujesz **raz**, w jednym projekcie. Z niego powstają:

- plik ESPHome dla każdego sterownika, z obszarami, urządzeniami podrzędnymi, zdarzeniami przycisków i lokalną logiką,
- automatyzacje Home Assistant dla reguł obejmujących kilka sterowników,
- plan pięter, pokoi i etykiet dla HA,
- zestawienie obwodów dla elektryka.

Narzędzie samo decyduje, gdzie uruchomić regułę. Jeśli wszystko, czego dotyczy, jest na jednym sterowniku, reguła działa lokalnie i nie potrzebuje HA. W pozostałych przypadkach działa przez HA.

## Części

| Część | Plik | Stan |
|---|---|---|
| Profile płyt boneIO, skopiowane automatycznie z oficjalnego repozytorium `boneIO-eu/esphome` (commit 784b365, 2026-11-02) | `konfigurator/app/web/js/profiles-boneio.js`, `tools/extract_profiles.py` | 32x10/Cover/Cover Mix v0.7 i v0.5–0.6, 8x10A Gen2, Input24 Gen2 |
| Profil ogólny „dowolne ESP32" (własne piny GPIO, Wi-Fi) | `konfigurator/app/web/js/gen.js` | działa |
| Generator ESPHome | `konfigurator/app/web/js/gen.js` | pliki dla wszystkich 5 profili przechodzą `esphome config` (ESPHome 2026.11.2), także pliki wyeksportowane z GUI po edycji; kompilacji ani testu na sprzęcie nie było |
| Reguły z klocków (Blockly 13.5) → reguły → YAML / automatyzacje HA | `konfigurator/app/web/js/blocks.js` | działa |
| GUI: rozdzielnica, obwody, przyciski, logika, pokoje, eksport | `konfigurator/app/web/` | w przeglądarce (localStorage) albo w dodatku HA (zapis na serwerze) |

### Jak generator rozwiązuje znane bolączki

- **Każdy obwód to urządzenie podrzędne** z `relation: child` i `area_id` (ESPHome ≥ 2026.11). W HA trafia od razu do właściwego pokoju jako „Sufit", a nie „boneIO Light 07".
- **Pary wyjść w trybie rolety** (płyty gen1): narzędzie przełącza oficjalny pakiet `boards/output/…` na `boards/cover/…`. Blokadę obu kierunków (interlock) daje sprzęt producenta, nie własny kod.
- **Przyciski:** filtr drgań styków; `on_press` (natychmiast), gdy wejście ma tylko kliknięcie; `on_multi_click`, gdy ma też podwójne kliknięcie albo przytrzymanie. Każde kliknięcie trafia do HA jako encja `event`.
- **Lokalnie albo „decyduje HA":** lokalne akcje działają przez przełącznik `local_control`. W trybie „decyduje HA" sterownik wykonuje je sam tylko wtedy, gdy HA jest niedostępny (`api.connected`).
- **Reguły między sterownikami nie zgadują `entity_id`.** Sterownik wysyła zdarzenie `esphome.ks_button` (HA przyjmuje je bez dodatkowych uprawnień). Automatyzacja HA wywołuje akcję API sterownika docelowego, np. `esphome.boneio_r2_ks_r2_o07_toggle`. Nazwy są deterministyczne.
- **Klucz API** jest losowany raz i trwale zapisywany w projekcie. OTA używa tego samego klucza (`encryption: {}`), bez osobnego hasła.

## Dodatek do Home Assistant (zrobione w 0.1)

```
Home Assistant
├─ Dodatek „Konfigurator boneIO" (panel w pasku bocznym przez Ingress, obraz bazowy ESPHome)
│   ├─ web/ — to samo GUI co w wersji przeglądarkowej; cała generacja YAML dzieje się w przeglądarce (gen.js)
│   ├─ server.py (aiohttp) — robi to, czego przeglądarka nie może:
│   │   • /api/project            projekt w /data/projekt.json (zapis po każdej zmianie)
│   │   • /api/plan, /api/apply   porównanie i zapis plików do /homeassistant/esphome (+ kopie w .konfigurator-kopie,
│   │                             dopisanie kluczy do secrets.yaml, ochrona plików pisanych ręcznie)
│   │   • /api/esphome/validate|install/<węzeł>   `esphome config` / `esphome run --no-logs --device <adres>`
│   │   • /api/jobs/<id>          dziennik zadań (odpytywany z GUI)
│   │   • /api/backups/*          kopie zapasowe projektu i plików ESPHome
│   └─ ha.py — Home Assistant:
│       • odczyt sterowników ESPHome z .storage (wykrywanie płyt boneIO po modelu, zachowanie istniejącego klucza API)
│       • WebSocket: piętra, pokoje, etykiety, pokój i etykiety urządzeń podrzędnych (idempotentnie)
│       • REST: automatyzacje `ks_*` (stare z tym prefiksem są usuwane, Twoich nie rusza)
│       • config flow `esphome`: dodanie sterownika z kluczem szyfrowania, bez ręcznego wklejania
└─ ESPHome Device Builder — dalej działa na tych samych plikach (można wgrywać stamtąd)
```

Tryby pracy w GUI:

- **Prosty** (domyślny): Start (kreator: pokoje + liczby → gotowy projekt), Rozdzielnica, Przyciski, Pokoje, Wdrożenie („Zrób wszystko").
- **Zaawansowany**: dodatkowo Obwody (tabela), Logika (klocki), Eksport (pliki do skopiowania), Ustawienia (czasy kliknięć,
  wersja ESPHome, strefa czasowa, własny YAML na sterowniku jako pakiet, import obwodów z arkusza, **kopie zapasowe**).

## Dalsze kroki

1. **Import istniejących plików:** odczyt adoptowanego YAML boneIO, rozpoznanie wyjść, wejść i `light.toggle`, utworzenie projektu.
2. **Więcej profili:** ściemniacze Gen2 (`monochromatic`/`cwww`/`rgbw`), boneIO Black (MQTT), KinCony, płyty z MCP23017.
3. **Sterowanie między sterownikami bez HA:** ESPHome `packet_transport` przez UDP, żeby reguły międzysterownikowe działały przy awarii HA.
4. **Podgląd zmian w HA przed synchronizacją** (dziś synchronizacja tylko dodaje i poprawia, nigdy nie usuwa pokoi ani pięter).
5. **Testy na sprzęcie:** kompilacja i wgranie na 32x10 v0.7 i 8x10A Gen2, dostrojenie czasów multi-click.

## Kopie zapasowe i przywracanie

Konfigurator automatycznie tworzy kopie zapasowe:

### Kopie projektu (`/data/backups/projects/`)
- **Automatyczne**: przed każdym zapisem, przed wdrożeniem, przed przywróceniem innej kopii
- **Ręczne**: przycisk „Utwórz kopię ręcznie" w ustawieniach
- **Deduplikacja**: identyczne kopie w krótkim odstępie czasu są pomijane
- **Retencja**: max 50 kopii, max 30 dni
- **Przywracanie**: w ustawieniach lista kopii z podglądem i przyciskami przywrócenia

### Kopie plików ESPHome (`/homeassistant/esphome/.konfigurator-kopie/`)
- **Automatyczne**: przed każdym zapisem plików do katalogu ESPHome
- **Retencja**: max 20 kopii, max 30 dni
- **Przywracanie**: w ustawieniach lista kopii z listą plików

### Bezpieczeństwo kopii
- Kopie zawierają klucze API sterowników — traktuj je jak hasło
- Nazwa pliku kopii jest walidowana (ochrona przed path traversal)
- Przy przywracaniu najpierw tworzona jest kopia obecnego stanu

## Bezpieczeństwo

### Kontrola dostępu
- Jako dodatek HA: dostęp tylko przez Ingress (sprawdzany adres IP)
- Standalone: serwer domyślnie nasłuchuje tylko na localhost
- Wszystkie żądania otrzymują nagłówki bezpieczeństwa (X-Content-Type-Options, X-Frame-Options)

### Ochrona sekretów
- Klucze API przechowywane tylko w `projekt.json` i `secrets.yaml`
- Sekrety są redagowane w logach zadań (wzorce: api_key, noise_psk, password, Bearer)
- W diffach pokazywane są tylko nazwy zmienionych kluczy, nie wartości

### Walidacja danych wejściowych
- Ścieżki plików: tylko dozwolone wzorce, ochrona przed path traversal
- Nazwy węzłów: tylko małe litery, cyfry i myślniki
- Klucze API: tylko znaki Base64, limit długości
- Adresy hostów: tylko dozwolone znaki, limit długości
- Porty: zakres 1-65535

### Ochrona przed niebezpiecznymi operacjami
- Pliki pisane ręcznie (bez znacznika konfiguratora) wymagają potwierdzenia przed nadpisaniem
- Przed wdrożeniem wymagane potwierdzenie użytkownika
- Zadania ESPHome mają timeout (20 minut)
- Kreator wymaga potwierdzenia przy zastępowaniu istniejącego projektu

## Ograniczenia

- Bez dodatku zapis jest tylko w przeglądarce. `projekt.json` zawiera klucze API — traktuj go jak hasło.
- Reguły HA z warunkiem na obwodzie z innego sterownika używają przewidywanego `entity_id`.
- Backend testowany na atrapie Home Assistant (tests/test_server.py) i z prawdziwym `esphome config`; obrazu dodatku nie budowano, a z prawdziwym HA nie łączono.
- Wygenerowanych plików nie kompilowano i nie wgrywano na sprzęt. Czasy multi-click (0,4 s / 0,3 s / 0,7 s) to wartości startowe do dostrojenia.
- Rolety na płytach bez par „roleta" (8x10A Gen2, dowolne ESP32) blokują przeciwny kierunek kolejnością akcji (wyłącz → 50 ms → włącz), a nie sprzętowym interlockiem — przy silnikach rolet warto dodać blokadę w obwodzie.

## Testy

- `node tools/unit.mjs` — szybkie testy generatora i kreatora.
- `tools/check-esphome.sh` — generuje pliki (przykładowy dom, wszystkie profile, kreator) i sprawdza każdy `esphome config`.
- `pytest` — backend: zapis plików, kopie, ochrona ścieżek, zadania ESPHome, synchronizacja z atrapą HA, **kopie zapasowe i bezpieczeństwo**.
