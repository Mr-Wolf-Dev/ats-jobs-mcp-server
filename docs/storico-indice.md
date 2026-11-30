# Storico dell'indice ats-jobs (schema 1.1)

Lo storico parte dal primo refresh eseguito con la build che scrive lo schema 1.1. Prima di quella data non esiste nulla.

## Data di prima comparsa (`firstSeenAt`)

- Ogni record di job negli shard `jobs.<version>.<nn>` ha `firstSeenAt`: l'istante del refresh che ha visto quel job id per la prima volta.
- Il valore passa da una generazione alla successiva tramite il job id. Una bacheca finisce sempre nello stesso shard, quindi il refresh legge solo lo shard precedente con lo stesso numero (circa 6 mila id, pochi MB), mai tutti i 400 mila job insieme.
- I job della generazione 0.1.11, che non ha `firstSeenAt`, prendono il `fetchedAt` del record o la data di quella generazione. Nel primo mese i conteggi "visti per la prima volta negli ultimi 7/30 giorni" risultano quindi gonfiati.
- Non si usa mai la data dell'ATS: Greenhouse ripiega su `updated_at`, che cambia a ogni modifica dell'annuncio.
- Se cambia `shardCount` fra due generazioni, la continuita' si perde e tutti i job ripartono dalla data del refresh.

## Rollup giornaliero (`rollup.YYYYMMDD`)

- Lo scrive ogni refresh pubblicato, nello stesso store `ats-index`. Gzip NDJSON, una riga per bacheca letta con successo. Le bacheche vuote ci sono (`openJobs: 0`); quelle in 404 o fallite no.
- Campi: `provider`, `slug`, `companyName`, `domain` (se noto), `openJobs`, `departments` (i primi 10 reparti), `otherDepartmentJobs` (se ci sono altri reparti), `newJobs` (id assenti nella generazione precedente), `previousOpenJobs`, `fetchedAt`. Senza una generazione precedente, `newJobs` e `previousOpenJobs` valgono `null`.
- Durante il refresh le righe vanno in `rollup-part.<version>.<nn>`, uno per shard, cosi' una run migrata non le perde. Alla pubblicazione le parti vengono concatenate in ordine di shard (piu' membri gzip formano un gzip valido) e poi cancellate.
- La pulizia delle generazioni tocca solo le chiavi `jobs.` e `domains.`: i `rollup.` non vengono mai cancellati. Un secondo refresh nello stesso giorno UTC sostituisce il rollup di quel giorno.
- Dimensione stimata: circa 300 KB al giorno con 16 mila bacheche (misura sintetica). Il test `tests/unit/hiring-history.test.ts` verifica che il caso peggiore resti sotto 1 MB.
- I refresh di prova (`refreshSampleSize`, `refreshProviders`) e quelli abortiti non scrivono rollup.

## Lettura

```bash
# record scaricato dallo store, ad esempio rollup.20261203
zcat rollup.20261203 | head -3
```
