---
title: "Spike: Adattamento testo senza AI"
labels: [HITL]
---

## Perché

Una traduzione più lunga del master (per esempio DE su 3 righe dove il master ne ha 2) oggi si corregge a mano in ogni export. Lo spike verifica se il plugin può misurare righe e ingombro di un livello tradotto e ridurne il font-size da solo, senza AI.

## Regole decise

- Interviene se la traduzione va su **più righe del master**, **esce dal box** quando il master ci stava, oppure **tocca un livello** fratello che il master non toccava (per esempio il sottotitolo sotto il titolo). Un testo più corto non si tocca.
- Scende di 1px alla volta, in due tempi:
  1. fino a **-20%** cerca la dimensione più grande che torna alle righe del master (e sta nel box);
  2. se non c'è, fino a **-40%** cerca la più grande che sta nel box senza toccare altri livelli, **anche con righe in più**. Se ci sta già alla dimensione del master, non riduce e lo segnala.
- Non scende mai sotto **10px**. Se nemmeno il passo 2 basta, il livello resta come nel master e l'avviso dice quanto sarebbe servito (la ricerca prosegue fino a -60%).
- Interlinea e spaziatura in px scalano con il font (interlinea arrotondata a 0,5px). In % o AUTO restano come sono.
- Ogni livello di ogni export si adatta da solo. Il MASTER è il riferimento e non si tocca.
- *Fuori dal box* vuol dire che un box fisso (`NONE`/`TRUNCATE`, o troncamento attivo) non contiene più il testo, oppure che il testo, con i contenitori che si adattano nell'asse in cui cresce (gruppi, auto-layout hug), supera il primo contenitore a dimensione fissa. In un auto-layout fisso contano anche i fratelli spinti fuori. Se cresce il frame export stesso, si confronta con le dimensioni del master.
- Si attiva con la casella **Adatta i testi lunghi**, spenta di default, oppure con `fit_text` in `generate_exports`. Senza un valore esplicito vale la casella del plugin.

## Come misura

Figma non espone il numero di righe, quindi lo si ricava:

1. Si misura l'altezza naturale del livello su una copia fuori dal frame: troncamento disattivato e auto-height alla larghezza attuale. Il livello vero e i suoi auto-layout non cambiano.
2. L'altezza della prima riga e l'incremento per riga si misurano su un testo di prova con lo stesso font, size, interlinea, spaziatura e leading trim (`"H"` e poi `"H H"` in una larghezza da una lettera). Il risultato resta in cache per ogni stile.
3. `righe = 1 + round((altezza − prima riga − spaziatura paragrafi) / incremento)`.

Codice: `src/plugin.ts` (sezione *Adattamento testo*), logica pura in `src/core.ts` (`needsTextFit`, `textFitSizes`, `scaleSpacing`, `linesFromHeight`). Test: `tests/core.test.mjs`, `tests/plugin.test.mjs` (mock con a capo simulato), `tests/server-mcp.test.mjs`.

## Collaudo in Figma Desktop (da fare)

File di prova con 4 frame, in EN/DE/FR:

- [ ] Box fisso (`NONE`): DE che non ci sta viene ridotto e torna nel box.
- [ ] Auto-height dentro il frame: DE da 3 righe torna a 2.
- [ ] CTA in un bottone auto-layout hug, dentro una colonna fissa: si riduce solo se il bottone supera la colonna.
- [ ] Testo su una riga (auto-width) vicino al bordo: si riduce solo se esce dal frame.
- [ ] Nessun testo di prova o copia rimasti nella pagina dopo la generazione.

Caso reale (hero TNF, DE/FR):

- [ ] Le righe indicate negli avvisi coincidono con quelle visibili, su tutti i livelli controllati a mano.
- [ ] Con la casella spenta gli export sono identici a quelli della 1.0.8.
- [ ] Tempo: la riga finale `Adattamento testo: … (N ms)` confrontata con una generazione a casella spenta. Il rallentamento resta entro il 30%.

## Rischi da chiudere nel collaudo

- **Misure aggiornate subito:** il prototipo presume che `height` e gli auto-layout si aggiornino subito dopo `characters`/`fontSize` (nei test il mock lo fa per costruzione). Se in Figma non succede, le righe misurate risultano sbagliate.
- **Testo di prova:** nasce in Inter Regular, che viene caricato prima. Se un file non lo permette, il livello viene saltato con un avviso.
- **Contenitori:** i test coprono box fissi, bordi del frame e livelli fratelli toccati, ma non auto-layout e gruppi (il mock non li simula). Vanno verificati sui frame reali.

## Primo collaudo (2026-12-02, banner TBL Mid Season Sale, EN → IT)

- **1920×1080:** "Fino al 30% di sconto" ridotto e tornato su una riga, come il master.
- **1200×1200 e 1080×1920:** non adattati. Il titolo sta in un box fisso; in IT va su 3 righe invece di 2, esce dal box e finisce sopra "Mid Season Promo". Per tornare a 2 righe servirebbe circa -43%, per stare nel box con 3 righe circa -35%: entrambi oltre il limite di allora (-20%). Il plugin ha fatto quanto previsto, ma la regola era troppo stretta.
- **Decisione:** entro -20% si cercano le righe del master; se non basta si scende fino a -40% accettando righe in più, purché il testo resti nel box senza toccare altri livelli. È stato aggiunto anche il controllo sui livelli fratelli toccati. Il test `Adattamento testo: entro il -20% … poi fino al -40%` riproduce questo caso.
- [ ] Rigenerare i due banner e verificare che IT stia nel box (circa -35%) senza toccare "Mid Season Promo".

## Esito

Da compilare dopo il collaudo: sì/no, numeri sui tempi, casi saltati, prossimi passi (soglie nel Profilo brand, uniformità tra formati, Excel aggiornato).
