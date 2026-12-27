# Konfigurator boneIO

Jedno narzędzie do konfiguracji sterowników **boneIO** razem z **ESPHome** i **Home Assistant**.
Opisujesz dom (pokoje, światła, rolety, przyciski), a konfigurator:

- rozkłada obwody na wyjścia sterowników i podłącza przyciski,
- generuje pliki ESPHome na bazie oficjalnych pakietów boneIO,
- zapisuje je, sprawdza i wgrywa na sterowniki,
- dodaje sterowniki do Home Assistant (z kluczem szyfrowania, bez wklejania),
- tworzy piętra, pokoje i etykiety, przypisuje do nich urządzenia i zapisuje automatyzacje.

Każdy obwód trafia do HA jako osobne urządzenie we właściwym pokoju („Salon · Sufit”), a nie jako „boneIO Light 07”.
Przyciski działają lokalnie na sterowniku, także gdy HA nie działa.

### Programowanie wejść i wyjść

- **Kliknij zacisk** na rysunku rozdzielnicy, żeby go opisać. Wolne wyjście pyta tylko o jedno: światło, gniazdo czy roleta.
- **Łącz przez wskazanie:** przy przycisku kliknij ikonę celownika i wskaż wyjście na rozdzielnicy (także na innym sterowniku).
  Działa też w drugą stronę: przy obwodzie „Przypisz przycisk” i wskaż wejście. Wolne wejście od razu staje się przyciskiem.
- **Albo wybierz z listy:** lista akcji z wyszukiwaniem, pogrupowana po pokojach (najpierw pokój przycisku), z gotowymi
  „Zgaś pokój / piętro / cały dom”. Klawiatura: strzałki, Enter, Esc.
- **Widać połączenia:** po najechaniu lub zaznaczeniu zacisku podświetlają się zaciski z nim połączone, z ikoną gestu
  (klik, podwójne, przytrzymanie). Przy obwodzie widać listę przycisków, które nim sterują, z przyciskiem „Odłącz”.
- Po zaciskach chodzisz strzałkami, każdą zmianę cofa Ctrl+Z.

| Przycisk i jego połączenia | Wybór akcji | Wskazywanie na rozdzielnicy |
|---|---|---|
| ![](docs/przycisk.png) | ![](docs/wybor-akcji.png) | ![](docs/wskazywanie.png) |

| Start (kreator) | Wdrożenie |
|---|---|
| ![Start](docs/start.png) | ![Wdrożenie](docs/wdrozenie.png) |

![Rozdzielnica](docs/rozdzielnica.png)

## Dla kogo

| Jeśli… | Zacznij od |
|---|---|
| chcesz po prostu, żeby działało | **tryb prosty**: zakładka *Start* → wpisz pokoje → *Utwórz projekt* → *Wdrożenie* → **Zrób wszystko** |
| wolisz opisać dom słowami | **asystent AI**: zakładka *Start* → wpisz opis po polsku → *Wygeneruj z opisu* → zatwierdź → *Wdrożenie* |
| jesteś instalatorem albo znasz ESPHome | **tryb zaawansowany**: tabela obwodów, logika z klocków, podgląd YAML, własny YAML na sterowniku, import obwodów z Excela |

Przełącznik trybu jest w górnym pasku. Oba tryby pracują na tym samym projekcie.

## Instalacja jako dodatek do Home Assistant (zalecane)

1. W Home Assistant: **Ustawienia → Dodatki → Sklep z dodatkami**, menu **⋮ → Repozytoria**.
2. Dodaj adres: `https://github.com/Dawid268/konfigurator-boneio-ha`
3. Zainstaluj **Konfigurator boneIO**, uruchom go i włącz „Pokaż na pasku bocznym”.
4. Otwórz panel **boneIO** w pasku bocznym.

Dodatek korzysta z tego samego katalogu `esphome/` co ESPHome Device Builder, więc pliki widać też tam.
Przed każdym nadpisaniem robi kopię w `esphome/.konfigurator-kopie/` i nie nadpisuje plików pisanych ręcznie bez pytania.

> Stan: wersja 0.1, **eksperymentalna**. Obrazu dodatku nie budowano jeszcze na prawdziwym Home Assistant OS
> i nie wgrywano firmware na sprzęt — szczegóły w sekcji *Co jest sprawdzone*.

## Krok po kroku (tryb prosty)

1. **Start** — wpisz piętra i pokoje. Przy każdym pokoju: ile świateł, gniazd, rolet i przycisków.
   Jeśli sterowniki są już w HA, konfigurator je znajdzie (przycisk *Użyj*) i zachowa ich klucze.
   Gdy wyjść lub wejść zabraknie, *Dobierz sterowniki automatycznie* doda kolejny moduł.
2. **Rozdzielnica** — sprawdź przydział: kliknij zacisk, żeby zmienić nazwę, pokój albo rodzaj obwodu.
3. **Przyciski** — co robi kliknięcie, podwójne kliknięcie i przytrzymanie (domyślnie: światło / drugie światło / zgaś pokój).
4. **Wdrożenie** → **Zrób wszystko**: zapis plików → sprawdzenie → wgranie (po potwierdzeniu) → dodanie do HA → pokoje, etykiety, automatyzacje.
5. Wydrukuj zestawienie dla elektryka (tryb zaawansowany → Eksport → `zestawienie.md`).

## Bez Home Assistant (tylko przeglądarka)

Otwórz `konfigurator/app/web/index.html` przez dowolny serwer HTTP, np.:

```bash
cd konfigurator/app/web && python3 -m http.server 8000
```

W tym trybie nic nie jest zapisywane poza przeglądarką. Pliki kopiujesz z zakładki **Eksport** i wklejasz w ESPHome Device Builder.

## Uruchomienie serwera poza HA (dla technicznych)

```bash
pip install -r konfigurator/requirements.txt esphome
cd konfigurator
python -m app.server --config /ścieżka/do/konfiguracji/homeassistant \
                     --ha-url http://homeassistant.local:8123 --ha-token <długoterminowy-token>
# panel: http://127.0.0.1:8099
```

`--config` to katalog z podkatalogiem `esphome/` (i `.storage/`, jeśli konfigurator ma wykrywać sterowniki z HA).
Serwer domyślnie słucha tylko na `127.0.0.1` i nie ma własnego logowania — nie wystawiaj go do sieci.

## Co jest sprawdzone

| Co | Jak | Wynik |
|---|---|---|
| Pliki ESPHome: przykładowy dom, wszystkie profile (32x10 v0.7 i v0.5–0.6, 8x10A Gen2, Input24 Gen2, dowolne ESP32), projekt z kreatora, własny YAML | `tools/check-esphome.sh` → `esphome config` (ESPHome 2026.11.2) | przechodzą |
| Generator i kreator | `node tools/unit.mjs` | 9 testów OK |
| Pliki po połączeniach wyklikanych w GUI (wskazywanie, także między sterownikami, lista akcji) | Playwright → `esphome config` | przechodzą |
| Backend: zapis, kopie, ochrona ścieżek, zadania ESPHome, synchronizacja i dodawanie do HA | `pytest` z atrapą Home Assistant | 12 testów OK |
| Cały przepływ w przeglądarce: kreator → zapis → `esphome config` → dodanie do HA → synchronizacja | Playwright + atrapa HA + prawdziwe ESPHome | działa |
| Kompilacja, wgranie na sprzęt, prawdziwy Home Assistant, obraz Dockera dodatku | — | **nie sprawdzone** |

## Struktura

```
konfigurator/            dodatek HA (config.yaml, Dockerfile, DOCS.md)
  app/server.py          backend (aiohttp): pliki, zadania ESPHome, API
  app/ha.py              Home Assistant: rejestry, automatyzacje, dodawanie ESPHome
  app/ai.py              asystent AI: generowanie projektów z opisów
  app/web/               GUI (czysty JavaScript, bez budowania)
    js/gen.js            generator ESPHome / HA — jedyne źródło YAML
    js/model.js          model projektu, przykładowy dom, kreator
    js/profiles-boneio.js  profile płyt (z tools/extract_profiles.py)
tools/                   testy generatora, sprawdzanie esphome config, ekstrakcja profili
tests/                   testy backendu (w tym testy AI)
docs/ARCHITEKTURA.md     jak to działa i co dalej
```

## Licencja

GPL-3.0 — zob. [NOTICE.md](NOTICE.md).
