# Konfigurator boneIO

Panel **boneIO** w pasku bocznym: opisujesz dom, a dodatek przygotowuje ESPHome i Home Assistant.
Nawigacja prowadzi w pięciu krokach: **Start → Pokoje i urządzenia → Automatyzacje →
Wdrożenie → Mój dom**. Widoki szczegółowe — Rozdzielnica, Pokoje, Przyciski, Kopie i Asystent AI,
a w trybie zaawansowanym także Obwody i Eksport — są w tym samym pasku nawigacji, obok kroków
i podpowiedzi następnego kroku. Przełącznik trybu prosty/zaawansowany jest w górnym pasku; na
telefonie znajdziesz go w menu **Projekt**.

## Nowy dom albo istniejąca instalacja

- **Nowy dom:** na karcie **Start** („Jak zacząć?”) zaznacz gotowe pokoje jednym kliknięciem
  i dopasuj liczby świateł, gniazd, rolet i przycisków, wybierz model sterownika — sterowniki
  już dodane do Home Assistant pojawią się na liście, dodasz je przyciskiem *Użyj* (z zachowaniem
  klucza API). Potem *Wygeneruj propozycję*.
- **Istniejąca instalacja:** w sekcji **Import istniejącej instalacji** na karcie Start zeskanuj
  katalog `esphome/` albo wklej plik YAML boneIO — konfigurator importuje prawdziwe wyjścia,
  wejścia i akcje przycisków (także między sterownikami), z oryginalnymi identyfikatorami. Import
  tylko uzupełnia projekt; nic nie jest nadpisywane bez podglądu.
- Ręcznie projekt zbudujesz w zwiniętej sekcji **Konfiguracja ręczna** na karcie Start albo
  klikając zaciski na Rozdzielnicy. Przykładowy dom jest tylko do podglądu i nie zapisuje się
  jako Twój projekt.

## Automatyczna konfiguracja i podgląd zmian

Przycisk **Automatyczna konfiguracja** (bez AI) łączy: kreator z karty Start, dane z Home
Assistant (sterowniki oraz same pokoje — bez wymyślania obwodów), zeskanowane i wklejone pliki
ESPHome oraz proponowane automatyzacje. Najpierw zobaczysz **podgląd**: dodane i zmienione
sterowniki, pokoje, obwody, wejścia i reguły, listę zacisków z możliwością zmiany nazwy i pokoju
oraz usunięcia proponowanych elementów. Dopiero *Zastosuj propozycję* zmienia projekt —
wcześniej powstaje kopia zapasowa, a zmianę cofniesz przyciskiem *Cofnij*. Ponowna automatyczna
konfiguracja nie gubi istniejących danych.

## Wdrożenie i synchronizacja z Home Assistant

Karta **Wdrożenie** → **Zrób wszystko** (albo każdy krok osobno): zapis plików do katalogu
`esphome/` → sprawdzenie `esphome config` → wgranie na sterowniki (pierwsza kompilacja trwa
kilka minut; sterownik musi być w sieci) → dodanie brakujących sterowników do HA (z kluczem
szyfrowania, bez wklejania) → synchronizacja pięter, pokoi, etykiet i automatyzacji `ks_`.
Przed zapisem zobaczysz podsumowanie: które pliki się zmienią, które sterowniki będą wgrywane
i które automatyzacje `ks_` spoza projektu miałyby zniknąć. Automatyzacje `ks_` spoza projektu
są pokazywane przed synchronizacją i usuwane **tylko po Twoim potwierdzeniu** — przed każdą
synchronizacją, która je zmienia lub usuwa, zapisywana jest ich kopia do przywrócenia.
Twoich automatyzacji (bez prefiksu `ks_`) konfigurator nie rusza. Plików pisanych ręcznie
dodatek nie nadpisze bez pytania, a przed nadpisaniem robi kopię.

## Rozpoznawanie świateł telefonem

Przycisk **„Rozpoznaj światła telefonem”** (Start i Wdrożenie) prowadzi przez przygotowanie i spacer po domu z telefonem:

1. **Przygotowanie** — wybierasz sterownik z projektu, wykryty w Home Assistant albo nowy. Podgląd pokazuje początkowe firmware: wolne wyjścia jako światła „Wyjście NN”, z możliwością wykluczenia pojedynczych wyjść i całych par. Pary rolet oraz istniejące gniazda i rolety zostają bez zmian. Po jednym potwierdzeniu konfigurator robi kopię zapasową, zapisuje projekt i pliki, sprawdza ESPHome, wgrywa firmware i dodaje sterownik do HA. Możesz też pominąć wgrywanie, gdy firmware już jest na sterowniku. Postęp widać krok po kroku, błędy zatrzymują przygotowanie w tym miejscu.
2. **Spacer** — wielki przełącznik włącza bieżące wyjście (bez kolejnych potwierdzeń; gniazda i rolety wymagają jednorazowego potwierdzenia). Patrzysz, które fizyczne światło świeci, i zapisujesz nazwę oraz pokój. Przy przejściu dalej poprzednie światło włączone w tym trybie gaśnie; świateł włączonych przed testem nie wyłączamy automatycznie. Szybkie klikanie jest szeregowane, a błąd wyłączenia pokazuje przycisk ponowienia. Bieżąca lista, filtr „tylko nieprzypisane”, pomijanie i cofanie ostatniej etykiety są zawsze pod ręką.
3. **Zapis** — etykieta trafia natychmiast do konfiguratora i Home Assistant, bez wgrywania firmware. Zobaczysz: „zapisano i zsynchronizowano”, „zapisano w konfiguratorze” albo błąd synchronizacji z przyciskiem ponowienia. Pokój jest zapamiętywany między wyjściami.

Dyktowanie po polsku (Web Speech API, `pl-PL`) rozpoznaje typowe pokoje i proste odmiany: „salon światło główne”, „w salonie sufit”, „w kuchni kinkiety”. Wynik zawsze trafia najpierw do edytowalnych pól — sam nie zapisuje. Rozpoznawanie mowy wymaga bezpiecznego kontekstu (HTTPS/localhost); telefon otwierający lokalne HTTP albo ramka ingress Home Assistant mogą zablokować mikrofon. Konfigurator pokazuje wtedy uczciwy komunikat, a pole tekstu działa dalej — dyktuj mikrofonem klawiatury telefonu i rozpoznaj tekst tym samym parserem. Dodatek nie otwiera przez to żadnego niezabezpieczonego portu.

Rozpoznawanie przycisków ściennych pozostaje funkcją drugorzędną: *Wdrożenie → Test wejść/wyjść*.

## Testowanie wejść i wyjść oraz przegląd domu

Przy sterowniku na karcie Wdrożenie przycisk **Test wejść/wyjść** otwiera panel testowy:
przełączanie wyjść trafia do dokładnej encji obwodu w HA i każde wymaga osobnego potwierdzenia;
nasłuch fizycznych przycisków wskazuje konkretne wejście, które możesz nazwać i przypisać do
pokoju (dla wolnych wejść włącz w panelu „Udostępniaj nieużywane wejścia”, zapisz pliki
i wgraj firmware). Karta **Mój dom** pokazuje na żywo stany obwodów i wejść z HA — odświeża się
w miejscu, nie gubiąc fokusu ani pola wyszukiwania, a światła możesz wyłączać i włączać
bezpośrednio z przeglądu. Przyciski pokazują rodzaj naciśnięcia (pojedyncze/podwójne/
przytrzymanie) i czas, czujniki — otwarte/zamknięte.

## Kopie zapasowe i przywracanie

W **Kopie i ustawienia** (karta Ustawienia): ręczna kopia projektu, listy kopii projektu
i kopii plików ESPHome oraz przywracanie — także łączone (pliki ESPHome wraz z powiązanym
projektem). Kopie powstają też automatycznie: projektu przed podmianą i wdrożeniem, plików
ESPHome przed każdym zapisem, automatyzacji `ks_` przed synchronizacją. Przed przywróceniem
zapisywany jest bieżący stan. Kopie zawierają klucze API sterowników — przechowuj je jak hasło.

## Opcjonalne AI

Asystent AI (karta **Asystent AI**) tworzy projekt z opisu po polsku albo edytuje obecny —
zawsze najpierw pokazuje szczegółowy podgląd zmian, z którego wybierasz, co zastosować.
Konfigurator działa w pełni bez AI. Aby włączyć, ustaw w opcjach tego dodatku:

- `ai_provider` — `meta`, `openai` albo `anthropic` (puste pole = wyłączone);
- `ai_api_key` — klucz API wybranego dostawcy (nigdy nie trafia do projektu).

Albo zamiast opcji ustaw zmienne środowiskowe (mają pierwszeństwo przed opcjami):
`KS_AI_KEY` (dowolny dostawca), `MODEL_API_KEY` (meta), `OPENAI_API_KEY` (openai),
`ANTHROPIC_API_KEY` (anthropic). Do dostawcy wysyłane jest tylko to, co AI musi widzieć —
bez kluczy API sterowników, adresów i sekretów; odpowiedź modelu jest łączona z projektem
bez gubienia danych i walidowana, a nieprawidłowa jest odrzucana bez zmian w projekcie.

## Co dodatek zmienia

- `esphome/<węzeł>.yaml` — plik każdego sterownika (z oficjalnymi pakietami boneIO),
- `esphome/konfigurator/<węzeł>_wlasne.yaml` — Twój własny YAML (tryb zaawansowany → Ustawienia),
- `esphome/secrets.yaml` — dopisuje klucze `<węzeł>_api_key`; inne wpisy zostają,
- w Home Assistant: tworzy brakujące piętra, pokoje i etykiety, przypisuje urządzenia podrzędne
  do pokoi i etykiet oraz zapisuje automatyzacje `ks_…` (nieaktualne `ks_…` usuwa dopiero po
  potwierdzeniu, zawsze z kopią zapasową; Twoich automatyzacji nie rusza).

Przed nadpisaniem pliku kopia trafia do `esphome/.konfigurator-kopie/<data>/`. Plików ESPHome,
które nie pochodzą z konfiguratora, dodatek nie nadpisze bez potwierdzenia.

Projekt jest zapisywany w katalogu danych dodatku (`/data/projekt.json`) i zawiera klucze API sterowników.

## Wersja testowa z gałęzi

Stabilne wydania instalujesz z repozytorium `https://github.com/Dawid268/konfigurator-boneio-ha`.
Wersję testową z gałęzi `ember/boneio-guided-fixes` dodasz w Home Assistant
(**Ustawienia → Dodatki → Sklep z dodatkami → ⋮ → Repozytoria**) jako:

`https://github.com/Dawid268/konfigurator-boneio-ha#ember/boneio-guided-fixes`

## Wgrywanie

Dodatek kompiluje firmware sam (obraz ESPHome). Możesz też wgrywać z ESPHome Device Builder —
korzysta z tych samych plików. Jeśli sterownik ma dziś w sieci inną nazwę niż w projekcie
(np. fabryczną), wpisz jego adres IP w ustawieniach sterownika na zakładce Rozdzielnica.
