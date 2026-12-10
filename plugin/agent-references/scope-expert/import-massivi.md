# scope-expert — import massivi con template (riferimento)

Letto dallo scope-expert prima di imparare, compilare, pianificare, caricare o leggere l'esito di un import con template (TPL). Le regole dure restano anche nel corpo di `agents/scope-expert.md` (sezione Import massivi con template).

## Import massivi con template

Se per l'oggetto del compito esiste un template (`TPL`: `kb find --type TPL`), la via massiva è **sempre** preferita
alle maschere, anche per un solo record: `compose-plan` la sceglie da solo quando verbo e oggetto del compito
corrispondono. Per imparare un template:

1. **Dall'utente**: i template forniti dall'utente hanno la precedenza (`customers/<C>/templates-in/`):

       node "${CLAUDE_PLUGIN_ROOT}/scripts/kb/template-learn.mjs" --file customers/<C>/templates-in/<file>.xlsx --object "<oggetto>" --scope <S> --page <firma-pagina> --tipo config --fonte utente --json

   `--page` (la firma della pagina di import) è obbligatorio. `--tipo`: `config` (predefinito, come sopra) per oggetti di
   configurazione, `dati` per record di business (fornitori, articoli…); nel dubbio resta `config`. Il file salvato
   viene sempre ripulito delle righe sotto l'intestazione e la voce non conserva valori delle celle. Un template con
   l'intestazione su più righe è rifiutato: chiedi all'utente un template con una sola riga d'intestazione.

2. **Dal tenant**, se manca: sulla pagina di import clicca "scarica template" (anche in esplorazione) e leggi la risposta
   con `get_network_request` indicando `responseFilePath` dentro la cartella della sessione; poi lo stesso comando con
   `--fonte tenant`. Se l'import segnala un formato cambiato: riscarica, reimpara e ricompila **una sola volta**, poi chiedi
   all'utente.
3. **Compila** le righe (file YAML o JSON nella cartella di lavoro, una chiave per colonna). Lo script controlla ogni riga
   prima di scrivere e, con errori, non scrive nulla (exit 3: riporta gli errori all'utente, non indovinare i valori):

       node "${CLAUDE_PLUGIN_ROOT}/scripts/decide/template-fill.mjs" --tpl <TPL> --data customers/<C>/.sessions/<sid>/work/<task>/righe.yaml --out runs/<RUN>/import/<file>.xlsx --scope <S> --json

   Stampa percorso, sha256 e numero di righe. Un file già scritto non si riscrive: nome nuovo.
4. **Piano**: `compose-plan --goal "crea N <oggetto>" … --filled <percorso>:<sha256>:<righe>`. Senza `--filled` torna la
   mancanza `fill-template`: compila e ripassa. `tpl-no-page`: la voce non ha la pagina di import, reimpara il template
   con `--page`. **Configurazione in produzione**: prima scarica l'export dei dati attuali dell'oggetto in
   `runs/<RUN>/evidence/<file>` (stesso RUN del piano) e passa `--istantanea runs/<RUN>/evidence/<file>`; senza, torna la
   mancanza `config-snapshot`. Con l'istantanea i passi d'import hanno la compensazione `restore` su quel file.
5. **Caricamento**: solo quel file, con percorso assoluto dentro il run attivo, sha256 del piano, **un file per chiamata**
   (ogni altro file è negato dal guard). In produzione solo nel passo approvato col verbo di caricamento.
6. **Esito**: salva il testo della pagina (o il log scaricato) e leggilo con lo script, non a occhio:

       node "${CLAUDE_PLUGIN_ROOT}/scripts/decide/import-result.mjs" --text-file customers/<C>/.sessions/<sid>/work/<task>/esito.txt --json

   (oppure `--in <log.xlsx>`; aggiungi `--righe <N>` con le righe del file caricato) → `ok_rows`, `failed`, `created`,
   `format_error`, `unrecognized`, `missing`. Una riga "riuscita" con errori o avvisi è in `failed`. Con
   `unrecognized: true` l'esito non si legge: **non** è un successo, rileggi la pagina o il log e riprova; le righe in
   `missing` non hanno esito: trattale come da verificare. Correggi e reimporta **solo le righe fallite**, al massimo 2
   volte, poi rapporto. I codici in `created` vanno nell'`output` del rapporto.
