# Konfigurator boneIO

Jedno narzędzie do konfiguracji sterowników **boneIO** razem z **ESPHome** i **Home Assistant**.
Opisujesz dom (pokoje, światła, rolety, przyciski), a konfigurator:

- rozkłada obwody na wyjścia sterowników i podłącza przyciski,
- generuje pliki ESPHome na bazie oficjalnych pakietów boneIO,
- zapisuje je, sprawdza i wgrywa na sterowniki,
- dodaje sterowniki do Home Assistant (z kluczem szyfrowania, bez wklejania),
- tworzy piętra, pokoje i etykiety, przypisuje do nich urządzenia i zapisuje automatyzacje,
- importuje istniejącą instalację z plików ESPHome i pokazuje na żywo, co robią przyciski i obwody.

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

### Rozpoznawanie świateł telefonem

Gdy światła są już podłączone do wyjść, nie musisz ich opisywać przy biurku. Na ekranie **Start** i w **Wdrożeniu** jest przycisk **„Rozpoznaj światła telefonem”**: sterownik dostaje początkowe firmware udostępniające wolne wyjścia jako światła, a potem chodzisz po domu z telefonem — wielkim przełącznikiem włączasz po kolei każde wyjście, patrzysz, które światło świeci, i nadajesz mu nazwę oraz pokój (ręcznie albo dyktując po polsku, np. „salon światło główne”). Etykiety zapisują się od razu w konfiguratorze i Home Assistant, bez ponownego wgrywania firmware. Na telefonie otwórz konfigurator przez panel **boneIO** w Home Assistant (telefon w tej samej sieci Wi-Fi co laptop). Rozpoznawanie przycisków ściennych zostaje jako funkcja drugorzędna w *Wdrożenie → Test wejść/wyjść*.

## Dla kogo

| Jeśli… | Zacznij od |
|---|---|
| chcesz po prostu, żeby działało | **tryb prosty**: zakładka *Start* → zaznacz gotowe pokoje albo opisz dom → *Wygeneruj propozycję* → sprawdź podgląd → *Wdrożenie* → **Zrób wszystko** |
| masz już instalację | **import**: zakładka *Start* → sekcja *Import istniejącej instalacji* → zeskanuj katalog ESPHome albo wklej plik YAML → sprawdź podgląd |
| jesteś instalatorem albo znasz ESPHome | **tryb zaawansowany**: tabela obwodów, logika z klocków, podgląd YAML, własny YAML na sterowniku, import obwodów z Excela |

Przełącznik trybu jest w górnym pasku — na telefonie w menu *Projekt*, żeby nagłówek został zwarty.
Oba tryby pracują na tym samym projekcie. Nawigacja prowadzi w pięciu krokach:
*1. Start → 2. Pokoje i urządzenia → 3. Automatyzacje → 4. Wdrożenie → 5. Mój dom*.

## Instalacja jako dodatek do Home Assistant (zalecane)

1. W Home Assistant: **Ustawienia → Dodatki → Sklep z dodatkami**, menu **⋮ → Repozytoria**.
2. Dodaj adres: `https://github.com/Dawid268/konfigurator-boneio-ha`
3. Zainstaluj **Konfigurator boneIO**, uruchom go i włącz „Pokaż na pasku bocznym”.
4. Otwórz panel **boneIO** w pasku bocznym.

Dodatek korzysta z tego samego katalogu `esphome/` co ESPHome Device Builder, więc pliki widać też tam.
Przed każdym nadpisaniem robi kopię w `esphome/.konfigurator-kopie/` i nie nadpisuje plików pisanych ręcznie bez pytania.

### Wersja testowa z gałęzi

Najnowszą, jeszcze niewydaną wersję instalujesz z gałęzi `ember/boneio-guided-fixes`.
W tym samym miejscu (**⋮ → Repozytoria**) dodaj adres:

`https://github.com/Dawid268/konfigurator-boneio-ha#ember/boneio-guided-fixes`

> Stan: wersja 0.3.0, **eksperymentalna**. Obrazu dodatku nie budowano jeszcze na prawdziwym Home Assistant OS
> i nie wgrywano firmware na sprzęt — szczegóły w sekcji *Co jest sprawdzone*.

## Krok po kroku (tryb prosty)

1. **Start** — przy pierwszym uruchomieniu kreator prowadzi w trzech krokach: zaznacz gotowe pokoje
   (Salon, Kuchnia, Sypialnia, Łazienka, Hol) jednym kliknięciem i dopasuj liczby świateł, gniazd,
   rolet i przycisków, wybierz model sterownika, wygeneruj propozycję. Sterowniki już dodane w HA
   pojawią się na liście — przycisk *Użyj* zachowa ich klucze API. Gdy wyjść lub wejść zabraknie,
   *Dobierz sterowniki automatycznie* doda kolejny moduł.
2. **Rozdzielnica** — sprawdź przydział: kliknij zacisk, żeby zmienić nazwę, pokój albo rodzaj obwodu.
3. **Przyciski** — co robi kliknięcie, podwójne kliknięcie i przytrzymanie (domyślnie: światło / drugie światło / zgaś pokój).
4. **Wdrożenie** → **Zrób wszystko**: zapis plików → sprawdzenie → wgranie (po potwierdzeniu) → dodanie do HA → pokoje, etykiety, automatyzacje.
5. **Mój dom** — przegląd na żywo: stany obwodów i wejść, sterowanie światłami, ostatnie naciśnięcia przycisków.
6. Wydrukuj zestawienie dla elektryka (tryb zaawansowany → Eksport → `zestawienie.md`).

## Import istniejącej instalacji

Na karcie **Start** sekcja *Import istniejącej instalacji* skanuje katalog `esphome/` (w dodatku HA)
albo przyjmuje wklejony plik YAML boneIO. Import odtwarza prawdziwe wyjścia, wejścia,
powiązania przycisków (także akcje między sterownikami) i oryginalne identyfikatory ESPHome —
po nich obwody i wejścia są potem dokładnie dopasowywane w Home Assistant, nigdy po nazwach.
Import uzupełnia projekt po zatwierdzeniu podglądu; istniejące dane zostają.

## Automatyczna konfiguracja i podgląd zmian

Przycisk **Automatyczna konfiguracja** na karcie Start działa bez AI. Łączy kreator,
Home Assistant (sterowniki i same pokoje — bez wymyślania obwodów), pliki ESPHome
z importu oraz proponowane automatyzacje. Zawsze najpierw pokazuje podgląd: co zostanie
dodane albo zmienione (sterowniki, pokoje, obwody, wejścia, reguły), z listą zacisków,
na której zmienisz nazwę i pokój albo usuniesz proponowany element. Nic się nie zmienia
bez *Zastosuj propozycję*; wcześniej powstaje kopia projektu, a po zastosowaniu widać
skrót wyniku i następny krok (zmianę cofniesz *Cofnij*).

## Testowanie wejść i wyjść

Przy sterowniku na karcie **Wdrożenie** przycisk **Test wejść/wyjść** otwiera panel testowy:

- **Wyjścia** przełączasz przez dokładną encję obwodu w HA — każde przełączenie wymaga
  osobnego potwierdzenia (sterujesz prawdziwą instalacją).
- **Rozpoznawanie wejść:** uruchom nasłuch, naciśnij fizyczny przycisk w ścianie —
  konfigurator wskaże konkretne wejście, a Ty je nazwiesz i przypiszesz do pokoju.
  Wolne wejścia udostępnisz opcją „Udostępniaj nieużywane wejścia” w tym panelu
  (potem zapisz pliki i wgraj firmware).

## Przegląd domu („Mój dom”)

Karta **Mój dom** pokazuje obwody i wejścia pogrupowane po pokojach i sterownikach, ze stanami
z Home Assistant odświeżanymi w miejscu co kilka sekund — fokus w polu wyszukiwania przeżywa
odświeżenie. Światła włączysz i wyłączysz bezpośrednio z przeglądu (też „Wyłącz wszystkie
światła” w pokoju). Przyciski pokazują po polsku rodzaj ostatniego naciśnięcia
(z `event_type` encji `event` w HA: pojedyncze / podwójne / przytrzymanie) i czas, czujniki —
otwarte/zamknięte. Bez połączenia z HA przegląd pokazuje samą konfigurację projektu.

## Kopie zapasowe i przywracanie

W **Kopie i ustawienia** (tryb prosty: zakładka *Ustawienia* na dole) utworzysz kopię projektu
ręcznie, przejrzysz kopie projektu i pliki ESPHome oraz je przywrócisz — także łącznie
(pliki ESPHome wraz z powiązanym projektem). Kopie powstają automatycznie: projektu przed
podmianą i wdrożeniem, plików ESPHome przed każdym zapisem do katalogu `esphome/`,
automatyzacji `ks_` przed synchronizacją, która je zmienia lub usuwa (kopie automatyzacji
przywrócisz z karty Wdrożenie). Przed przywróceniem zapisywany jest bieżący stan.
Kopie trzymają klucze API sterowników — przechowuj je jak hasło.

## Opcjonalne AI

Asystent AI jest opcjonalny — konfigurator działa bez niego w pełni (automatyczna
konfiguracja, import i edytory nie potrzebują AI). Karta **Asystent AI** tworzy projekt
z opisu po polsku albo edytuje obecny, ale zawsze najpierw pokazuje szczegółowy podgląd
zmian, z którego wybierasz, co zastosować. Odpowiedź modelu jest łączona z projektem
bez gubienia danych, walidowana i odrzucana bez zmian, jeśli jest nieprawidłowa; do dostawcy
nie trafiają klucze API sterowników, adresy ani sekrety.

Włączenie przez opcje dodatku Home Assistant:

- `ai_provider`: `meta`, `openai` albo `anthropic` (puste pole wyłącza AI);
- `ai_api_key`: klucz API wybranego dostawcy (nigdy nie zapisywany w projekcie).

Albo przez zmienne środowiskowe — mają pierwszeństwo przed opcją dodatku:
`KS_AI_KEY` (dowolny dostawca), `MODEL_API_KEY` (meta), `OPENAI_API_KEY` (openai),
`ANTHROPIC_API_KEY` (anthropic). Po zapisaniu opcji odśwież stronę — dostępność AI
aktualizuje się sama i widać ją w panelach Start oraz Asystent AI.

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
| Generator, kreator, automatyczna konfiguracja i przegląd domu | `node tools/unit.mjs` | 19 testów OK |
| Pliki po połączeniach wyklikanych w GUI (wskazywanie, także między sterownikami, lista akcji) | Playwright → `esphome config` | przechodzą |
| Backend: zapis, kopie i przywracanie (też łączone), ochrona ścieżek, zadania ESPHome, synchronizacja i dodawanie do HA, dokładne powiązania `event_type`, testy wejść/wyjść, AI | `pytest` z atrapą Home Assistant | 128 testów OK |
| Cały przepływ w przeglądarce: pierwszy start → propozycja → zapis → `esphome config` → dodanie do HA → synchronizacja, przegląd domu, testy panelu | Playwright + atrapa HA + prawdziwe ESPHome | działa |
| Kompilacja, wgranie na sprzęt, prawdziwy Home Assistant, obraz Dockera dodatku | — | **nie sprawdzone** |

## Struktura

```
konfigurator/            dodatek HA (config.yaml, Dockerfile, DOCS.md, CHANGELOG.md)
  app/server.py          backend (aiohttp): pliki, zadania ESPHome, kopie, API
  app/ha.py              Home Assistant: rejestry, automatyzacje, dodawanie ESPHome,
                         dokładne powiązania obwodów/wejść z encjami (też event_type)
  app/ai.py              opcjonalny asystent AI (meta/openai/anthropic): bezpieczne
                         połączenie propozycji z projektem i walidacja
  app/esphome_yaml.py    import istniejących plików ESPHome do projektu
  app/web/               GUI (czysty JavaScript, bez budowania)
    js/gen.js            generator ESPHome / HA — jedyne źródło YAML
    js/model.js          model projektu, przykładowy dom, kreator, pierwszy start
    js/auto.js           automatyczna konfiguracja bez AI: łączy kreator, HA i import
                         plików ESPHome w propozycję z podglądem różnic
    js/wdrozenie.js      Start, Wdrożenie (też test wejść/wyjść), Ustawienia, kopie, AI
    js/io.js             programowanie wejść/wyjść, polskie opisy stanów z HA
    js/profiles-boneio.js  profile płyt (z tools/extract_profiles.py)
tools/                   testy generatora, sprawdzanie esphome config, ekstrakcja profili
tests/                   testy backendu
docs/ARCHITEKTURA.md     jak to działa i co dalej
```

## Licencja

GPL-3.0 — zob. [NOTICE.md](NOTICE.md).
