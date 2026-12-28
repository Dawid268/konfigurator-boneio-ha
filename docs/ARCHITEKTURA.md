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
| Automatyczna konfiguracja bez AI: kreator + HA + import plików ESPHome → propozycja z podglądem różnic | `konfigurator/app/web/js/auto.js`, `js/wdrozenie.js` | działa; nic nie jest stosowane bez zatwierdzenia w podglądzie |
| Import istniejących plików ESPHome (skan katalogu `esphome/` albo wklejony YAML, także akcje między sterownikami i oryginalne identyfikatory) | `konfigurator/app/esphome_yaml.py` (serwer), `js/auto.js` (klient) | działa |
| GUI: rozdzielnica, obwody, przyciski, logika, pokoje, eksport, przegląd domu, test wejść/wyjść | `konfigurator/app/web/` | w przeglądarce (localStorage) albo w dodatku HA (zapis na serwerze) |
| Opcjonalny asystent AI (meta/openai/anthropic): propozycja łączona z projektem, walidowana, bez sekretów | `konfigurator/app/ai.py` | działa tylko po ustawieniu dostawcy i klucza (opcje dodatku albo zmienne środowiskowe) |

### Jak generator rozwiązuje znane bolączki

- **Każdy obwód to urządzenie podrzędne** z `relation: child` i `area_id` (ESPHome ≥ 2026.11). W HA trafia od razu do właściwego pokoju jako „Sufit", a nie „boneIO Light 07".
- **Pary wyjść w trybie rolety** (płyty gen1): narzędzie przełącza oficjalny pakiet `boards/output/…` na `boards/cover/…`. Blokadę obu kierunków (interlock) daje sprzęt producenta, nie własny kod.
- **Przyciski:** filtr drgań styków; `on_press` (natychmiast), gdy wejście ma tylko kliknięcie; `on_multi_click`, gdy ma też podwójne kliknięcie albo przytrzymanie. Każde kliknięcie trafia do HA jako encja `event`.
- **Lokalnie albo „decyduje HA":** lokalne akcje działają przez przełącznik `local_control`. W trybie „decyduje HA" sterownik wykonuje je sam tylko wtedy, gdy HA jest niedostępny (`api.connected`).
- **Reguły między sterownikami nie zgadują `entity_id`.** Sterownik wysyła zdarzenie `esphome.ks_button` (HA przyjmuje je bez dodatkowych uprawnień). Automatyzacja HA wywołuje akcję API sterownika docelowego, np. `esphome.boneio_r2_ks_r2_o07_toggle`. Nazwy są deterministyczne.
- **Klucz API** jest losowany raz i trwale zapisywany w projekcie. OTA używa tego samego klucza (`encryption: {}`), bez osobnego hasła.

## Dodatek do Home Assistant (wersja 0.3.0)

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
│   │   • /api/backups/*          kopie zapasowe projektu i plików ESPHome, przywracanie
│   │                             (też łączone: pliki ESPHome + powiązany projekt)
│   │   • /api/ha/bindings        dokładne powiązania obwodów/wejść z encjami HA i ich
│   │                             stany (dla encji `event` także rzeczywisty `event_type`
│   │                             z atrybutów stanu HA — przegląd domu pokazuje rodzaj
│   │                             naciśnięcia także przy prawdziwym HA)
│   │   • /api/esphome/test/…     test wyjścia przez dokładną encję; nasłuch wejść
│   │                             (listen/start|poll) rozpoznaje fizyczny przycisk po encji
│   │   • /api/esphome/files|parse  skan katalogu ESPHome i parsowanie YAML do importu
│   │   • /api/ha/automation-backups  kopie automatyzacji `ks_` sprzed synchronizacji
│   └─ ha.py — Home Assistant:
│       • odczyt sterowników ESPHome z .storage (wykrywanie płyt boneIO po modelu, zachowanie istniejącego klucza API)
│       • WebSocket: piętra, pokoje, etykiety, pokój i etykiety urządzeń podrzędnych (idempotentnie)
│       • REST: automatyzacje `ks_*` — automatyzacje `ks_` spoza projektu są przed
│         synchronizacją wypisywane i usuwane dopiero po wyraźnym potwierdzeniu
│         użytkownika; zmieniane/usuwane `ks_` są wcześniej kopiowane (przywracanie
│         kopii). Twoich automatyzacji (bez prefiksu `ks_`) nigdy nie rusza
│       • config flow `esphome`: dodanie sterownika z kluczem szyfrowania, bez ręcznego wklejania
│       • dopasowanie urządzeń wyłącznie po identyfikatorach ESPHome z rejestrów HA
│         (nigdy po nazwach) — używają go przegląd domu, test wyjść i nasłuch wejść;
│         brak dopasowania oznacza brak danych, a nie zgadywanie encji
└─ ESPHome Device Builder — dalej działa na tych samych plikach (można wgrywać stamtąd)
```

Tryby pracy w GUI. Nawigacja prowadzi w pięciu krokach (pasek postępu pokazuje następny krok):
**1. Start → 2. Pokoje i urządzenia → 3. Automatyzacje → 4. Wdrożenie → 5. Mój dom**; widoki
szczegółowe są w pasku pod nawigacją.

- **Prosty** (domyślny): Start (pierwszy start prowadzony w trzech krokach: gotowe pokoje + liczby →
  propozycja; szybka konfiguracja z podglądem; import plików ESPHome), Rozdzielnica, Przyciski,
  Pokoje, Wdrożenie („Zrób wszystko" z podsumowaniem przed zapisem), Mój dom (przegląd na żywo),
  Kopie i ustawienia, Asystent AI.
- **Zaawansowany**: dodatkowo Obwody (tabela), Eksport (pliki do skopiowania), a w **Kopie
  i ustawienia**: czasy kliknięć, wersja ESPHome, strefa czasowa, własny YAML na sterowniku jako
  pakiet, import obwodów z arkusza, import istniejącego pliku ESPHome, **kopie zapasowe**.
  Przełącznik trybu jest w nagłówku; na telefonie — w menu *Projekt* (nagłówek zostaje zwarty).

## Dalsze kroki

1. **Więcej profili:** ściemniacze Gen2 (`monochromatic`/`cwww`/`rgbw`), boneIO Black (MQTT), KinCony, płyty z MCP23017.
2. **Sterowanie między sterownikami bez HA:** ESPHome `packet_transport` przez UDP, żeby reguły międzysterownikowe działały przy awarii HA.
3. **Pełny podgląd zmian w HA przed synchronizacją:** podgląd plików ESPHome i podsumowanie wdrożenia (w tym lista `ks_` do usunięcia) już są; synchronizacja nadal tylko dodaje i poprawia — nigdy nie usuwa pięter ani pokoi.
4. **Testy na sprzęcie:** kompilacja i wgranie na 32x10 v0.7 i 8x10A Gen2, dostrojenie czasów multi-click.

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
- **Przywracanie**: w ustawieniach lista kopii z listą plików; dostępne jest też przywracanie
  **łączone** — pliki ESPHome wraz z projektem zapisanym przy tej kopii

### Kopie automatyzacji `ks_` sprzed synchronizacji
- Przed synchronizacją zapisywane są konfiguracje wszystkich automatyzacji `ks_`, które ta
  synchronizacja zmieni albo (po potwierdzeniu) usunie; kopie przywrócisz z karty Wdrożenie

### Automatyczna konfiguracja, przegląd domu i test wejść/wyjść

- **Automatyczna konfiguracja** (`js/auto.js`) nie zmienia projektu „po cichu": buduje propozycję
  z kopii projektu + kreatora + HA (same pokoje z HA, bez wymyślanych obwodów) + zaimportowanych
  plików ESPHome i pokazuje diff (dodane/zmienione sterowniki, pokoje, obwody, wejścia, reguły)
  w podglądzie, w którym nazwę i pokój obwodu da się jeszcze poprawić. Zastosowanie poprzedza
  kopia projektu (`before-replace`); ponowne uruchomienie dokłada dane, nie kasuje projektu.
- **Przegląd domu** pobiera `/api/ha/bindings` i odświeża stany w miejscu (poll co 5 s tylko
  na tej karcie — fokus i wyszukiwanie przeżywają odświeżenie). Powiązania rozwiązuje wyłącznie
  rejestr urządzeń/encji HA po identyfikatorach ESPHome. Stany wejść są tłumaczone na polskie:
  dla przycisków rodzaj naciśnięcia bierze backend z `attributes.event_type` encji `event`
  (frontend pokazuje „pojedyncze/podwójne naciśnięcie · czas"), czujniki otwarcia pokazują
  otwarte/zamknięte.
- **Test wyjść** idzie tą samą dokładną ścieżką (jedna aktywna encja obwodu, potwierdzenie
  przed każdym przełączeniem, zero zgadywania). **Nasłuch wejść** polluje encje zdarzeń/
  binary_sensor z dokładnego urządzenia podrzędnego; wejścia bez obserwowalnej encji dostają
  jawną uwagę z instrukcją (m.in. opcja „Udostępniaj nieużywane wejścia” w firmware).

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

### Opcjonalne AI

- Dostawcę (`meta`, `openai`, `anthropic`) wybiera najpierw ustawienie projektu
  (`settings.ai.provider`), potem opcja dodatku `ai_provider`. Klucz pochodzi wyłącznie ze
  zmiennych środowiskowych albo opcji dodatku `ai_api_key` — każdy dostawca ma w `ai.py` własną
  listę zmiennych: `KS_AI_KEY` (wspólna) oraz `MODEL_API_KEY` (meta), `OPENAI_API_KEY` (openai),
  `ANTHROPIC_API_KEY` (anthropic); zmienne mają pierwszeństwo przed opcją dodatku.
- Do dostawcy trafia tylko allowlista projektu (`strip_secrets`): bez kluczy API, `haEntry`,
  własnego YAML, adresów i `settings.ai`; teksty są dodatkowo czyszczone z sekretów.
- Odpowiedź modelu jest łączona z oryginałem (`merge_project`): pominięte pola i elementy
  zostają, pola niewidoczne dla AI zawsze wracają z oryginału, usunięcia tylko jawne (`_delete`),
  a wynik jest walidowany przed pokazaniem szczegółowego podglądu zmian do wyboru.

### Walidacja danych wejściowych
- Ścieżki plików: tylko dozwolone wzorce, ochrona przed path traversal
- Nazwy węzłów: tylko małe litery, cyfry i myślniki
- Klucze API: tylko znaki Base64, limit długości
- Adresy hostów: tylko dozwolone znaki, limit długości
- Porty: zakres 1-65535

### Ochrona przed niebezpiecznymi operacjami
- Pliki pisane ręcznie (bez znacznika konfiguratora) wymagają potwierdzenia przed nadpisaniem
- Przed wdrożeniem wymagane potwierdzenie użytkownika; automatyzacje `ks_` spoza projektu
  są usuwane dopiero po osobnym, wyraźnym potwierdzeniu (i z kopią zapasową)
- Test wyjść wymaga potwierdzenia każdego przełączenia i trafia tylko do dokładnej encji
- Zadania ESPHome mają timeout (20 minut)
- Kreator wymaga potwierdzenia przy zastępowaniu istniejącego projektu

## Ograniczenia

- Bez dodatku zapis jest tylko w przeglądarce. `projekt.json` zawiera klucze API — traktuj go jak hasło.
- Reguły HA z warunkiem na obwodzie z innego sterownika używają przewidywanego `entity_id`.
- Przegląd domu, test wyjść i nasłuch wejść wymagają dokładnego dopasowania urządzeń po identyfikatorach ESPHome; bez niego pokazują brak danych zamiast zgadywać encji.
- Backend testowany na atrapie Home Assistant (tests/) i z prawdziwym `esphome config`; obrazu dodatku nie budowano, a z prawdziwym HA nie łączono.
- Wygenerowanych plików nie kompilowano i nie wgrywano na sprzęt. Czasy multi-click (0,4 s / 0,3 s / 0,7 s) to wartości startowe do dostrojenia.
- Rolety na płytach bez par „roleta" (8x10A Gen2, dowolne ESP32) blokują przeciwny kierunek kolejnością akcji (wyłącz → 50 ms → włącz), a nie sprzętowym interlockiem — przy silnikach rolet warto dodać blokadę w obwodzie.

## Testy

- `node tools/unit.mjs` — szybkie testy generatora, kreatora, automatycznej konfiguracji i przeglądu domu.
- `tools/check-esphome.sh` — generuje pliki (przykładowy dom, wszystkie profile, kreator) i sprawdza każdy `esphome config`.
- `pytest` — backend: zapis plików, kopie i przywracanie, ochrona ścieżek, zadania ESPHome, synchronizacja z atrapą HA, dokładne powiązania (w tym `event_type`), testy wejść/wyjść, **bezpieczeństwo**, AI.
- Playwright (`tests/e2e/`) — pierwszy start, automatyczna konfiguracja i import, kopie/przywracanie, przegląd domu na żywo, widok mobilny (w tym przełącznik trybu w menu *Projekt*) oraz zrzuty ekranu do dokumentacji.
