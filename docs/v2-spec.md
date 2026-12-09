# k6ctl v2 — Especificación

> Estado: aprobado · v2.0.0 · Fecha: 2026-12-09
> Alcance: rediseño completo (Fases 1–4 completas + base de Fase 5). Se rompe la API de la CLI y el formato de configuración de v1 (con migración asistida vía `k6ctl migrate-config`). Hallazgos empíricos validados contra `k6 v2.3.0` y `k6-operator v1.1.0` en GKE.

---

## 1. Contexto

k6ctl v1 simplifica la ejecución de scripts k6 sobre Kubernetes usando el k6-operator: archiva el script, lo sube como ConfigMap o PVC, crea el `TestRun` y ofrece comandos básicos (`status`, `logs`, `list`, `delete`). La opción `--smart` calcula `maxVUs`, `preAllocatedVUs` y `parallelism` para escenarios de arrival-rate, y hoy es la funcionalidad más valorada.

**Usuarios objetivo:** especialistas en pruebas de rendimiento, varios de ellos compartiendo namespaces, algunos con experiencia previa en Gatling (modelo de carga abierto).

## 2. Objetivos y no objetivos

### Objetivos
1. Que **smart** sea el núcleo del producto: calcular VUs, pods y recursos con precisión creciente y explicable.
2. Ciclo de vida completo del test: lanzar, esperar, conocer el resultado, detener y limpiar.
3. Estado basado en el cluster (no en un archivo local) para trabajar en equipo, desde cualquier carpeta y en CI.
4. CLI consistente y predecible.
5. **Agnóstico al entorno:** funcionar en cualquier cluster con el k6-operator, sin integraciones obligatorias.

### No objetivos
- Integraciones obligatorias con Prometheus, Grafana, metrics-server, clouds u otros sistemas.
- Conceptos específicos de un cluster (ej. "nodepool de carga"). k6ctl solo usa lo que el usuario declara (`nodeSelector`, `tolerations`, etc.).
- Reemplazar dashboards o almacenamiento de resultados.
- Reescritura en otro lenguaje.

## 3. Principios de diseño

1. **Núcleo sin supuestos + capacidades opcionales.** Lo único obligatorio es `k6` local y acceso al namespace. Cada capacidad extra (lectura de nodos, `pods/proxy`, metrics-server, etc.) se detecta en ejecución y, si falta, se usa la siguiente alternativa sin fallar.
2. **Transparencia.** Todo valor calculado indica su origen (default, flag, calibración, historial). Nada se aplica en silencio.
3. **El cluster como fuente de verdad.** Los recursos llevan labels propios; el estado se consulta al cluster.
4. **Fallar rápido y claro.** Exit codes con significado, errores accionables, sin prompts colgados en entornos sin TTY.
5. **Heurísticas configurables.** Ningún número mágico fijo en el código.

---

## 4. Correcciones obligatorias heredadas de v1

| # | Problema | Ubicación v1 | Resolución v2 |
|---|---|---|---|
| B1 | `run -n` y `run -p` no tienen efecto | `src/commands/run.ts` | Precedencia unificada de configuración (§6.2) |
| B2 | `.env` inválido se ignora y el test corre sin variables | `run.ts` / `loadAndValidateEnv` | Error fatal si el archivo existe y es inválido |
| B3 | `run` termina con exit 0 aunque falle | `runTest` | Manejo central de errores y exit codes (§5.4) |
| B4 | `--max-iteration-duration` se ignora en el cálculo smart | `run.ts` → `analyzeScript` | Reemplazado por el modelo smart v2 (§9) |
| B5 | PVC `ReadWriteOnce` con `parallelism > 1` puede dejar pods sin montar | `createPVCWithArchive` | `accessMode`/`storageClass` configurables + aviso (§11) |
| B6 | Pod `archive-uploader-*`, PVC y `.tar` local quedan huérfanos ante errores | servicios | Limpieza en `try/finally` + labels (§7) |
| B7 | Variables de `.env` se pasan a `k6 archive -e` y quedan en texto plano en el ConfigMap | `archiveTest` | Env solo en runtime del runner (§10) |
| B8 | `scriptPath` sin escapar en `exec` (rutas con espacios, inyección) | `script.service.ts` | Usar `spawn`/`execFile` con argv |
| B9 | `engines: node >=18` pero commander 14 requiere Node >= 20; CI usa Node 18 | `package.json`, `ci.yml` | Node >= 20 y preparación para binario único (§13) |
| B10 | Prompt interactivo sin TTY cuelga el proceso | `promptSelection` | Detectar TTY; sin TTY y sin script → error |
| B11 | Nombres de `TestRun` > 45 caracteres quedan atascados en `initialization` (`k6-operator` añade `-initializer`, 12 chars, al label `job-name` cuyo máximo es 63; confirmado empíricamente en cluster con nombres de 53/63 chars) | `sanitizeText` | Truncado a ≤ 45 caracteres + sufijo corto aleatorio; validar `--name` contra DNS-1123 y longitud ≤ 45 |
| B12 | Salida de hooks solo visible en debug; detección de timeout incorrecta | `hooks.service.ts` | `spawn` con salida en vivo prefijada (§12) |
| B13 | Lógica duplicada (`getPodType`/`classifyPod`, `escapeShellValue`/`shellQuote`, dos builders de manifest casi idénticos) | varios | Unificar (§13) |
| B14 | `extractModifyAndRecompress` recomprimía una lista fija `['metadata.json', 'data', 'file']`, descartando imports `https/` y rompiendo hardlinks (`file/... link to data`) | `script.service.ts` | Recomprimir dinámicamente todas las entradas extraídas preservando estructura y enlaces |
| B15 | `securityContext.sysctls` (`net.ipv4.ip_local_port_range`) estaba hardcodeado y falla en clusters con Pod Security Admission `restricted` | manifest builder | Opt-in desde configuración; omitido por defecto (§6.3) |
| B16 | Desajuste entre el binario `k6` local y `runner.image` (o extensiones `xk6`) | `script.service.ts` | `k6.binary` configurable (§6.3) y `doctor` advierte desajustes de versión entre local y `runner.image` |

---

## 5. CLI

### 5.1 Comandos

```
k6ctl init                              Crea la config inicial y añade entradas a .gitignore
k6ctl doctor                            Verifica requisitos, versión de k6 y capacidades detectadas
k6ctl migrate-config [path]             Convierte k6ctl.config.json (v1) → k6ctl.yaml (v2)
k6ctl completion <bash|zsh|fish>        Genera script de autocompletado para la shell

k6ctl run <script> [flags]              Despliega un test
k6ctl plan <script> [flags]             Muestra el plan smart sin desplegar
k6ctl calibrate <script> [flags]        Run corto de medición para alimentar smart
k6ctl render <script> [flags]           Imprime los manifiestos (alias de run --dry-run -o yaml)

k6ctl ls                                Lista runs gestionados por k6ctl (alias: list)
k6ctl status [run]                      Estado detallado (por defecto: el último run propio)
k6ctl logs [run] [flags]                Logs de los pods del run
k6ctl wait [run]                        Espera a que termine un run existente y retorna su resultado
k6ctl stop [run]                        Detiene un run en ejecución
k6ctl rm [run...] [flags]               Elimina runs y sus recursos asociados (alias: delete)

k6ctl history [ls|show|rm|export|import] Gestiona el historial local de calibraciones y ejecuciones
```

- **Aliases:** `list` → `ls`, `delete` → `rm`.
- **Resolución de `[run]`:** acepta nombre completo o prefijo único. Si se omite en `status`, `logs`, `wait`, `stop` o `rm`, se resuelve al run más reciente del usuario actual (`k6ctl.io/user`) en el namespace. Si se pasa explícitamente un run perteneciente a otro usuario en acciones mutantes o destructivas (`stop`, `rm`), se pide confirmación (salvo `-y, --yes`).

### 5.2 Flags globales (iguales en todos los comandos)

| Flag | Descripción |
|---|---|
| `--context <ctx>` | Contexto de kubeconfig |
| `-n, --namespace <ns>` | Namespace |
| `--config <path>` | Archivo de configuración |
| `-P, --profile <name>` | Profile(s) de configuración (repetible o separado por comas: `-P preprod,smoke`) |
| `-o, --output <fmt>` | `table` (default), `json`, `yaml` |
| `-v, --verbose` | Logs de depuración |
| `-q, --quiet` | Solo errores y resultado |
| `--no-color` | Sin colores (también respeta `NO_COLOR` y `K6CTL_NO_COLOR`) |
| `-y, --yes` | No pedir confirmaciones |

Reglas:
- **Un flag corto significa lo mismo en todos los comandos.** Los flags específicos de cada comando usan nombres largos salvo los indicados abajo.
- **Contrato de `-o json|yaml`:** cuando se selecciona un formato estructurado, todo progreso, spinners, avisos y logs van a `stderr`, manteniendo `stdout` 100% limpio y parseable para `jq` y pipelines de CI.

### 5.3 Flags por comando

**`run`**

| Flag | Descripción |
|---|---|
| `-w, --wait` | Espera el final; exit code según el resultado |
| `-f, --follow` | Sigue logs (implica `--wait`) |
| `-e, --env KEY=VAL` | Variable de entorno (repetible) |
| `--env-file <path>` | Archivo de variables (default: `.env` si existe) |
| `--env-secret` | Inyecta variables literales en un Secret efímero en lugar de texto plano en el `TestRun` |
| `--env-at-build` | Pasa variables de entorno no secretas a `k6 inspect`/`k6 archive` (con advertencia; §10) |
| `--parallelism <n\|auto>` | Número de pods o `auto` (activa smart con cálculo automático de pods) |
| `--smart` | Activa el cálculo smart; usa `parallelism: auto` si no se especificó otro (`--smart --parallelism 4` calcula VUs para 4 pods) |
| `--no-smart` | Desactiva explícitamente smart cuando está habilitado en config/profile |
| `--scale <factor>` | Multiplica rates/targets/VUs de todos los escenarios (ej. `0.05` para smoke) |
| `--max-duration <dur>` | Acota la duración total de los escenarios del script |
| `--tolerance <x>` | Tolerancia a degradación del SUT (smart) |
| `--iteration-duration <dur\|scn=dur,...>` | Duración de iteración explícita (smart) |
| `--image <img>` | Imagen del runner |
| `--name <name>` | Nombre del run (DNS-1123, ≤ 45 caracteres; default: derivado del script) |
| `--label k=v` | Labels adicionales (repetible) |
| `--tag k=v` | Tags globales de k6 (repetible; se pasan como `--tag k=v` al runner) |
| `--timeout <dur>` | Timeout de `--wait` (default: `totalDuration` + `setup`/`teardown` + margen) |
| `--cleanup <on-success\|always\|never>` | Política de limpieza tras `--wait` (default: `on-success`) |
| `--keep` | Atajo de `--cleanup never` |
| `--stop-on-interrupt` | Ante `SIGINT` (`Ctrl+C`) durante `--wait`, detiene el run en el cluster antes de salir |
| `--dry-run` | Renderiza sin aplicar |
| `--skip-hooks` | Omite hooks |
| `--dir <path>` | Carpeta para selección interactiva si no se pasa script |
| `-- <k6 args>` | Passthrough de argumentos adicionales literales para k6 en el runner |

**`render`**: acepta los flags de despliegue de `run` más `--redact` (oculta valores sensibles en los manifiestos impresos).

**`logs`**: `-f, --follow` (engancha automáticamente pods que se creen después de iniciar el seguimiento), `--tail <n>`, `--since <dur>`, `--pod <name>`, `--type runner|initializer|starter|stopper`, `--runner <n>`, `--container <name>`, `--grep <regex>`, `--timestamps`.

**`ls`**: muestra **todos los runs del namespace por defecto**, con columna `USER` resaltando los propios del usuario actual. Flags: `--mine` (solo runs propios), `--all-namespaces`, `--stage <stage>`, `--label k=v`.

**`status`**: `-w, --watch` (actualización en vivo con Events `Warning` y VUs activos vía `pods/proxy` si RBAC lo permite), `--wide` (columnas extra: nodo, recursos).

**`stop`**: `--force` (borra directamente los Jobs de runners y anota `k6ctl.io/stopped-by`, sin esperar parada ordenada vía API REST; §8.4).

**`rm`**: `--finished`, `--older-than <dur>`, `--all`, `--keep-script`.

### 5.4 Exit codes

| Código | Significado |
|---|---|
| `0` | Éxito |
| `1` | Error de k6ctl / cluster / configuración / infraestructura |
| `2` | Timeout de `--wait` o `startupTimeout` |
| `3` | El plan no cabe en la capacidad disponible (y no se aceptó alternativa) |
| `99` | Thresholds fallidos (convención de k6) |
| `103` | Test detenido vía REST API / `k6ctl stop` (convención de k6) |
| `107` | Excepción en el script (convención de k6) |
| `108` | Script abortado con `test.abort()` (convención de k6) |
| `130` | Interrumpido por `SIGINT` (`Ctrl+C`) |
| `137` / otros | `OOMKilled` (`137`) u otro código de salida del runner que falló |

Con varios runners se informa qué pods fallaron y se propaga el código según la siguiente **jerarquía de prioridad**:

```
error infra/OOM (1 / 137) > script error (107) > aborted (108) > stopped (103) > thresholds (99) > 0
```

---

## 6. Configuración

### 6.1 Formato, ubicación y rutas
- Archivo `k6ctl.yaml` (también se acepta `.yml` / `.json`).
- Se busca desde el directorio actual hacia arriba (como `.git`).
- **Resolución de rutas:** las rutas declaradas dentro de `k6ctl.yaml` (ej. `hooks.*.workingDir`) son relativas al directorio donde reside `k6ctl.yaml`; las rutas pasadas por CLI (`<script>`, `--env-file`, `--dir`, `--config`) son relativas a `cwd`.
- JSON Schema publicado para autocompletado y validación (`$schema`).
- Interpolación de variables de entorno: `${VAR}` y `${VAR:-default}`.

### 6.2 Precedencia y variables `K6CTL_*`

```
flags CLI  >  variables K6CTL_*  >  profiles activos (izq. → der.)  >  config base  >  defaults
```

Variables de entorno soportadas por k6ctl:

| Variable | Equivalente / efecto |
|---|---|
| `K6CTL_CONFIG` | `--config <path>` |
| `K6CTL_CONTEXT` | `--context <ctx>` |
| `K6CTL_NAMESPACE` | `-n, --namespace <ns>` |
| `K6CTL_PROFILE` | `-P, --profile <name[,name...]>` |
| `K6CTL_USER` | Identidad para `k6ctl.io/user` (§7.1) |
| `K6CTL_BINARY` | Ruta o nombre del binario `k6` local (`k6.binary`) |
| `K6CTL_OUTPUT` | `-o, --output <table\|json\|yaml>` |
| `K6CTL_NO_COLOR` | `--no-color` (además de `NO_COLOR`) |
| `K6CTL_YES` | `-y, --yes` |

### 6.3 Ejemplo

```yaml
$schema: https://.../k6ctl.schema.json
namespace: perf
context: my-cluster          # opcional
cleanupPolicy: on-success    # on-success | always | never
envAsSecret: false           # si true, inyecta env literales vía Secret efímero

runner:
  image: grafana/k6:latest
  imagePullPolicy: IfNotPresent
  metadata:
    labels: {}
    annotations: {}
  resources:
    requests: { cpu: 1, memory: 1Gi }
    limits:   { cpu: 1, memory: 2Gi }
  nodeSelector: {}
  tolerations: []
  affinity: {}
  topologySpreadConstraints: []
  priorityClassName: ""
  serviceAccountName: ""
  imagePullSecrets: []
  envFrom: []
  volumes: []
  volumeMounts: []
  securityContext: {}        # opt-in: sysctls (ej. net.ipv4.ip_local_port_range) omitido por defecto por PSA restricted
  containerSecurityContext: {}

initializer: {}              # mismos campos de pod que runner (opcional)
starter: {}                  # mismos campos de pod que runner (opcional)

operator:
  argsMode: auto             # auto | args | arguments
  disableInitializer: false

k6:
  binary: k6                 # binario local (ej. ./xk6-custom)
  summaryMode: full          # full | compact | disabled
  args: []
  quiet: true
  separate: false

env:
  BASE_URL: https://staging.example.com
  API_TOKEN: { secretRef: { name: api-creds, key: token } }
  REGION:    { configMapRef: { name: test-params, key: region } }

script:
  storage: auto              # auto | configmap | pvc | existing-pvc | local
  pvc:
    storageClass: ""         # vacío = default del cluster
    accessMode: ReadWriteOnce
    readOnly: true
    uploaderImage: busybox:1.36
    existingClaim: ""        # requerido solo con storage: existing-pvc

smart:
  enabled: false             # equivalente a --smart por defecto
  iterationDuration: 30s
  safetyFactor: 1.2
  tolerance: 3
  memoryPerVU: 5Mi
  podBaseMemory: 128Mi
  maxVUsPerPod: 500
  cpuTarget: 0.8
  sizeResources: false       # si true, smart propone requests/limits por pod
  qos: burstable             # burstable | guaranteed
  capacityCheck: auto        # auto | strict | warn | off
  ignoreWarnings: []         # códigos de avisos de §9.9 a silenciar
  confirm: true              # pedir confirmación antes de aplicar el plan

cluster:
  autoscaling: false         # si true, la falta de capacidad inmediata en nodos degrada a aviso en modo auto

hooks:
  preRun:
    - { name: build, command: npm run build, workingDir: ., timeout: 120s }
  postRun:
    - { name: notify, command: ./notify.sh, workingDir: ./scripts, continueOnError: true }

output:
  prometheus:                # opcional; solo configura el output de k6
    serverUrl: http://prometheus/api/v1/write
    trendStats: [avg, "p(95)", "p(99)", min, max]
  dashboardUrlTemplate: ""   # variables: {{name}}, {{namespace}}, {{script}}, {{startMs}}, {{endMs}}

patch: {}                    # merge-patch crudo sobre el TestRun (escape hatch)

profiles:
  smoke:
    smart: { enabled: true }
    runner: { resources: { requests: { cpu: 250m, memory: 256Mi } } }
  staging:
    env: { BASE_URL: https://staging.example.com }
  preprod:
    namespace: perf-preprod
    env: { BASE_URL: https://preprod.example.com }
```

### 6.4 Profiles componibles
- Se pueden componer varios profiles en orden izquierda → derecha mediante `-P preprod,smoke`, repitiendo el flag (`-P preprod -P smoke`) o vía `K6CTL_PROFILE=preprod,smoke`.
- **Reglas de merge:**
  - **Mapas / objetos:** deep merge por clave (solo se sobrescriben las claves presentes).
  - **Arrays:** reemplazo completo por el profile posterior (sin concatenación implícita).
  - **`null`:** elimina la clave heredada de la configuración base o de un profile previo.
- Casos de uso: combinar ambiente objetivo (`staging`, `preprod`) con perfil de carga (`smoke`, `soak`, `stress`) sin duplicar bloques.

---

## 7. Estado y recursos

### 7.1 Labels y anotaciones en todos los recursos creados

Los labels de k6ctl se aplican tanto a `TestRun.metadata.labels` como a `spec.{runner,initializer,starter}.metadata.labels`, así como a los recursos asociados (ConfigMap, PVC, Secret efímero y pod uploader).

| Label | Valor |
|---|---|
| `app.kubernetes.io/managed-by` | `k6ctl` |
| `k6ctl.io/run` | nombre del run (DNS-1123, ≤ 45 caracteres) |
| `k6ctl.io/script` | nombre del script (sanitizado) |
| `k6ctl.io/script-hash` | `code-hash` corto determinista del archive |
| `k6ctl.io/user` | usuario sanitizado a label K8s válido |
| `k6ctl.io/profile` | profile(s) usado(s) (sanitizado, si aplica) |

- **Resolución y sanitización de `k6ctl.io/user`:** se obtiene por orden de precedencia desde `K6CTL_USER` > `GITHUB_ACTOR` / `GITLAB_USER_LOGIN` > `git config user.email` / `git config user.name` > `$USER`, y se normaliza a un valor de label K8s válido (`[a-z0-9]([-a-z0-9_.]*[a-z0-9])?`, ≤ 63 caracteres).
- **Hash determinista del script:** calculado sobre el contenido normalizado del archive (ignorando timestamps del `.tar`, orden de entradas y rutas locales absolutas), diferenciando dos hashes:
  - **`code-hash`** (etiquetado en `k6ctl.io/script-hash`): hash del código fuente y dependencias del script; invalida calibraciones cuando cambia la lógica.
  - **`options-hash`** (anotado en `k6ctl.io/options-hash`): hash de las `options` resueltas; registra cambios de carga/escenarios sin invalidar la calibración del código.
- **Anotaciones** (sin límite de 63 caracteres): ruta completa del script, `k6ctl.io/options-hash`, versión de k6ctl, resumen del plan smart y `k6ctl.io/stopped-by` (cuando el run fue detenido manualmente).

### 7.2 OwnerReferences
- El ConfigMap/PVC del script (y el Secret efímero si `envAsSecret: true` / `--env-secret`) se crean primero, luego el `TestRun`, y se aplica un patch con `ownerReferences` apuntando al `TestRun`.
- Borrar el `TestRun` elimina los recursos hijos vía garbage collector de Kubernetes.
- En `k6ctl rm --keep-script`: k6ctl remueve primero el `ownerReference` del ConfigMap/PVC del script antes de borrar el `TestRun`, evitando su recolección por GC.

### 7.3 Sin archivo local de estado
- "El último run" para comandos sin `[run]` = el `TestRun` más reciente con `k6ctl.io/user=<yo>` en el namespace.
- `k6ctl ls` lista todos los runs del namespace por defecto (resaltando los propios); `--mine` filtra al usuario actual.
- `.k6ctl-last-run.json` desaparece por completo.

### 7.4 Limpieza garantizada
- Recursos temporales (pod `archive-uploader-*`, archives locales `.tar`) se limpian siempre en `try/finally`.
- `rm --all` elimina todo lo etiquetado como `app.kubernetes.io/managed-by=k6ctl` en el namespace (con confirmación).

---

## 8. Ciclo de vida de un run

### 8.1 Fuentes para detectar el final y el resultado

| Señal | Uso |
|---|---|
| `TestRun.status.stage` (`initialization → initialized → created → started → stopped → finished \| error`) | Detectar transiciones y el final mediante watch con reconexión automática (`resourceVersion` + re-list en `410 Gone`) |
| Exit code de cada runner (`containerStatuses[].state.terminated.exitCode`, con fallback al estado de los `Jobs` si los pods ya fueron GC'd) | Resultado real: `0`, `99`, `103`, `107`, `108`, `137`, ... |
| Estado y eventos de pods | Fallos tempranos: `FailedScheduling`, `ImagePullBackOff`, `OOMKilled` |
| `GET /v1/status` vía `pods/proxy` (puerto `6565`) | VUs activos en vivo durante `wait` y `status -w` (cuando el RBAC lo permite) |
| `k6 inspect --execution-requirements` → `totalDuration` (+ `setupTimeout` / `teardownTimeout`) | Timeout automático de `--wait`, separado de `startupTimeout` |

- **Importante sobre `stage=finished`:** en `k6-operator`, `TestRun.status.stage == finished` **no implica éxito** (ocurre incluso si los runners salieron con `99` por thresholds o `103` por detención). k6ctl siempre evalúa los exit codes reales de los pods (con fallback a `Jobs` si los pods ya fueron eliminados por GC).
- **`startupTimeout` independiente:** fase acotada previa a `started` (`initialization` → `created` y scheduling de pods) para detectar rápidamente fallos de `initializer`, `starter`, scheduling o nombres atascados sin esperar `totalDuration`.

### 8.2 Comportamiento de `--wait` y orden de finalización

1. Watch del `TestRun` y sus pods (con reconexión automática y `startupTimeout`).
2. Muestra el progreso en vivo: stage, pods listos, VUs activos (vía `pods/proxy` si está permitido), tiempo transcurrido / total estimado y alertas ante fallos tempranos.
3. Con `--wait`, k6ctl no usa `cleanup: post` del operator para garantizar la lectura de exit codes y logs antes de cualquier borrado.
4. **Orden exacto de finalización:**
   1. **Lectura de datos:** leer exit codes de los runners (fallback a Jobs si fueron GC'd), extraer líneas `K6CTL_SUMMARY` de los logs y recopilar muestras de `metrics-server` (si está disponible).
   2. **Hooks `postRun`:** ejecutar `postRun` con `K6CTL_SUMMARY_FILE` y variables de contexto mientras los recursos del run siguen vivos en el cluster.
   3. **Limpieza según `cleanupPolicy` (en bloque `finally`):**
      - `on-success` (default): elimina el `TestRun` (y recursos hijos vía `ownerReferences`) solo si el exit code final es `0`; si falló (`≠ 0`), conserva los recursos e imprime `k6ctl logs <run>` para facilitar la depuración.
      - `always`: elimina siempre al terminar.
      - `never` (o `--keep`): conserva los recursos.
   4. **Resumen y salida:** imprime el resumen final (§8.3) y termina con el exit code prioritario (§5.4).

`k6ctl wait [run]` permite engancharse a un run ya lanzado desde otra terminal o pipeline de CI.

### 8.3 Resumen final

```
✔ checkout-a1b2  finished en 12m41s
  Runners: 6/6 OK
  Thresholds: ✔ (todos los runners)
  Dashboard: https://grafana/...   (si dashboardUrlTemplate está configurado)
  Eficiencia: ver §9.8
```

Aviso: cada runner evalúa los thresholds de forma independiente. El resumen lo deja explícito.

### 8.4 Detención (`stop` y `Ctrl+C`)

- **Detención ordenada (`k6ctl stop [run]`):**
  - Envía `PATCH /v1/status` (`stopped: true`) al puerto `6565` de cada pod runner a través de Kubernetes `pods/proxy`.
  - Los runners finalizan con exit code `103`, ejecutando `teardown()` y `handleSummary()` para conservar el resumen y métricas.
  - Anota el `TestRun` con `k6ctl.io/stopped-by: <user>`.
- **Detención forzada (`k6ctl stop [run] --force`) y fallback:**
  - Si se pasa `--force`, o si `pods/proxy` no está permitido por RBAC / no responde, k6ctl elimina directamente los `Jobs` de los runners asociados y anota `k6ctl.io/stopped-by: <user>`. No garantiza `teardown()` ni `handleSummary()`.
- **Comportamiento de `Ctrl+C` (`SIGINT`) durante `--wait` / `wait`:**
  - **En TTY interactivo:** sin `--stop-on-interrupt`, desconecta el cliente dejando el run activo en el cluster e imprime cómo reengancharse (`k6ctl wait <run>`) o detenerlo (`k6ctl stop <run>`), saliendo con `130`. Con `--stop-on-interrupt`, dispara `stop` ordenado antes de salir con `130`. Una segunda pulsación de `Ctrl+C` aborta inmediatamente con `130`.
  - **Sin TTY (CI):** con `--stop-on-interrupt`, ejecuta `stop` ordenado (con timeout breve y fallback `--force`) y sale con `130`; sin el flag, desconecta limpiamente con `130` sin modificar el run.

---

## 9. Smart v2

### 9.1 Objetivo
Que el usuario **declare la carga (rate)** y k6ctl calcule `preAllocatedVUs`, `maxVUs`, `parallelism` y, opcionalmente, los recursos por pod. El objetivo es acercarse al modelo abierto de Gatling sin que el usuario tenga que razonar en VUs.

### 9.2 Modelo
Ley de Little: `VUs = TPS × duración de iteración`.

En k6, `maxVUs` es el **techo de concurrencia**: si se alcanza, k6 descarta iteraciones (`dropped_iterations`) y el modelo deja de ser abierto. Smart expresa ese techo como **tolerancia a la degradación del SUT**:

```
preAllocatedVUs = ceil(TPS_pico × max(D_avg, D_p50) × safetyFactor)            # estado estable
maxVUs          = max(preAllocatedVUs, ceil(TPS_pico × D_p95 × tolerance))     # absorbe degradación
techoTeórico    = TPS_pico × timeoutHTTP × requestsPorIteración                # solo informativo
```

- Usar `max(D_avg, D_p50)` protege ante distribuciones con cola larga donde la media supera a la mediana; `max(preAllocatedVUs, ...)` asegura que `maxVUs ≥ preAllocatedVUs` siempre.
- `tolerance = 3` → si el SUT se vuelve 3 veces más lento, se sigue inyectando el rate objetivo; más allá, k6 descarta iteraciones y se informa.
- **Modo estimado (sin mediciones):** `D` es un valor pesimista configurado (`smart.iterationDuration`), por lo que no se aplica tolerancia adicional:
  ```
  maxVUs          = ceil(TPS_pico × D × safetyFactor)
  preAllocatedVUs = max(1, ceil(maxVUs / tolerance))
  ```
- **Recursos y QoS (`smart.qos`):**
  - `burstable` (default): `preAllocatedVUs` se inicializan al arrancar → memoria en `requests`; `maxVUs` → memoria en `limits`. Se emite aviso si el ratio `limit / request > 2x` (mayor riesgo de eviction/OOM bajo presión del nodo).
  - `guaranteed`: fija `requests = limits` tanto en CPU como en memoria (dimensionada para `maxVUs`), evitando throttling de CPU y evictions a cambio de mayor reserva.

### 9.3 Niveles de precisión (origen de la duración de iteración)

| Nivel | Fuente | Requiere |
|---|---|---|
| Explícito | `--iteration-duration` (global o por escenario) | Nada |
| Calibrado | `k6ctl calibrate` asociado a `(code-hash, context/namespace, profile)` | Solo el operator |
| Aprendido | Historial de ejecuciones reales de la misma clave | Solo el operator |
| Estimado | `smart.iterationDuration` (default 30s, pesimista) | Nada |

Orden de prioridad: explícito > calibrado reciente > aprendido > estimado. El plan siempre indica la fuente usada.

### 9.4 Soporte de executors

| Executor | VUs requeridos |
|---|---|
| `constant-arrival-rate` | Modelo §9.2 con `rate/timeUnit` |
| `ramping-arrival-rate` | Modelo §9.2 por etapa; pico = máximo de los targets y `startRate` |
| `constant-vus` | `vus` |
| `ramping-vus` | `max(startVUs, targets)` |
| `per-vu-iterations` | `vus` |
| `shared-iterations` | `vus` |
| `externally-controlled` | `maxVUs` |

Solo los executors de arrival-rate se **modifican**; el resto se **contabiliza** para el cálculo de pods y recursos. Los scripts sin `options.scenarios` se normalizan internamente bajo el escenario `default`.

### 9.5 Línea de tiempo
- Cada escenario ocupa la ventana `[startTime, startTime + duración + gracefulStop (+ gracefulRampDown)]`, considerando el `gracefulStop` configurado o el default de k6 (`30s`).
- El pico de VUs concurrentes es el máximo, en el tiempo, de la suma de VUs de los escenarios activos. Ese pico define los pods, no la suma total.
- Para el timeout automático de `--wait`, se suman además `setupTimeout` y `teardownTimeout` (defaults de k6 si el script define `setup()`/`teardown()`) más un margen operativo.
- Scripts sin `options.scenarios` (solo `vus`/`duration`/`stages` en raíz) se normalizan como escenario `default` antes de construir la línea de tiempo.
- Validación cruzada con `maxVUs` y `totalDuration` de `k6 inspect --execution-requirements`.

### 9.6 Distribución en pods
1. `parallelism = max(1, ceil(picoVUs / maxVUsPerPod))` cuando `parallelism: auto` (si el usuario fijó `--smart --parallelism N`, se respeta `N`), ajustado por capacidad (§9.7).
2. Se redondean `maxVUs` y `preAllocatedVUs` de cada escenario a un múltiplo de `parallelism`, para que cada segmento de ejecución reciba una parte pareja (el operator reparte por execution segments).
3. Cada pod recibe al menos 1 VU preasignado por escenario de arrival-rate.
4. Con `smart.sizeResources: true`:
   - En `smart.qos: burstable`:
     - `memoria.requests = podBaseMemory + (preAllocatedVUs/pods) × memoryPerVU`
     - `memoria.limits   = podBaseMemory + (maxVUs/pods) × memoryPerVU`
     - Aviso si `memoria.limits / memoria.requests > 2x`.
   - En `smart.qos: guaranteed`:
     - `memoria.requests = memoria.limits = podBaseMemory + (maxVUs/pods) × memoryPerVU`
     - `cpu.requests = cpu.limits`.
   - CPU: desde la calibración (CPU por iteración/s), apuntando a `cpuTarget`; sin calibración se respeta `runner.resources` de la config.
   - Aviso si hay límites de CPU < requests efectivos o si el throttling puede inflar las latencias.

### 9.7 Capacidad del cluster (con alternativas)

| Paso | Fuente | Si no está disponible |
|---|---|---|
| 1 | Nodos elegibles (según `nodeSelector`/`tolerations`/`affinity` del runner): `allocatable.{cpu,memory,pods}` − requests actuales; descarta nodos `unschedulable` o con taints `NoSchedule`/`NoExecute` no tolerados; bin packing de los pods del plan; `separate` ⇒ pods ≤ nodos | Paso 2 |
| 2 | `ResourceQuota` y `LimitRange` del namespace | Paso 3 |
| 3 | Post-despliegue: eventos `FailedScheduling` durante `startupTimeout` → abortar con un diagnóstico claro | — |

- Permisos verificados con `SelfSubjectAccessReview`: lectura de `nodes` y **`list pods -A`** (necesario para descontar los requests reales ya agendados en cada nodo). Si falta alguno, degrada automáticamente al Paso 2.
- **`cluster.autoscaling: true`:** indica que el cluster escala nodos automáticamente; en `smart.capacityCheck: auto`, exceder la capacidad inmediata de nodos se reporta como aviso informativo (manteniendo igualmente la comprobación de cuota del namespace y límites máximos por nodo).
- **`smart.capacityCheck`:**
  - `auto` (default): bloquea con exit `3` y propone alternativas si no cabe, salvo nodos con `cluster.autoscaling: true` (aviso).
  - `strict`: exige que quepa en la capacidad actual aunque haya autoscaling.
  - `warn`: solo advierte y permite continuar.
  - `off`: omite la validación previa.
- Además: aviso si hay otros `TestRuns` activos en el namespace (con su usuario), ya que compiten por recursos y contaminan el SUT.

Si el plan no cabe, se proponen alternativas en vez de desplegar:

```
✖ El plan requiere 12 pods × 2 CPU; hay capacidad para 9.
  Opciones:
   a) --tolerance 2  → 9 pods
   b) pods de 3 CPU  → 8 pods
   c) hay 1 TestRun activo (usuario: jperez) usando 6 CPU
```

### 9.8 Medición: `handleSummary`, `calibrate`, eficiencia e historial

**Fuente de métricas: el propio k6** (sin depender de Prometheus ni de otros backends).

- k6ctl genera un **script envoltorio** dentro del archive (validado empíricamente con `k6 v2.3.0` y `k6-operator v1.1.0`):
  - Detecta los exports reales del script original y reexporta solo los existentes (`default` si existe, funciones `exec` nombradas, `setup`, `teardown`), dando soporte completo a scripts **sin `export default`**.
  - Inyecta **thresholds sintéticos** no bloqueantes por escenario sobre `iteration_duration`, `iterations` y `dropped_iterations`, y asegura `p(99)` en `summaryTrendStats` para que k6 exponga sub-métricas desglosadas por escenario en `handleSummary`.
  - En `handleSummary(data)`: extrae las métricas reales por escenario, **elimina los thresholds sintéticos de `data` antes de invocar el `handleSummary` del usuario** (sin alterar su salida ni provocar exit `99`), y emite una línea JSON compacta `K6CTL_SUMMARY {...}` (< 4 KB para evitar truncado/división de líneas en logs de contenedores).
  - **Soporte transparente de `--summary-mode=disabled`:** cuando está activo, se omite el resumen textual estándar de k6 y se emite únicamente la línea `K6CTL_SUMMARY`.
  - En `calibrate`, sustituye `options.scenarios` por escenarios de calibración y retira `thresholds` y `--out prometheus`.
- **Agregación distribuida explícita** (leyendo `K6CTL_SUMMARY` de todos los runners):
  - Contadores (`iterations`, `dropped_iterations`, `vus_max`): suma exacta entre runners.
  - Latencias (`iteration_duration`): media ponderada por iteraciones y percentiles (`p50`/`p95`/`p99`) de forma conservadora (máximo / peor runner), indicándolo en la salida.
  - VUs: dado que k6 no etiqueta la métrica `vus` por `scenario`, k6ctl reporta el **pico real global de VUs** junto con los **VUs estimados por escenario** (calculados vía Ley de Little con las iteraciones y duración medidas de cada escenario).
- Si `metrics-server` está disponible: CPU y memoria de los pods → memoria por VU y CPU por iteración/s.

**`k6ctl calibrate <script>`**
- Soporta scripts **multi-escenario** de arrival-rate (escala todos los escenarios arrival-rate al rate bajo; por defecto 5% del objetivo, configurable con `--rate`/`--fraction`).
- 1 pod, duración por defecto **`60s`** (mínimo recomendado **`45s`** para capturar múltiples intervalos de scrape de `metrics-server`).
- Retira automáticamente `thresholds` y outputs externos como `--out prometheus`.
- Advierte si algún escenario recopila **`< 30` muestras** (estadísticamente insuficiente para p95).
- Pide confirmación (golpea al SUT). Guarda el resultado en el historial; se invalida si cambia el `code-hash` o tras N días.
- Advertencia conocida: la latencia con poca carga es optimista; por eso existe la tolerancia.

**Reporte de eficiencia** (al final de un `run --wait`):

```
Eficiencia del generador de carga
  Global    VUs pico real 980 / 2 250 maxVUs (44%)
  browse    maxVUs 1620 · VUs est. ~410 (25%) · dropped 0
  checkout  maxVUs  630 · VUs est. ~598 (95%) ⚠ cerca del techo
  Pods: CPU pico 38%, memoria pico 52%  → sobredimensionados   (si hay metrics-server)
Recomendación: browse maxVUs 700, checkout tolerancia 4
(guardado en el historial; el próximo run --smart lo usará)
```

**Diagnóstico al finalizar** (sin Prometheus): combinar `dropped_iterations`, la duración de iteración frente a la calibración, los `OOMKilled` y, si hay, la CPU de los pods:
- La duración sube y la CPU de los pods está baja → degradación del SUT (resultado válido).
- La CPU de los pods llega al tope u ocurren OOM → cuello de botella en el generador (resultado no confiable).

**Historial:**
- Almacenado localmente en `~/.k6ctl/history/` indexado por clave compuesta **`(code-hash, context/namespace, profile)`**, evitando mezclar mediciones de entornos distintos aunque el código sea idéntico.
- Gestionable mediante `k6ctl history [ls|show|rm|export|import]` para listar, inspeccionar, limpiar o compartir calibraciones/historial en equipo vía JSON.

**Detección de errores en logs** durante `--wait`:
- `Insufficient VUs, reached N active VUs` → `maxVUs` insuficiente.
- `too many open files` / `cannot assign requested address` → límite de sockets/puertos.

### 9.9 Avisos sobre el script (desde `k6 inspect`)
Cada aviso tiene un código identificador que puede silenciarse en configuración vía `smart.ignoreWarnings: [...]`:
- `discardResponseBodies` desactivado → mayor memoria por VU.
- `url` en `systemTags` sin agrupar las URL (tag `name`), **solo cuando hay un output externo configurado** (ej. Prometheus) → alta cardinalidad de métricas.
- Thresholds de tipo `count`/`rate` absolutos con `parallelism > 1` → se evalúan por pod.
- `setup()` / `teardown()` definidos con `parallelism > 1` → en `k6-operator`, cada runner los ejecuta de forma independiente.
- `abortOnFail: true` en thresholds con `parallelism > 1` → solo aborta el runner que incumple, generando carga asimétrica.
- Archivos leídos en fase init (`open(...)`) sin `SharedArray` → memoria duplicada por cada VU.
- `noConnectionReuse: true` con TPS alto → riesgo de agotar puertos.
- Escenarios de arrival-rate sin `maxVUs` razonable o con `preAllocatedVUs: 0` cuando smart está desactivado.

### 9.10 Extras
- **`--scale <factor>`:** multiplica rates, targets y VUs de todos los escenarios. Para valores `> 0` aplica `max(1, round(valor × factor))` para no anular un escenario activo; preserva `0` tal cual (ej. `startRate: 0` o ramp-down a `0`).
- **`--max-duration <dur>`:** acota la duración total de los escenarios del script (útil para smoke tests o validaciones rápidas sin editar código).
- **Script sin VUs (validado en `k6 v2.3.0`):**
  - `preAllocatedVUs: 1`: compatible con `k6 run` local y sobreescrito automáticamente al usar `--smart`.
  - `preAllocatedVUs: 0`: detectado por k6ctl como marcador explícito de **"requiere `--smart`"**; falla con error accionable si se intenta ejecutar sin `--smart`.

### 9.11 Salida de `plan`

```
$ k6ctl plan checkout.js -P preprod

Escenario  executor               TPS pico  iter avg/p95  preAlloc  maxVUs  ventana
browse     ramping-arrival-rate   300/s     1.2s / 1.8s   432       1 620   0s → 12m30s
checkout   constant-arrival-rate   50/s     3.1s / 4.2s   186         630   2m → 12m30s
Fuente: calibración 2026-12-08 (code-hash sin cambios) · tolerancia 3 · QoS burstable

Pico concurrente: 2 250 VUs (618 preasignados)
Runners: 6 pods × 375 VUs → mem 1.2Gi/2Gi (≈3.1 MB/VU calibrado)
Capacidad: nodos elegibles ✔ · cuota ✔
Avisos:
  ⚠ discardResponseBodies no está activo
  ⚠ threshold 'http_reqs: count>10000' se evalúa por pod (6 pods)
  ⚠ 1 TestRun activo en el namespace (usuario: jperez)
```

`run --smart` muestra el mismo plan y pide confirmación (salvo `--yes` o `smart.confirm: false`).

---

## 10. Variables de entorno y secretos
- Las variables **no** se pasan a `k6 archive`/`k6 inspect` salvo que sean necesarias para resolver `options` (flag `--env-at-build` explícito con advertencia). Se inyectan solo como env del runner en tiempo de ejecución.
- **Saneado en `--env-at-build`:** k6ctl limpia `metadata.json -> env` al reempaquetar el archive para no filtrar variables en el ConfigMap/PVC, y **nunca** incluye variables procedentes de `secretRef`.
- **Inyección mediante Secret efímero (`envAsSecret: true` / `--env-secret`):** crea un `Secret` efímero con `ownerReference` apuntando al `TestRun` y lo monta vía `envFrom`, evitando exponer variables literales en el spec del `TestRun`.
- Fuentes: `env` de la config, `--env-file`, `-e`. Precedencia: `-e` > `--env-file` > config.
- Secretos y referencias explícitas: `secretRef` / `configMapRef` (reemplaza a `{{SECRETS.name.key}}`, que se mantiene como compatibilidad en `.env` con aviso de deprecación).
- **Redacción:** los valores de secretos y variables sensibles se redactan en logs `-v` y en `k6ctl render --redact`.
- Validación: nombres válidos de variable; se permiten valores vacíos y UTF-8. Un archivo inválido es un error fatal.

## 11. Scripts grandes
- `script.storage: auto` → usa ConfigMap si el `.tar` pesa menos de **~700 KB** (dejando margen para el +33% de codificación Base64 frente al límite de 1 MiB de etcd) y PVC si lo supera.
- Modos soportados: `auto | configmap | pvc | existing-pvc | local`.
  - `existing-pvc`: reutiliza un PVC existente (`script.pvc.existingClaim`) sin crear pod uploader.
  - `local`: usa un script empaquetado dentro de la propia imagen del runner.
- PVC con `storageClass`, `accessMode` y `script.pvc.readOnly: true` (montaje en solo lectura en runners por defecto). Aviso si `ReadWriteOnce` y `parallelism > 1` (los pods pueden caer en nodos distintos).
- Pod `archive-uploader-*`: imagen configurable (`script.pvc.uploaderImage`), hereda `nodeSelector`, `tolerations`, `affinity`, `imagePullSecrets` y `securityContext` del runner, lleva labels propios de k6ctl y se elimina siempre en `try/finally`.
- Futuro (no comprometido): dividir el archive en varios ConfigMaps o descargarlo desde OCI/bucket en un initContainer.

## 12. Hooks
- `preRun` y `postRun` (`postRun` solo con `--wait` o `k6ctl wait`, ejecutado **antes** de limpiar los recursos del run; §8.2).
- `workingDir` configurable por hook (resuelto relativo al directorio de `k6ctl.yaml`; por defecto, ese mismo directorio).
- Ejecución con `spawn` (sin límite de buffer) y salida en vivo con prefijo `[hook:name]`.
- Timeout como duración (`120s`).
- Variables de contexto:

| Variable | Fase |
|---|---|
| `K6CTL_SCRIPT_PATH`, `K6CTL_NAMESPACE`, `K6CTL_PARALLELISM`, `K6CTL_PROFILE`, `K6CTL_HOOK_PHASE` | ambas |
| `K6CTL_RUN_NAME` | postRun |
| `K6CTL_RESULT` (`passed`/`failed`/`stopped`/`error`/`timeout`), `K6CTL_EXIT_CODE`, `K6CTL_DURATION` | postRun |
| `K6CTL_SUMMARY_FILE` (JSON con el resumen agregado) | postRun |

## 13. Implementación interna y distribución
- Mantener TypeScript. Node >= 20.
- Distribución adicional planificada como binario único (`bun build --compile`) para no depender de Node.
- **Compatibilidad automática con el operator (`operator.argsMode: auto`):** detecta el schema del CRD `TestRun` en el cluster para usar `spec.args` (arreglo, preferido) o hacer fallback a `spec.arguments` (string en versiones previas), y para verificar soporte de `spec.initializer.disabled` (`operator.disableInitializer`).
- Logger liviano orientado a CLI (reemplazar `winston`), con spinners/progreso (ej. `listr2` u `ora`) y desvío estricto a `stderr` en `-o json|yaml`.
- Prompts con `@inquirer/prompts` (búsqueda difusa), invocados exclusivamente cuando existe TTY.
- Manejo central de errores: los comandos lanzan errores tipados y un único punto decide el mensaje y el exit code (sin `process.exit` dentro de los comandos).
- Procesos externos con `spawn`/`execFile` y argumentos como arreglo (sin shell).
- Un único builder de manifiestos con estrategias de almacenamiento (`configmap`, `pvc`, `existing-pvc`, `local`).
- Arquitectura sugerida:

```
src/
  cli/            definición de comandos, flags y completion
  core/
    config/       carga, schema, profiles componibles, precedencia, migrate-config
    runs/         ciclo de vida, labels, wait, stop, resumen
    smart/        modelo, timeline, sizing, capacidad, calibración, historial
    script/       archive, inspect, envoltorio, hash determinista
    k8s/          cliente, capacidades, watch con reconexión, pods/proxy
  ui/             tablas, progreso, formatos de salida
```

- Tests: unit tests para todo `core/smart` y `core/config` (funciones puras), tests de integración contra kind/k3d en CI.

---

## 14. Fases

**v2.0.0** entrega las **Fases 1–4 completas** junto con la base de la **Fase 5** (profiles componibles, script sin VUs y `history export/import`).

| Fase | Contenido | Requisitos del cluster |
|---|---|---|
| **1 · Núcleo** | Bugs B1–B16; nueva CLI, flags, aliases (`list`/`delete`) y `completion`; config YAML + schema + precedencia + `K6CTL_*` + profiles componibles; `init`, `doctor` (capacidades y versión de `k6`), `migrate-config`; labels propagados + `ownerReferences`; `ls`/`status`/`rm`; `--dry-run`/`render --redact`; env y secretos (`--env-secret`, saneado `--env-at-build`); smart: todos los executors, línea de tiempo (`gracefulStop`, `default`), modelo Ley de Little corregido, redondeo por segmento, `plan`, avisos del script (`ignoreWarnings`), `--scale`, `--max-duration`, script sin VUs | Solo el operator |
| **2 · Ciclo de vida** | `--wait`/`wait`, watch con reconexión (`410 Gone`) y `startupTimeout`, VUs en vivo vía `pods/proxy`, exit codes con prioridad (incl. `103`/`130`), orden exacto de finalización y `cleanupPolicy`, resumen final, `stop` (REST API + `--force`) y `Ctrl+C`/`--stop-on-interrupt`, `logs -f` dinámico + `--grep` + `--type stopper`, `status -w`, detección de fallos tempranos, `postRun` con `workingDir` | Solo el operator (`pods/proxy` opcional) |
| **3 · Medición** | Envoltorio `handleSummary` (thresholds sintéticos limpios, `--summary-mode=disabled`, scripts sin `export default`), agregación distribuida explícita, `calibrate` multi-escenario (`60s`), reporte de eficiencia, historial compuesto + `history [ls\|show\|rm\|export\|import]`, detección de errores en logs, diagnóstico al finalizar | Solo el operator (`metrics-server` opcional) |
| **4 · Capacidad** | Verificación RBAC (`nodes` + `list pods -A`), `allocatable.pods`, taints/`unschedulable`, `cluster.autoscaling`, `smart.capacityCheck`, fallback a cuota y eventos; sizing con `smart.qos` (`burstable`/`guaranteed`); alternativas si no cabe; aviso de TestRuns concurrentes | Lectura de nodos/`pods -A` opcional |
| **5 · Post-v2.0.0** | Binario único (`bun build --compile`), evaluación agregada de thresholds en k6ctl, historial compartido en cluster (ConfigMap/OCI), distribución de scripts muy grandes vía OCI/bucket | — |

## 15. Riesgos y preguntas abiertas

### Resueltos empíricamente (validados en `k6 v2.3.0` + `k6-operator v1.1.0`)
1. **`handleSummary` en el operator:** resuelto. El envoltorio funciona con `--quiet` y `--summary-mode=disabled` emitiendo `K6CTL_SUMMARY` (< 4 KB); inyecta thresholds sintéticos por escenario y los limpia antes de invocar el `handleSummary` del usuario.
2. **Escenarios con funciones `exec` y scripts sin `export default`:** resuelto. El envoltorio analiza y reexporta únicamente los símbolos presentes en el script original.
3. **Valores mínimos de VUs para "script sin VUs":** resuelto. `preAllocatedVUs: 1` es compatible con `k6 run` local; `preAllocatedVUs: 0` se detecta como marcador de "requiere `--smart`".
4. **Migración desde v1:** resuelto. Cubierta en Fase 1 con `k6ctl migrate-config`.

### Riesgos y temas abiertos
1. **`bun build --compile` con `@kubernetes/client-node`:** validar empaquetado de dependencias dinámicas, carga de kubeconfig/autenticadores externos y manejo de certificados TLS en binario único (Fase 5).
2. **Memoria por VU sin `metrics-server`:** la heurística puede errar; se corrige progresivamente con OOM observados e historial.
3. **Calibración con poca carga:** latencias optimistas frente a carga real; mitigado con `tolerance` y aprendizaje del historial de runs reales.
4. **Thresholds distribuidos:** cada runner evalúa por separado; evaluar si ofrecer verificación agregada en k6ctl a partir de los resúmenes (Fase 5).
5. **Permisos RBAC mínimos:** mantener documentado el `Role`/`ClusterRole` mínimo por capacidad (básico, `pods/proxy`, lectura de `nodes`/`pods -A`, `metrics-server`) y verificarlo en `k6ctl doctor`.
