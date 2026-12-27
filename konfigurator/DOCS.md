# Konfigurator boneIO

Panel **boneIO** w pasku bocznym: opisujesz dom, a dodatek przygotowuje ESPHome i Home Assistant.

## Pierwsze uruchomienie

1. Zakładka **Start**: wpisz pokoje oraz liczbę świateł, gniazd, rolet i przycisków. Sterowniki ESPHome już dodane do HA
   pojawią się po prawej — kliknij *Użyj*.
2. **Utwórz projekt**, sprawdź przydział w zakładce **Rozdzielnica**.
3. Zakładka **Wdrożenie** → **Zrób wszystko**.

## Asystent AI (opcjonalnie)

Konfigurator może generować projekty z opisów po polsku przy pomocy AI. Aby włączyć asystenta:

1. Przejdź do zakładki **Ustawienia** (tryb zaawansowany).
2. W sekcji **Asystent AI** wybierz dostawcę:
   - **Meta Muse** (muse-ember-1.1) — zalecany, obsługuje też obrazy
   - **OpenAI** (gpt-4o)
   - **Anthropic** (Claude)
3. Wklej klucz API wybranego dostawcy.
4. Kliknij **Zapisz ustawienia AI**.

Po skonfigurowaniu asystenta, w zakładce **Start** pojawi się pole do wpisania opisu domu. Możesz opisać swój dom
po polsku, np.:

> Mam parter z holem, salonem z 2 światłami i roletą okna tarasowego, kuchnią i łazienką.
> Na piętrze sypialnia z roletą, pokój dziecka i łazienka. Wszędzie po jednym przycisku.
> Sterownik boneIO 32x10.

AI wygeneruje kompletny projekt, który możesz przejrzeć przed zastosowaniem.

**Bezpieczeństwo:**
- Klucz API jest przechowywany tylko na serwerze — nie trafia do przeglądarki ani do modelu AI.
- AI nie może samo wgrywać konfiguracji ani modyfikować plików — tylko sugeruje zmiany.
- Przed zastosowaniem projektu z AI zobaczysz podgląd do zatwierdzenia.

## Co dodatek zmienia

- `esphome/<węzeł>.yaml` — plik każdego sterownika (z oficjalnymi pakietami boneIO),
- `esphome/konfigurator/<węzeł>_wlasne.yaml` — Twój własny YAML (tryb zaawansowany → Ustawienia),
- `esphome/secrets.yaml` — dopisuje klucze `<węzeł>_api_key`; inne wpisy zostają,
- w Home Assistant: tworzy brakujące piętra, pokoje i etykiety, ustawia pokój i etykiety urządzeń podrzędnych sterowników,
  zapisuje automatyzacje o identyfikatorach `ks_…` (usuwa tylko nieaktualne `ks_…`).

Przed nadpisaniem pliku kopia trafia do `esphome/.konfigurator-kopie/<data>/`. Plików ESPHome, które nie pochodzą
z konfiguratora, dodatek nie nadpisze bez potwierdzenia.

Projekt jest zapisywany w katalogu danych dodatku (`/data/projekt.json`) i zawiera klucze API sterowników.

## Wgrywanie

Dodatek kompiluje firmware sam (obraz ESPHome). Pierwsza kompilacja trwa kilka minut. Możesz też wgrywać
z ESPHome Device Builder — korzysta z tych samych plików.
Jeśli sterownik ma dziś w sieci inną nazwę niż w projekcie (np. fabryczną), wpisz jego adres IP w ustawieniach sterownika
na zakładce Rozdzielnica.

## Obsługa na telefonie/tablecie

Konfigurator jest zoptymalizowany do obsługi na urządzeniach dotykowych:
- Większe przyciski i pola formularzy
- Responsywny układ dostosowujący się do małych ekranów
- Nawigacja przewijana poziomo na wąskich ekranach

Możesz konfigurować sterowniki stojąc przy rozdzielnicy z tabletem w ręku.
