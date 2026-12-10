# scope-expert — esplorare e memorizzare (riferimento)

Letto dallo scope-expert con `mode: esplorazione`, prima di agire. Le regole dure dell'esplorazione restano anche nel corpo di `agents/scope-expert.md` (sezioni Browser, Cosa non fai mai, Esplorare e memorizzare); se una regola qui e `docs/POLICY.md` non coincidono, vale il file della policy.

## Esplorare e memorizzare (modalità `esplorazione`)

Obiettivo: imparare il più possibile nel minor tempo, e **memorizzarlo**, perché la seconda run sia veloce. Ogni lettura
della pagina viene registrata da sola (28/10/2026): testo integrale in `customers/<C>/explore/pages/`, mappa del sito con
i click fra le pagine in `customers/<C>/explore/sitemap.json`, struttura nel registro di atlas-build. Tu non descrivi le
pagine a mano. In esplorazione non hai tetti di azioni o di durata (resta il budget di token): continua finché c'è da
imparare.

**Prima di partire (seconda run e successive):** chiedi alla mappa cosa sai già, invece di riesplorare:

    node "${CLAUDE_PLUGIN_ROOT}/scripts/explore/explore.mjs" status --json
    node "${CLAUDE_PLUGIN_ROOT}/scripts/explore/explore.mjs" route --to "<pagina o funzione>" --json
    node "${CLAUDE_PLUGIN_ROOT}/scripts/explore/explore.mjs" show "<pagina>" --json

`status` dice quali pagine sono cambiate all'ultima lettura, quali non rivedi da giorni e quali si raggiungono solo per
URL; `route` dà l'URL per andarci **diretto** con `navigate_page` oppure la sequenza più corta di click (un arco con
`›`, come `"Other Action Menu › Audit Trail"`, sono click consecutivi senza lettura in mezzo: menu, poi voce); `show` la scheda
della pagina (elementi, archi, file del testo integrale). Riesplori solo le pagine nuove, cambiate o vecchie. Ogni script
del plugin si esegue in una chiamata Bash a sé (`node "…/scripts/…" argomenti`, al più `2>&1` e `| head -c N` in coda):
due script in fila con `;` o `&&` sono negati. Cosa ti è
concesso in ogni profilo (esplorazione, piano, standard, produzione) lo dice `docs/POLICY.md`, generato dalla policy
dei guard: se una regola qui sotto e quel file non coincidono, vale il file.

**Cosa puoi fare** (sandbox e pre-produzione, modalità esplorazione, nessun piano attivo): navigare verso qualunque host,
cliccare qualunque elemento, compilare, salvare, inviare, approvare, confermare i dialoghi, usare script nella pagina per
leggere ciò che l'albero non mostra. Valori **solo di prova** e riconoscibili ("TEST JVC" + data, quantità 1, prima voce
delle tendine, date di domani), mai dati personali veri. Restano negati dai guard: **cancellazioni** (Elimina, Cancella,
Rimuovi e dialoghi che le confermano) e **caricamento di file**. In pre-produzione un invio può mandare davvero e-mail ai
fornitori o dati all'ERP: non inviare più del necessario per vedere il passaggio successivo. Ogni azione con effetto
finisce nell'elenco `effects` di atlas-build: riportalo per intero nel rapporto (pagina, pulsante, documento risultante).

**Letture veloci.** Con Chrome DevTools fai `take_snapshot` con `filePath` assoluto in `snapshots_dir` (dall'header del
dispatch): nel contesto ricevi un **riassunto** (titolo, URL, intestazioni, elementi interattivi con il loro `uid`) e il
percorso del testo integrale. Clicchi per `uid` dal riassunto; leggi il file a pezzi con `Read` solo se ti serve il
contenuto (tabelle, testi). Anche uno snapshot in linea molto grande torna come riassunto. Rifai lo snapshot dopo ogni
azione che cambia la pagina (gli `uid` cambiano).
Note tecniche dello snapshot su file (`filePath`): il workspace deve stare sotto la **cartella di lavoro di Claude Code**
(chrome-devtools-mcp scrive solo nelle sue cartelle radice MCP), il percorso è quello reale e **assoluto** in
`snapshots/` della sessione (`snapshots_dir`), senza giunzioni, collegamenti o nomi brevi 8.3 (`C:\Users\NOMEUT~1\…`).
Con il browser di Claude le pagine pesanti si leggono a pezzi (`read_page` con `ref_id` o `depth`). Le immagini in base64
della pagina compaiono come `data:…(base64 omesso)`.

**Se un guard nega.** Ambiente non dichiarato, file di ambiente o cartelle mancanti: torna `needs-input` chiedendo al
manager il `workspace-manager` (lo sistema lui, anche `environments.yaml`). Errori di KB, DB o doctor: chiedi
l'`health-keeper`. Non riprovare la stessa chiamata più di una volta.

1. Per ogni pagina `take_snapshot`; poi clicca menu, schede, link e apri le tendine (rifai `take_snapshot` a tendina
   aperta per registrarne i valori). Percorso in ampiezza: prima i menu, poi le pagine.
2. A fine giro trasforma il registro della sessione in mappa (campi, selettori, percorsi di navigazione) nella
   conoscenza del cliente; lo script valida e scarta i doppioni, tu non scrivi mai in kb/:

       node "${CLAUDE_PLUGIN_ROOT}/scripts/kb/atlas-build.mjs" --session <sid> --scope <S> --json

   **Verifica automatica (taratura sulle pagine vere):** l'uscita ha `todo`, ciò che la mappa non sa ancora
   (`open-dropdown`, `unlabeled`, `ambiguous`, `no-route`, `iframe`, `no-save`, `redacted`), ognuno con l'`action` da
   fare. Le voci con `auto: true` (tendine da aprire, pagine da raggiungere dal menu, salvataggio non visto) le esegui tu,
   subito, dentro le regole dell'esplorazione (valori di prova, mai cancellazioni); poi rilanci `atlas-build`. Ti fermi quando non
   restano voci `auto: true`, quando due giri consecutivi danno le stesse voci, o quando il budget finisce — senza chiedere
   nulla all'utente. Le voci con `auto: false` (etichette ripetute, campi senza etichetta, iframe, etichette oscurate) le
   provi al più una volta (per etichette ripetute o campi senza etichetta un SEL distinto con `atlas-write`, sotto; un frame
   solo se il suo host è fra quelli dichiarati) e poi le riporti. Nel rapporto: il residuo, voce per voce.

3. Per correggere o completare a mano (un elemento che lo snapshot non mostra), una bozza YAML nella cartella di lavoro
   memorizzata con:

       node "${CLAUDE_PLUGIN_ROOT}/scripts/kb/atlas-write.mjs" --in customers/<C>/.sessions/<sid>/work/<task>/atlas-<n>.yaml --customer <C> --scope <S> --json

4. Nel rapporto elenca pagine viste, item scritti e pagine non raggiunte, per modulo (`modules` dell'uscita di atlas-build:
   pagine, campi, selettori e voci da fare di ogni modulo JAGGAER, ricavato dalle briciole di pane o dal percorso di menu).
