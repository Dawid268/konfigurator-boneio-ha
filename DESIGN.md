# Design: Konfigurator instalacji

Dokument opisuje istniejący system wizualny (nie nowy kierunek). Źródło prawdy:
`konfigurator/app/web/style.css` (nagłówek pliku) i `fonts/fonts.css`.

## Głos i pomysł
Spokojne narzędzie inżynierskie jak dobre oprogramowanie automatyki budynkowej:
fakty najpierw, bez dekoracji. Motyw: rozdzielnica — moduły na szynie DIN
z numerowanymi zaciskami i kolorowymi końcówkami przewodów.

## Typografia
- Barlow — interfejs (nagłówki, przyciski, etykiety).
- Barlow Semi Condensed — etykiety zacisków i grup.
- JetBrains Mono — wyłącznie YAML/logi (kod), nie tekst użytkowy.
- Skala stała: h1 26–34px, h2 20px, treść 16px/1.5, meta 13–14px.

## Kolor (tryb jasny/ciemny przez light-dark())
- Tło `--bg`, powierzchnie `--panel`/`--panel2`, tekst `--ink`, drugorzędny `--muted`.
- Linie/obramowania `--line`; moduł rozdzielnicy `--mod`/`--term`.
- Typy obwodów: światło bursztyn, gniazdo niebieski, roleta morska, przycisk cynober.
- Akcent (wyłącznie: akcja główna, zaznaczenie, błąd) — vermilion `--btn`;
  ramka podglądu decyzji: `color-mix(--btn 38%, --line)`.
- Tagi statusów przyciemniane ku `--ink`, by mały tekst spełniał 4.5:1.

## Komponenty i zasady
- Jeden styl przycisku w całym produkcie (`btn`, `primary` = inwersja ink/panel).
- Karty: pojedyncza ramka 1px, promień 12px, bez cienia-glow i bez kart w kartach.
- Widok propozycji: podsumowanie zmian (tagi) → edytowalna tabela obwodów →
  akcje „Zastosuj/Odrzuć” + informacja o kopii zapasowej.
- Mój dom: pokoje grupujące urządzenia; status jako pill z etykietą tekstową
  (nie sam kolor); sterowniki i ostatnie naciśnięcia w bocznym panelu.
- Asystent AI: prompt jako zwykły tekst (sans), przykłady jako chipy-przyciski,
  podgląd zmian z odhaczaniem przed zastosowaniem.
- Focus: widoczny obrys `:focus-visible`; bez kolorowej poświaty.
- Ruch: 150–250 ms, tylko zmiana stanu; respektowane `prefers-reduced-motion`.
