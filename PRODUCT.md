# Produkt: Konfigurator instalacji boneIO (Home Assistant / ESPHome)

## Tryb powierzchni
Operate — użytkownik wykonuje zadanie (konfiguracja instalacji), a nie przegląda treści
ani nie jest przekonywany. Liczy się skanowalność, przewidywalność i kontrola.

## Użytkownicy
- Właściciel domu z instalacją boneIO, często pierwszy raz w tym narzędziu (Jordan).
- Instalator / elektryk konfigurujący wiele instalacji (Alex).
- Użytkownik na telefonie, w rozdzielnicy lub w drodze (Casey).

## Cel
Maksymalna automatyzacja przy zachowaniu kontroli: narzędzie proponuje obwody,
przyciski i automatyzacje z opisu domu, importu ESPHome/HA albo opisu AI,
a człowiek zawsze widzi podgląd i zatwierdza zmiany (z kopią zapasową i „Cofnij”).

## Zasady produktu
- Nic nie jest zapisywane bez zgody użytkownika; propozycja zawsze najpierw jako podgląd.
- Język polski, prosty; terminy techniczne tłumaczone tam, gdzie się pojawiają.
- Stan na żywo (Mój dom) tylko przez Home Assistant; poza dodatkiem pokazuje sam projekt.
- Brak zależności od Asystenta AI — konfigurator działa bez niego.

## Założenia (brak odpowiedzi użytkownika w tej sesji)
- Hierarchia: jeden główny przycisk na ekranie decyzji, reszta podporządkowana.
- Długie listy zmian propozycji są dowodem do sprawdzenia, nie ekranem edycji —
  edycja odbywa się w tabeli obwodów pod spodem.
