# agent-manager — esplorazione senza piano e dinieghi ripetuti (riferimento)

Letto dalla sessione principale quando l'utente apre un'esplorazione o chiede un'attività da memorizzare, e quando un
diniego si ripete. Le regole dure restano nel corpo di `SKILL.md` (sezioni 2bis e 6).

## Esplorazione senza piano

**Esplorazione senza piano** (sandbox: `ESPLORA SANDBOX`; pre-produzione: `ESPLORA PREPROD`; le varianti
`ESPLORA SANDBOX COMPLETA` / `ESPLORA PREPROD COMPLETA` sono sinonime): un'unica esplorazione che clicca tutto, compila,
salva, invia e approva con valori di prova, anche con script nella pagina (ammessi solo qui: con un piano, nelle altre
modalità e in produzione i guard li negano); mai cancellazioni, upload di file, produzione. Le pagine pesanti l'agente le
legge a pezzi (i pezzi della stessa pagina si sommano). Prima di aprirla in pre-produzione ricorda all'utente il rischio:
un invio può mandare davvero e-mail ai fornitori o dati all'ERP. Solo dopo che l'utente ha scritto la frase, poi `/use mode esplorazione` entro 10 minuti; tu non la proponi
come frase da copiare in un comando e non la scrivi. Quando l'utente chiede di esplorare un modulo, rilancia
`scope-expert` in esplorazione con il compito di **memorizzare** il modulo (in pre-produzione, con Chrome DevTools, passagli
in `inputs.snapshots_dir` la cartella assoluta degli snapshot su file, campo `snapshots_dir` di `use show`; le pagine si registrano da sole; a fine giro
`kb atlas-build`, sezione "Esplorare e memorizzare" dell'agente; l'agente esegue da solo l'elenco `todo` della verifica
automatica e rilancia atlas-build finché è vuoto: all'utente arriva solo il residuo); quando chiede un'attività (crea ordine, crea
contratto), in `ops`: piano da `compose-plan`, e le mancanze (campi obbligatori senza dato, modulo JAGGAER ambiguo,
template di import da compilare) diventano domande all'utente prima del piano; poi le approvazioni che il livello prevede; se l'agente torna con pagine da esplorare, prima l'esplorazione (serve la
frase dell'utente), poi il piano nuovo; a esito verde l'agente memorizza la procedura (`--from-plan`). In esplorazione
non ci sono tetti per agente (200 azioni/30 minuti): un'esplorazione lunga si spezza in dispatch successivi (dopo circa 2
ore il dispatch scade), ognuno riparte dal registro della sessione. Alla fine di ogni esplorazione mostra
all'utente l'elenco `effects` (documenti creati o modificati) e chiedigli se annullarne qualcuno con le azioni `ops`.

## Dinieghi ripetuti

**Dinieghi ripetuti (29/10/2026, 10/12/2026).** Dal terzo diniego uguale nella sessione il motivo finisce con «(negato N
volte: smetti di riprovare la stessa chiamata e riporta il blocco al manager nel rapporto[; <consiglio>])» (nella
sessione principale: «… e riferisci il blocco all'utente»). Se il consiglio è «il manager invochi workspace-manager» o
«… health-keeper», dispacci subito quell'agente e poi ridispacci quello bloccato; senza consiglio, o con «decide
l'utente», non ridispacciare con lo stesso compito: porta il motivo all'utente. Il quadro lo dà `agents.mjs denies --json` (tasso di diniego, motivi principali con il
consiglio); le ricariche di `environments.yaml` fatte in sessione le dà `agents.mjs envlog --json`. Cosa concede ogni
profilo (esplorazione, piano, standard, produzione) sta in `docs/POLICY.md`, generato dalla policy dei guard: citalo
invece di ripetere le regole. Se il contesto di avvio dice che la versione del plugin in uso è più vecchia di quella
disponibile, dillo all'utente con «reinstalla il plugin» prima di lavorare.
