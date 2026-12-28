# Zmiany

## Nieopublikowane

- Mobilne rozpoznawanie świateł: przycisk na Start i we Wdrożeniu prowadzi przez
  przygotowanie początkowego firmware (podgląd z wykluczaniem wyjść i par, jedno
  potwierdzenie: kopia, zapis, sprawdzenie ESPHome, wgranie, dodanie do HA; wgranie
  można pominąć) oraz spacer po domu z telefonem — wielki przełącznik po kolei dla
  każdego wyjścia, bieżący pokój zapamiętywany, etykiety zapisywane od razu bez
  ponownego wgrywania firmware, poprzednie światło gaśnie przy przejściu dalej.
  Dyktowanie po polsku z korektą przed zapisem; gdy mikrofon jest niedostępny
  (brak bezpiecznego kontekstu / blokada ramki ingress), ten sam parser działa
  z tekstem wpisanym z klawiatury telefonu.

## 0.2.0

- Pierwszy start prowadzony krok po kroku: gotowe pokoje do zaznaczenia jednym
  kliknięciem, wybór sterownika (także wykrytego w Home Assistant przyciskiem
  *Użyj*) i propozycja do sprawdzenia przed zatwierdzeniem.
- Automatyczna konfiguracja bez AI: uzupełnia obecny projekt danymi z kreatora,
  Home Assistant (same pokoje, bez wymyślonych obwodów) oraz plików ESPHome —
  skanowanych z katalogu `esphome/` albo wklejonych jako YAML. Import odtwarza
  prawdziwe obwody, wejścia, akcje między sterownikami i oryginalne identyfikatory.
  Propozycję zawsze widać najpierw w podglądzie różnic; istniejący projekt nie jest
  przy tym gubiony.
- Nawigacja prowadzona w 5 krokach (Start → Pokoje i urządzenia → Automatyzacje →
  Wdrożenie → Mój dom) z paskiem postępu i podpowiedzią następnego kroku.
- Wdrożenie z podsumowaniem przed zapisem: pliki do zapisania, pliki pisane ręcznie
  i automatyzacje `ks_` spoza projektu są pokazywane i usuwane dopiero po potwierdzeniu;
  przed synchronizacją zapisywana jest kopia zmienianych automatyzacji `ks_`.
- Testowanie wejść i wyjść przy sterowniku: przełączanie wyjść przez dokładną encję HA
  (każde wymaga potwierdzenia) oraz nasłuch fizycznych przycisków — konfigurator wskazuje
  wejście, a użytkownik je nazywa i przypisuje do pokoju.
- Przegląd domu „Mój dom” na żywo: stany obwodów i wejść z Home Assistant odświeżane
  w miejscu (bez utraty fokusu), sterowanie światłami, polskie opisy naciśnięć przycisków
  (rodzaj naciśnięcia z `event_type` encji `event` + czas) i czujników.
- Dokładne dopasowanie urządzeń HA po identyfikatorach ESPHome zamiast po nazwach —
  podgląd domu i test wyjść nigdy nie zgadują encji.
- Kopie zapasowe z łączonym przywracaniem: pliki ESPHome wraz z powiązanym projektem,
  zapis kopii przed podmianą projektu i przed synchronizacją automatyzacji.
- Asystent AI (opcjonalny): edycja projektu ze szczegółowym podglądem zmian do wyboru;
  odpowiedź modelu jest łączona z projektem bez gubienia danych i nigdy nie zawiera
  kluczy API sterowników. Dostawcy: `meta`, `openai`, `anthropic` (opcje dodatku
  `ai_provider` / `ai_api_key` albo zmienne środowiskowe).
- Na telefonie tryb zaawansowany jest dostępny z menu *Projekt* (nagłówek zostaje zwarty).
- Wersja testowa do instalacji z gałęzi `ember/boneio-guided-fixes`:
  `https://github.com/Dawid268/konfigurator-boneio-ha#ember/boneio-guided-fixes`

## 0.1.0

- Pierwsza wersja: kreator „Start”, widok rozdzielnicy, przyciski, logika z klocków, generator ESPHome
  (profile z oficjalnego repozytorium boneIO), synchronizacja pięter, pokoi, etykiet i automatyzacji
  w Home Assistant, zapis plików i wgrywanie sterowników z poziomu dodatku.
