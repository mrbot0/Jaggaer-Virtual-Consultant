# Changelog

Le versioni seguono `x.y.z`. Claude Code tiene i plugin in cache per versione
(`~/.claude/plugins/cache/<marketplace>/<plugin>/<versione>/`): ogni rilascio alza la versione in
`.claude-plugin/plugin.json` e `package.json`, rigenera `integrity.json` (`node scripts/admin/integrity.mjs build`) e
aggiunge qui la sua voce. `doctor` (controllo `plugin-version`) e il contesto di avvio della sessione avvisano quando il
marketplace installato ha una versione più nuova di quella in uso.

## 3.5.0 — 2026-12-11

Chiusura dei punti aperti del 3.4.0, ramo `fix/punti-aperti`. Le misure sono su questa macchina, con altri processi
attivi e poca memoria libera: valgono come ordine di grandezza.

- **Ingestione più veloce**: `units_fts` si aggiorna per rowid (riscrivere 4000 unità da circa 53 s a 0,9 s); `--jobs`
  ha un tetto predefinito di 4 (oltre non si guadagna e ogni worker costa circa 0,4 GB); un worker che esaurisce la memoria
  fa rileggere il file una volta nel thread principale (`worker_retry: oom`); parser xlsx circa 40% più veloce con uscita
  identica byte per byte; inflate in JS di riserva se l'handle interno di zlib non è disponibile.
- **Qualità della digestione**: le voci di sommario dei docx vanno in `meta.toc` e non diventano unità; simboli dei font
  Symbol/Wingdings nei PDF tradotti (frecce, operatori); redazione dei numeri di telefono più precisa; `kb epistemic` senza storie esce 0;
  `cluster admit` esegue il controllo all'indietro (bloccato ⇒ exit 3; più item ⇒ `not_admitted` ed exit 2);
  `build-report` legge i risultati del piano da `runs/<RUN>/results`.
- **Coda ALM**: `retry-queued --mark-sent <id> --key <K> --by <chi>` registra una voce incerta già presente nell'ALM;
  `--requeue` senza id esce 1. Defect e contact sheet escono 2 con `partial` se la selezione delle evidenze fallisce.
- **Atlas**: cache dei campi e dei flussi per scope in `scopeItemsCached`.
- **Hook e guard**:
  - percorso corretto per tutti i file di output di Chrome DevTools (`filePath`, `requestFilePath`/`responseFilePath`,
    `outputDirPath`); un nome che diventerebbe un file di stato viene negato, mai corretto;
  - Playwright: un `filename` relativo o fuori dalla sessione viene negato, con la chiamata corretta nel motivo;
  - nomi brevi 8.3 di Windows risolti con il realpath nativo (snapshot su file e controllo degli upload);
  - pre-dispatch con `onFailure: "block"` (Claude Code 2.1.295 o successivo): errore, timeout o JSON non valido
    bloccano la chiamata;
  - file di stato e realpath memorizzati per processo in `loadHookState` (letture di session.json per PreToolUse da 5–7
    a 2); decisioni invariate;
  - la cartella dei plugin rispetta `CLAUDE_CODE_PLUGIN_CACHE_DIR`;
  - in modalità auto la nota del percorso corretto dice di rifare la chiamata identica con il percorso indicato.
- **Host non dichiarati fuori dall'esplorazione**: in sandbox e pre-produzione verificate (profili standard e plan) non
  vengono più negati; in produzione e con ambiente non verificato il diniego resta. Restano negati: host riservati di
  qualunque cliente (istantanea in session.json a `use env`, unita al file vivo), host non dichiarati nello stesso dominio
  registrabile dell'ambiente, nomi locali, IP letterali, porte non standard, host che non si risolvono o che risolvono su
  indirizzi locali o privati (controllo DNS sincrono, fail-closed; non copre il rebinding né un proxy che risolve diversamente).
- **Testi allineati**: gli script nella pagina sono ammessi solo in esplorazione (README, guida al primo uso, manuale,
  schema di sessione, skill, agenti, motivo del diniego).

## 3.4.0 — 2026-12-11

Piano velocità e stabilità in dieci punti, ramo `perf/velocita-stabilita`. Le misure sono su questa macchina, con altri
processi attivi: valgono come ordine di grandezza.

- **Hook più leggeri** (punto 1): `yaml` e i validatori degli agenti si caricano solo quando servono; i quattro hook di
  PostToolUse girano in un solo processo `post-dispatch.mjs` (stessi matcher, stesso ordine, errori isolati per parte);
  cache di compilazione di Node sotto `~/.claude/jvc/node-compile` (cartella che i guard negano alla sessione;
  `JVC_NO_COMPILE_CACHE=1` la spegne). Pre-dispatch su Bash da circa 744 a 372 ms per chiamata (mediana), Edit da 492 a 262.
- **Correggere invece di negare** (punto 2): `take_snapshot`/`take_screenshot` di Chrome DevTools con `filePath` fuori dalla
  sessione vengono riscritti nella cartella `snapshots/` della sessione (`updatedInput`); un diniego vince sempre e il
  guard non restituisce mai "allow".
- **Dinieghi che dicono cosa fare** (punto 3): ogni motivo porta il comando esatto (navigate verso `base_url`, `env-check`,
  `use env`, `allowed_hosts`…); dal terzo diniego uguale «smetti di riprovare e riporta il blocco».
- **Fallimenti silenziosi** (punto 4): coda ALM (auth che lascia le voci pending, invii incerti non ripetuti, `--status`,
  `--requeue`), step-check, `lesson validate`, `outcomes`/`calibrate`, `learn patterns` (niente più PAT/PBK doppi a ogni
  esecuzione), `build-payload`, `evidence select`, `checks-run`, baseline, review queue, doctor: si prosegue, l'errore
  si traccia, exit 2 con `partial`. Isolamento del cliente fail-closed se la sessione è illeggibile.
- **Codici a 5 cifre** (punto 5): SEQ da 0001 a 9999 come prima, poi da 10000 a 99999; ordine numerico ovunque (`code_key`
  in SQLite, `code-sort.mjs`), anche per unità e documenti dell'ingestione. Su AVVA ADM i 278 SEL rifiutati ora si scrivono.
- **Istruzioni degli agenti più leggere** (punto 6): `scope-expert` da 29 a 21 KB, con le procedure rare in
  `agent-references/scope-expert/` lette su richiesta; dinieghi ed esplorazione di agent-manager in un riferimento.
- **Ingestione T0 in parallelo** (punto 7): `--jobs N` (worker) e `--doc-timeout`; uscite identiche byte per byte alla
  lettura in serie; un worker che cade o supera il tempo manda il file al residuo e gli altri proseguono. Guadagno
  misurato 1,35× sul sottoinsieme ENEL: il limite è nel thread principale.
- **xlsx enormi e allegati `.msg`** (punto 8): i fogli oltre 64 MB si leggono a flusso con un campione dichiarato
  (gli 11 file ENEL che erano residuo ora sono letti); tetti su righe incomplete e stringhe condivise; gli allegati dei
  `.msg` diventano documenti figli.
- **Atlas più veloce** (punto 9): `atlas-build` con una connessione e i segreti calcolati una volta; indice dell'Atlas
  incrementale (letture successive da circa 5,8 s a circa 50 ms su 9860 SEL); cache riscaldata al SessionStart
  (`JVC_NO_WARM=1`). Un SEL riscritto da fuori il plugin si vede entro 2 minuti (`JVC_ATLAS_TRUST_MS=0` per subito).
- **Versione non aggiornata** (punto 10): doctor e avvio della sessione segnalano un checkout del plugin più nuovo
  (rosso se manca una versione minore) e un marketplace fermo da più di 7 giorni, con i comandi esatti;
  `claude --plugin-dir` proposto solo per un checkout il cui remote git coincide con la sorgente del marketplace.
- **Sicurezza** (revisione automatica dei commit): campionamento xlsx che termina sempre, tetti di memoria nella lettura
  a flusso e nel pool, `.git` di un checkout non verificato mai seguito verso percorsi UNC, cache di compilazione fuori
  da workspace e progetti.

## 3.3.0 — 2026-12-10

Revisione di ingestione e digestione provata end-to-end su documenti ENEL, più quattro cicli di bug fixing, uniti nel
ramo `fix/ingestione-digestione`.

- **Ingestione e digestione** (ciclo 1, 13 documenti ENEL: T0 → T1 → T2 → ammissione → reindex → find):
  - e-mail Outlook `.msg` lette (mittente, destinatari, data, oggetto, corpo da testo, HTML o RTF compresso; allegati
    elencati); entità HTML (`&egrave;`) decodificate; oggetti citati su più righe non più spezzati;
  - redazione: «Basic requirements» non diventa più «Basic [segreto]» (solo valori con forma di credenziale, sulla
    stessa riga);
  - file da 0 byte: residuo «file vuoto», non duplicato; requisiti e specifiche classificati doc-progetto;
  - back-check rilegge anche INV e GLS (un INV inventato ora è bloccato); `digest-plan` legge l'etichetta dalla bozza;
  - reindex dopo una copia del workspace non riallinea più `updated_at` (migrazione `0010-index-files.sql`);
  - xlsx grandi: da 136 s a 46 s, uscita identica.
- **Browser, esplorazione e guard** (ciclo 2, replay di 7743 chiamate reali AVVA/ENEL):
  - uscita di uno script del plugin rediretta su file ammessa (il bersaglio si controlla come una scrittura);
  - «Clear» non è più una cancellazione da solo; snapshot di Chrome DevTools MCP 1.11–1.16 letti;
  - `env-check` con URL o titoli fra virgolette con `? & ( ) ' ,` non più negato; in esplorazione si legge tutto `product/`;
  - `atlas-build` su sessione riusata da un cliente all'altro non esce più con 3; cache dei SEL (ripetizione da 79 s a
    37 s, indice da 17–34 s a 3,5 s).
- **Sessione, NRT, ALM e lezioni** (ciclo 3):
  - `learn brief` non crea più duplicati; codice SES nell'header del prompt e nelle lezioni, validazione tollerante e
    tracciata;
  - tornando su un cliente nella stessa sessione si azzera lo stato rimasto (ambiente, browser, cross-read, esplorazione);
  - `verify` con pubblicazione in coda offline: exit 0, scope in coda in `queued` (`complete`/`verified` false); un
    Defect in coda non conta come esecuzione;
  - nuovo `scripts/run/release-delta.mjs` per `releases/<R>/delta.yaml`; `select-suite` lo copia nel run.
- **Coerenza e fallimenti silenziosi** (ciclo 4):
  - test permanente `test/docs/cli-coerenza.test.mjs`: invocazioni di agenti, comandi, skill e manuali confrontate con
    gli script reali (script, sotto-comandi, opzioni, tabelle DT, agenti);
  - errori non più inghiottiti in compensazioni, promozione, checks-run, lifecycle, weekly, retention, purge, Defect,
    build-payload, units e reindex: si prosegue con il resto, l'errore è tracciato, l'esito parziale esce con 2.

## 3.2.0 — 2026-11-19

Cinque cicli di ricerca e bug fixing sui dati reali (ENEL, AVVA), uniti nel ramo `fix/cinque-cicli`.

- **Ingestione T0 e ponte T1** (ciclo 1):
  - ENEL completo in 62 minuti invece di 12,3 ore; la redazione non rilegge più l'ambiente per ogni stringa;
  - unità non più gonfiate dalle tabelle: 111 MB invece di 335;
  - `complete.mjs` accetta i candidati di documento (`R.DOCnnnn.C001`) e le unità oltre la 9999;
  - versioni solo nella stessa cartella: 55 documenti ENEL erano mescolati;
  - una nuova ingestione conserva il lavoro di T1;
  - un file illeggibile non ferma la harvest, e la memoria resta contenuta;
  - e-mail Outlook/Exchange lette, con pulizia dell'HTML a scansione lineare (niente regex quadratiche).
- **Browser, esplorazione e guard** (ciclo 2):
  - pagine con iframe confermate, mappa del sito coerente;
  - nessun falso diniego su `cd` nella cartella corrente, sulle virgolette nel nome del cliente, su `| head -c`, sul plugin installato sotto `~/.claude/plugins`, sulle worktree `.claude/worktrees/<nome>`, sui jolly in comandi di sola lettura e sugli strumenti innocui dell'app desktop.
- **Sessione e amministrazione** (ciclo 3):
  - `use show` senza cliente e `use env` senza `label` non vanno più in errore di sistema;
  - in `doctor` niente rossi spuri (`app_url_pattern`; credenziali Playwright: giallo);
  - i rapporti consegnati con SubagentHandback vengono letti;
  - il cambio di ambiente chiude l'esplorazione;
  - messaggi che dicono cosa fare;
  - `bump-version` rifiuta gli argomenti sconosciuti.
- **Conoscenza e decisioni** (ciclo 4):
  - dalla bozza del digester si arriva a `kb/`: `ensureClusters`, ammissione della bozza, F12 `clusterizzato`, `kb next-code`;
  - back-check senza falsi blocchi su provenienza e vocabolario;
  - node:sqlite con più scrittori (passaggio a IMMEDIATE dopo un SQLITE_BUSY), migrazioni solo se servono;
  - prestazioni:
    - reindex incrementale (AVVA da 140 s a 26 s);
    - `kb fields` indicizzato;
    - atlas-build e compose-plan veloci sui registri reali;
  - lezioni:
    - codici S cercati anche nel kb di prodotto;
    - `code:` accettato come `id:`;
    - contate solo le sorprese dell'agente della lezione.
- **NRT, ALM, apprendimento e report** (ciclo 5):
  - push-xray non si ferma al primo scope;
  - Defect idempotente;
  - `build-payload --scope` fonde i payload;
  - letture e scritture confinate in `runs/` (publish, verify, contact-sheet, baseline, compile-case);
  - digestione settimanale tollerante a un DB rovinato;
  - errori singoli in `report.yaml` accettati;
  - casi esclusi dichiarati nel manifest.
- **Unione e revisione di sicurezza**:
  - `shellSegments` e `readOnlyShell` leggono il comando come lo esegue la shell (`n"o"de` ⇒ node). I jolly su `session.mjs` e l'esclusione di `.claude/plugins` valgono solo per comandi di sola lettura;
  - `\` e `^` davanti a un separatore, una virgoletta o un a capo negano, perché bash, PowerShell e cmd dividono il comando in modi diversi; lo stesso vale per un `\` di escape fra virgolette doppie (`\"`, `\\`, `\$`) e per le virgolette tipografiche, che PowerShell tratta come virgolette (‘ ’ “ ” „); `uniq` e `file` non contano come comandi di sola lettura; un jolly su `session.mjs` insieme al nome di un interprete nega anche fra letture;
  - con `..` non si tolgono i prefissi di worktree o del plugin;
  - l'elenco MCP ammette singoli strumenti (`tools`): capitoli sì, `spawn_task` e `ccd_directory` no;
  - back-check:
    - regex `\s+` corretta;
    - un'affermazione libera senza termini verificabili resta bloccata;
    - gli attributi senza termini verificabili finiscono in `review`.
- **Decisione dell'utente** («in prep non vogliamo più blocchi sui click solo sulle cancellazioni»): nuova capacità `browser_claude_fuori_sandbox` del profilo esplorazione. Il browser di Claude agisce anche in pre-produzione senza piano; cancellazioni e caricamenti restano negati; produzione e piani invariati.
- Altri ritocchi:
  - subagent-trace non registra gli agenti estranei al plugin;
  - la redazione non scambia orari e dimensioni in byte per telefoni;
  - `learn tickets` riconosce gli export Jira e ServiceNow;
  - `environments.yaml` entra negli `allowed_paths`;
  - MANUAL: `next-code`.

## 3.1.0 — 2026-11-18

- Digestione T1 sbloccata (ENEL: 2449 grezzi, 1973 da completare, 0 digeriti dai grezzi; prodotto XSC: 5828 grezzi, 0 digeriti).
  Nuovo `scripts/ingest/complete.mjs` (status, next, apply, ready, mark): lo scope-extractor completa a lotti con il testo
  delle unità senza riscrivere i file grezzi; lo scope-digester prende solo i grezzi pronti e li segna digeriti.
- guard-control non nega più la consegna del rapporto di un sub-agente (SubagentHandback) dopo limiti, pausa o stop: il
  digester si fermava senza consegnare nulla.
- T0 scrive i grezzi senza ancore YAML (oltre 100 alias i lettori si fermavano con «Excessive alias count»).

## 3.0.0 — 2026-10-30

- Versione principale 3 (richiesta dell'utente, 30/10/2026): raccoglie le 0.2.0 e 0.3.0 — policy unica per profilo,
  dispatcher dei guard, esplorazione libera con cattura e mappa del sito, agenti workspace-manager e health-keeper,
  node:sqlite senza dipendenze native, atlas-build che non si ferma al primo errore. Con il numero nuovo la cache di
  Claude Code installa sicuramente la copia aggiornata.
- bump-version: `--set <x.y.z>` per una versione esplicita (sempre maggiore di quella attuale).

## 0.3.0 — 2026-10-29

- atlas-build non si ferma più al primo errore: ogni pagina e ogni item in modalità tollerante; gli errori sono nell'uscita (`errors`) e in `.sessions/<sid>/atlas/build-errors.jsonl`, il resto entra nella conoscenza.
- Riassunto dei campi (FLD) entro le 20 parole di validate-fld per costruzione: etichette e titoli di pagina lunghi si accorciano invece di bloccare (blocco dal vivo su AVVA: 51 pagine esplorate non registrate).

## 0.2.0 — 2026-10-29

- **Esplorazione libera in sandbox e pre-produzione**: niente blocchi su host, ambiente non verificato, URL ignoto e
  script; restano negate solo le cancellazioni.
- **Cattura integrale e mappa del sito**: letture a pezzi che si sommano, snapshot su file per le pagine pesanti, Atlas
  senza tetto per pagina.
- **File di ambiente scrivibili dagli agenti** con ricarica automatica.
- **Nuovi agenti** `workspace-manager` e `health-keeper`.
- **SQLite senza binario nativo**: dopo il ripiego del 28/10 su `node:sqlite`, il plugin usa solo `node:sqlite`
  (incluso in Node; senza flag da 22.13) e non dipende più da `better-sqlite3`.
- **Correzioni Windows**: percorsi assoluti nella forma corta 8.3 dentro il workspace riconosciuti come interni.
- **Versioni**: versione portata a 0.2.0 (era ferma a 0.1.0), controllo `doctor` `plugin-version` e versione in uso nel
  contesto di SessionStart.

## 0.1.0

- Prima versione pre-rilascio.
