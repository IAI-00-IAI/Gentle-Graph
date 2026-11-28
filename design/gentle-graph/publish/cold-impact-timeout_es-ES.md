---
type: Technical Diagnosis
title: Las consultas impact en frío agotan el tiempo antes de empezar a trabajar
description: Diagnóstico medido de una degradación silenciosa en la ruta de consulta en frío de Gentle Graph, donde un presupuesto de 1500 ms lo consume el arranque del motor antes de empezar a indexar.
tags: [performance, diagnosis, gentle-graph, sveltekit, query-budget]
status: draft
generated: { by: agent:CODY/senior-architect, at: 2026-11-28T01:05:00Z }
sources:
  - id: own-measurements
    resource: local
    title: Mediciones tomadas por el autor sobre el commit 0c286bf
    author: agent:CODY/senior-architect
---

# Las consultas `impact` en frío agotan el tiempo antes de empezar a trabajar

Diagnóstico medido de una degradación silenciosa en la ruta de consulta en frío
de Gentle Graph. Medido el 2026-11-28 sobre el commit `0c286bf`.

## Resumen

Una consulta `impact` en frío devuelve
`{ mode: "unknown", indexed: null, partial: true }` en repositorios de tan solo
50 ficheros. El presupuesto de 1500 ms de `lib/gentle-graph/query-session.ts`
cubre cuatro costes distintos a la vez: arranque del proceso, evaluación de los
módulos del motor, subprocesos de Git y la propia consulta. La evaluación de
módulos del motor consume por sí sola casi todo el presupuesto, así que la
consulta a menudo se rinde antes de empezar a indexar.

Con el presupuesto ampliado en una copia desechable, esas mismas consultas
**terminan correctamente** en 887-1765 ms. No es un defecto de corrección. Es un
presupuesto que no se corresponde con el trabajo que pretende acotar.

## Las tres causas, separadas

### 1. Diseño: un presupuesto para cuatro costes (causa raíz)

`lib/gentle-graph/query-session.ts:78` inicia un temporizador de 1500 ms para las
consultas `impact`. `lib/gentle-graph/query-worker.ts:52` fija una fecha límite
interna de 1450 ms para responder antes de que el padre se rinda.

Todo lo siguiente ocurre dentro de esa única ventana:

| Etapa | Coste medido |
| --- | --- |
| Arranque del proceso Node desnudo | 250-830 ms |
| Evaluación de módulos del motor (`import` del punto de entrada del grafo) | 1428-1480 ms |
| Subprocesos de Git (`ls-files`, `status`, `diff`) sobre 50 ficheros | ~106 ms en total |
| Indexación y consulta propiamente dichas | el resto |

La evaluación de módulos es el término dominante y **no** es la caché de disco:
repetir el import con los ficheros ya en la caché del sistema operativo siguió
midiendo 1472 ms. El coste es evaluar el grafo de módulos en sí.

Aislar los módulos no muestra un único punto caliente al que culpar. Medidos
independientemente, cada uno en un proceso nuevo: `git-scope.ts` 1935 ms,
`store.ts` 1817 ms, `indexer.ts` 1784 ms, `index.ts` 1428 ms, `registry.ts`
883-1380 ms, `store-sqlite.ts` 1212 ms, `query-session.ts` 954 ms. Cargar
cualquiera de ellos cuesta aproximadamente lo que el presupuesto entero permite.

### 2. Umbral: calibrado sin separar arranque de trabajo

El número de ficheros apenas mueve el resultado. Cada repositorio de la tabla se
generó para la prueba, con el worker cerrado antes de cada corrida, así que toda
medición es un arranque en frío real.

| Ficheros | corrida 1 | corrida 2 | corrida 3 | mediana |
| --- | --- | --- | --- | --- |
| 3 | 1212 | 1088 | 887 | 1088 ms |
| 50 | 1738 | 1566 | 1308 | 1566 ms |
| 555 | 1593 | 1265 | 1765 | 1593 ms |

Tres ficheros cuestan 1088 ms y 555 ficheros cuestan 1593 ms. Una diferencia de
185 veces en el tamaño del proyecto cambia el tiempo transcurrido un 46%. El
presupuesto está pagando el arranque, no el grafo.

Una segunda señal de que el tiempo de espera no es una medición del trabajo: en
todas las corridas que fallan, el tiempo transcurrido aterriza en 1502-1530 ms.
Eso es el temporizador cortando, no el motor terminando.

### 3. Hardware: factor agravante, no la causa

Las mediciones se tomaron en un Intel Core i3-6006U (4 hilos) con una carga media
de entre 16 y 20, es decir, sobresuscrito entre cuatro y cinco veces. Con esa
carga, Node desnudo midió 250-830 ms y Node más el motor midió 2240-3190 ms.

En una máquina ociosa el mismo trabajo probablemente cabría dentro de 1500 ms.
Seguiría sin margen, porque el arranque por sí solo consume la mayor parte del
presupuesto. Eso concuerda con el comportamiento observado: el fallo es
intermitente, no constante. Dos corridas completas consecutivas de la suite sobre
el mismo checkout dieron 73/73 y 72/73.

## Efecto

La degradación es silenciosa y semánticamente falsa. `mode: "unknown"` junto con
`partial: true` se lee como "no hay resultados" para un consumidor razonable, no
como "me rendí". Un llamador no puede distinguir una respuesta vacía de una
rendición, así que nunca reintenta ni amplía su búsqueda. El resultado es una
respuesta plausible a la pregunta equivocada.

## Propuesta

1. **Hacer que el presupuesto sea de trabajo, no de proceso.** Iniciar el
   temporizador después de que el motor esté cargado y el worker listo, para que
   el arranque no pueda consumir la asignación destinada a indexar.
2. **Reportar arranque y trabajo por separado**, usando las marcas de
   `graphProfile` que el worker ya emite para `scope` y `reply`. No hace falta
   instrumentación nueva.
3. **Hacer que `unknown` sea distinguible de "no hay resultados"** en la salida
   pública, para que un consumidor pueda reintentar en lugar de leer un falso
   negativo.

Subir el número por sí solo ocultaría el síntoma. El coste es el arranque, así
que las consultas en frío seguirían rozando cualquier nuevo límite que se elija.

## Reproducción

```
# Generar un repositorio de N ficheros, cerrando el worker antes de cada corrida
git init -q . && for i in $(seq 1 50); do echo "export function f$i() {}" > f$i.ts; done
printf 'import { helper } from "./support";\nexport function targetFn() { return helper(); }\n' > billing.ts
echo 'export function helper() {}' > support.ts
git add . && git commit -qm fixture
```

Después, llamar a `sessionQueryDetails({ kind: "impact", root, term: "targetFn" })`
y a `closeQuerySessions()` entre corridas. Reproducido sobre `main` limpio
extraído con `git archive` a un directorio temporal, tanto con `node_modules`
como sin él.

La prueba que falla es `reports cold query telemetry and finds an untracked
consumer in a fresh worktree` en `tests/gentle-graph.test.ts`, que afirma
`mode === "jit"`. Es intermitente, así que una única corrida en verde no la
descarta.

## Relación con la puerta del benchmark

`scripts/bench-jit.mjs:52` impone `coldGuideMs: 150` y `architectureMs: 15`.
Ambos fallan también sobre `main` limpio (la guía en frío medida en p95 dio
458-656 ms). Aquella es una puerta de contribución que bloquea de forma visible;
esto es comportamiento de producción que degrada en silencio. Comparten un
problema de calibración, pero son defectos separados, y este merece su propia
corrección porque produce respuestas equivocadas en lugar de una compilación en
rojo.
