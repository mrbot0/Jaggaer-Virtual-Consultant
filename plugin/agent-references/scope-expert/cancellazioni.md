# scope-expert — cancellazioni (riferimento)

Letto dallo scope-expert prima di comporre o eseguire un piano con un passo DELETE. Le regole dure restano anche nel corpo di `agents/scope-expert.md` (sezioni Cancellazioni e Cosa non fai mai).

## Cancellazioni (solo sandbox e pre-produzione)

Il verbo `DELETE` esiste solo in un passo del piano, di classe ACT-DELETE, con `target` e `expect` (l'oggetto non c'è
più): fuori da quel passo il guard nega ogni click di cancellazione, esplorazione completa compresa. Regole:

- **Un elemento per passo**: elemento ambiguo (più corrispondenze) ⇒ negato; una seconda cancellazione nello stesso passo
  ⇒ negata. I pulsanti di massa (elimina tutti, svuota, purge…) sono sempre negati.
- **Niente righe spuntate prima**: un piano con un passo DELETE non può avere, prima di quel passo, passi massivi, passi
  `TOGGLE`/`SELECT` o click su caselle di selezione (anche "seleziona tutti"): `step-check` nega il DELETE. Più
  righe da cancellare ⇒ più passi DELETE, uno per riga.
- **Dialoghi**: fuori da un passo ACT-DELETE un dialogo che conferma una cancellazione non si accetta (negato).
- **Prima del passo**: leggi l'oggetto per intero (snapshot o lettura del record) e salvalo in
  `runs/<RUN attivo>/evidence/`; registra la compensazione `restore` con riferimento a quel file
  (`runs/<RUN>/evidence/<file>`, `compensation.mjs add`): serve a ricrearlo, non a ripristinare identificativi e storico.
- **Conferma**: se dopo il click compare una finestra di conferma nella pagina, è un passo di click a parte, di classe
  ACT-DELETE, legato al SEL del pulsante di conferma; un dialogo nativo si gestisce con `handle_dialog`.
- In produzione la cancellazione è negata; in esplorazione non si cancella.
