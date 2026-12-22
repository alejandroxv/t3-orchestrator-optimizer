# t3-orchestrator-optimizer — referencia completa

> Este documento es la **referencia detallada** (todas las opciones, ficheros, flujos y límites).
> Para empezar, lee el [README](README.es.md) ([en inglés](README.md)): qué es, instalación,
> integración en T3 Code y desinstalación en pocos pasos.
>
> **Requisitos clave:** por ahora solo funciona con los modelos de **Refuseless**, y necesita
> **OpenCode** instalado (T3 Code ejecuta esos modelos a través de su proveedor OpenCode). La
> única excepción es Pi, con su propia extensión y menos funciones.
>
> **Nombres internos.** El proyecto se llamaba `delegar-abliterated` y usaba nombres en español
> para sus ficheros. Ahora los artefactos internos van en inglés (`abliterated-optimizer.js/.json`,
> `delegations.json`, `delegations.mjs`, `session-context.json`, `capabilities.json`,
> `destinations.json`, `delegations-ui.json`, `plans/`); el instalador y los propios loaders
> **migran** automáticamente las instalaciones antiguas (nombres y claves) y aceptan los nombres y
> claves en español durante la transición, así que no pierdes reglas, planes ni ajustes. Se
> mantiene en español lo que es de cara al usuario: la documentación, los textos de la interfaz y
> los prompts de los agentes.

Paquete todo-en-uno para **OpenCode (v2.x, probado en 2.5.1)** y **Pi (v1.9+, probado en
pi-coding-agent 1.10)** que añade los modelos de **Refuseless** y activa el emparejamiento
automático **abliterated → normal**:

- Cuando la sesión principal usa un modelo **abliterated** de Refuseless, solo planifica/coordina
  y delega todas las herramientas de trabajo (`read`, `grep`, `write`, `edit`, `shell`, MCPs...)
  en su modelo normal equivalente.
- Cuando usas **cualquier modelo normal** (como `qwen4-35b` o `deepseek-v4.1-flash-fast`) o
  cualquier otro proveedor, trabaja de forma normal sin bloquear nada.
- Los subagentes nunca se bloquean recursivamente.

> En OpenCode 2.5.1 la herramienta de comandos se llama **`shell`** (no `bash`). El plugin no
> compara nombres por igualdad, así que da igual cómo llegue: `shell`, `bash` o namespaced.

### Por qué se delega a un subagente **sin el contexto completo**

Los modelos **abliterated** («sin censura») de Refuseless son las variantes sin censura de los
modelos normales: cuestan bastante más por token que su gemelo **normal** (censurado, estándar),
que hace el mismo trabajo por una fracción del precio. El optimizador usa esa diferencia en dos
sentidos:

1. **El trabajo caro va al modelo barato.** La sesión principal (abliterated) planifica y
   coordina; las herramientas de trabajo (`read`, `grep`, `write`, `edit`, `shell`, MCPs…) se
   ejecutan en el modelo normal equivalente.
2. **El subagente no arrastra el historial.** El subagente arranca con contexto nuevo: recibe un
   prompt concreto con el contexto mínimo y **no** la conversación completa ni los ficheros ya
   leídos. Ventajas:
   - las salidas caras (contenido de ficheros, salida de comandos, resultados de herramientas)
     quedan **dentro del subagente** y no inflan el contexto del modelo principal, que es el caro
     (≈ 5× a ≈ 70× más por token según el modelo);
   - el contexto del principal se mantiene **pequeño y enfocado** en planificar, coordinar y
     sintetizar → menos tokens pagados al modelo caro en cada turno;
   - se pueden ejecutar **varias vías en paralelo** sin multiplicar el coste del modelo principal;
   - si un subagente se atasca o se niega, solo ese punto se relanza con el modelo abliterated o con
     el plan B de la regla, y el resto sigue en el modelo barato.

En resumen: el subagente recibe instrucciones concretas y contexto mínimo; por eso delegar es
más barato que hacer el trabajo tú mismo con todo el historial en el contexto.

---

## Índice

1. [Qué hace (y qué no)](#que-hace)
2. [Inicio rápido (30 segundos)](#inicio-rapido)
3. [Instalación completa](#instalacion)
   - [Instalación en cualquier PC (paquete portable)](#portable)
   - [Qué escribe en cada sitio](#instalacion)
   - [Pausar o activar al instante](#instalacion)
   - [Actualizar desde v1 o v2](#actualizar)
4. [Modelos: se actualizan solos](#modelos)
   - [¿De dónde saca la clave?](#credenciales)
   - [Alias propios, `.refuseless-models.json` y lista de respaldo](#alias-respaldo)
   - [Refresco automático: la tarea programada](#tarea-programada)
5. [Reglas de delegación](#reglas)
   - [Emparejamiento por defecto (`pares`)](#pares)
   - [Prioridad](#prioridad)
   - [Los tres tipos de regla](#tipos)
   - [`respetarAgentes`](#respetar)
   - [Namespaces de MCP](#mcp)
   - [Delegación externa (Claude vía T3 Code)](#claude)
   - [Elegir destino al empezar el chat](#destino-conversacion)
   - [Conversaciones, cambio en caliente y plan por tareas](#conversaciones)
   - [Respaldo ante un rechazo](#rechazo)
   - [Qué soporta Pi y qué no](#pi)
   - [Depuración](#depuracion)
6. [CLI: referencia completa](#cli)
   - [`delegations.mjs`](#cli-delegaciones)
   - [`install.mjs`](#cli-install)
   - [`package.mjs`](#cli-package)
   - [`refresh-models.mjs`](#cli-refresh)
   - [`build-exe.mjs`](#cli-build)
   - [`coordination.mjs`](#cli-coordination)
7. [Interfaz visual](#ui)
8. [El ejecutable portable (`.exe` / `.vbs`)](#exe)
9. [Coordinación entre agentes](#coordinacion)
10. [Verificación: qué está probado y qué no](#verificacion)
11. [Solución de problemas](#problemas)
12. [Desinstalar](#desinstalar)
13. [¿Y un instalador `.msi`?](#msi)
14. [Estructura del repo](#estructura)
15. [Licencia y estado](#licencia)

---

<a id="que-hace"></a>
## Qué hace (y qué no)

**Hace:**

- Añade a `opencode.json` (OpenCode/T3 Code) y a `models.json` (Pi) el proveedor `refuseless`
  con la lista de modelos leída de su API.
- Instala cuatro subagentes ejecutores (`executor`, `executor-deepseek`, `executor-qwen4`,
  `executor-kimi`) cuyo frontmatter fija el modelo normal de la pareja.
- Instala un plugin (OpenCode) y una extensión (Pi) que bloquean las herramientas de trabajo
  cuando la sesión principal es un modelo abliterated, y la obligan a delegar.
- Instala un CLI (`delegations.mjs`) y una interfaz web local para gestionar reglas por modelo.
- Trae un **selector de destino por conversación** (opcional, `preguntarDestino`): en el primer
  turno pregunta a qué destino delegar (agente local o proveedor de T3 Code) y esa elección manda
  sobre las reglas durante esa sesión.
- Trae un modo **«Planificar antes de ejecutar»** (opcional, `planificarSiempre`): el orquestador
  tiene que proponer un plan y tú eliges el agente de cada tarea antes de que se ejecute nada.
- Programa un refresco de modelos cada 6 horas.

**No hace:**

- No escribe tu clave de API en `opencode.json`: se resuelve en caliente (y, si la guardas con
  `--api-key`, va a `auth.json`/`models.json` y al entorno del usuario, nunca al repo ni al ZIP).
- No modifica tus modelos añadidos a mano en `opencode.json` / `models.json`.
- No bloquea subagentes (ni sus propios ejecutores).
- No envía telemetría: la interfaz es local y no usa CDN.

---

<a id="inicio-rapido"></a>
## Inicio rápido (30 segundos)

Requisitos: **Node.js 18+**. Recomendado **Node 22.5+** (para leer la credencial guardada de
T3 Code/OpenCode hace falta `node:sqlite`; sin eso, usa `REFUSELESS_API_KEY`). En un PC limpio
puedes usar el lanzador del paquete portable (`install.cmd` / `./install.sh`): ver
[Instalación en cualquier PC](#portable).

```bash
# 1) En la carpeta del paquete
node install.mjs

# 2) Reinicia OpenCode / Pi / T3 Code (o pulsa Refresh en Settings → Providers)

# 3) Elige un modelo abliterated como principal y pide trabajo: verás que delega.
```

Si solo quieres ver qué haría, sin escribir nada:

```bash
node install.mjs --dry-run --no-auto
```

---

<a id="portable"></a>
## Instalación en cualquier PC (paquete portable)

El paquete está pensado para **copiarse a otro PC y funcionar sin tocar nada de esta máquina**:
no lleva dependencias de npm, no guarda rutas locales y el instalador crea las carpetas que
falten (`~/.config/opencode`, `auth.json`, ajustes de T3…).

### Requisitos del PC de destino

| Requisito | Detalle |
|---|---|
| **Node.js >= 18** | Recomendado **22.5+** (sin `node:sqlite` no puede leer la credencial que guarda T3 Code/OpenCode; entonces usa `--api-key`). El instalador avisa si la versión es antigua y se niega a seguir por debajo de 18. |
| **OpenCode 2.x** (probado en 2.5.1) | Es el destino por defecto. Si no existe su carpeta, el instalador la crea. |
| **T3 Code** (opcional) | Si está instalado, el instalador prepara el frontend con «Delegaciones», añade el hook de Claude y **registra el MCP `delegaciones`** en `~/.t3/userdata/settings.json` (con copia `.bak-*` y sin pisar otros servidores). |
| **Pi 1.9+** (opcional) | Solo se toca con `--pi` o `--all`. |
| **Clave de Refuseless** | Opcional si T3 Code ya la tiene guardada: el instalador la reutiliza. Si no, pásala con `--api-key` o `--set-key`. |

### Forma rápida: el ZIP portable

1. Genera el paquete en este equipo:

   ```bash
   node package.mjs
   # -> dist/t3-orchestrator-optimizer-3.0.0/  y  dist/t3-orchestrator-optimizer-3.0.0.zip
   ```

   El ZIP se escribe con Node (sin `zip` ni PowerShell), se relee para comprobar CRC y bytes de
   cada entrada, y **no incluye** tests, `dist/`, `docs/`, `.git`, `node_modules`, copias `.bak-*`
   ni datos tuyos (`session-context.json`, `capabilities.json`, `destinations.json`, `auth.json`,
   `delegations-ui.json`).

2. En el otro PC: descomprime el ZIP y haz doble clic (o ejecuta):

   ```bat
   :: Windows
   install.cmd
   install.cmd --api-key TU_CLAVE
   :: macOS / Linux (una vez: chmod +x install.sh)
   ./install.sh --all
   ```

   Los lanzadores comprueban que hay Node (con un error claro si falta), pasan los argumentos que
   les des a `install.mjs` y, en Windows, dejan la ventana abierta al terminar (`pause`).

3. O sin lanzador, como siempre:

   ```bash
   node install.mjs --opencode            # solo OpenCode (lo que hace install.cmd sin argumentos)
   node install.mjs --all                 # OpenCode + Pi
   node install.mjs --api-key TU_CLAVE    # instala y deja la clave guardada
   node install.mjs --set-key TU_CLAVE    # solo verifica y guarda la clave
   node install.mjs --offline             # sin red: usa la lista de modelos de respaldo
   ```

### Qué resuelve el instalador solo (y qué no)

- **Destino**: `--opencode-dir DIR` implica **solo OpenCode** y `--pi-dir DIR` **solo Pi**; si no
  hay ninguna configuración en el equipo, instala **solo OpenCode** (nunca crea `~/.pi/agent` por
  su cuenta; para Pi, `--pi` o `--all`). `OPENCODE_CONFIG_DIR` y `PI_CODING_AGENT_DIR` se respetan
  igual que `~/.config/opencode` y `~/.pi/agent`.
- **`opencode.jsonc`**: si tu config es JSONC (comentarios y comas finales), se parsea y se
  reescribe en el mismo fichero (JSON válido con cabecera) dejando una copia `.bak-*` con los
  comentarios originales. No crea un `opencode.json` paralelo.
- **Clave**: con `--api-key`/`--set-key` se verifica contra `https://api.refuseless.com/v1/models`
  (si la API la rechaza, el instalador aborta) y se guarda en `<config>/auth.json` (OpenCode) y en
  `providers.refuseless.apiKey` de `models.json` (Pi), además de persistirla como
  `REFUSELESS_API_KEY` del usuario (`setx` en Windows; `export` en `~/.bashrc`/`~/.zshrc`/
  `~/.profile` en Unix, sin duplicar líneas). `opencode.json` sigue usando
  `{env:REFUSELESS_API_KEY}`: no se escribe la clave en texto plano ahí. Con `--no-env` no se toca
  el entorno.
- **Hook de Claude y refresco**: usan la ruta absoluta de Node (`process.execPath`), así funcionan
  con nvm/fnm/Node portable. El `refresh.cmd` usa el `node` del PATH si existe y si no la ruta
  guardada.
- **T3 Code**: el MCP `delegaciones` se registra en `$T3CODE_HOME/userdata/settings.json` (o
  `~/.t3`) con `--t3-home DIR` para pruebas/instalaciones portables. `--no-mcp-t3` lo omite y
  `--uninstall` lo quita. El resto de `mcpServers` y del fichero se conserva.
- **Verificación final**: tras instalar, comprueba que están todos los ficheros, ejecuta
  `node --check` sobre los módulos copiados y exige que `capabilities.json` tenga modelos
  `refuseless/*`. Si algo falta, termina con código 1 y lo lista.

**Queda en tu mano** (una sola vez, no se puede automatizar desde fuera):

1. **Reiniciar OpenCode / Pi / T3 Code** (o `Refresh` en T3 → Settings → Providers) para que lean
   el plugin y la clave.
2. En T3 Code, **View → Use Custom Frontend…** y elegir `<config>/t3-frontend` (se deshace con
   View → Restore Bundled Frontend).
3. Si instalas a mano en macOS/Linux, dar permiso al lanzador: `chmod +x install.sh`.
4. Revisar permisos del planificador si Windows pregunta al registrar la tarea de refresco (sin
   administrador se registra en modo `Interactive`).

---

<a id="instalacion"></a>
## Instalación completa

Descomprime el ZIP (o copia la carpeta), abre una terminal dentro y ejecuta:

```bash
node install.mjs
```

Por defecto detecta automáticamente si tienes **OpenCode** (`~/.config/opencode`), **Pi**
(`~/.pi/agent`) o ambos. Si no encuentra ninguno, instala **solo OpenCode**. También puedes elegir:

```bash
node install.mjs --opencode   # solo OpenCode
node install.mjs --pi         # solo Pi
node install.mjs --all        # ambos
```

`--opencode-dir DIR` fija la carpeta de OpenCode e **implica solo OpenCode**; `--pi-dir DIR`
implica **solo Pi** (si das las dos, las dos). `OPENCODE_CONFIG_DIR` y `PI_CODING_AGENT_DIR`
sustituyen a las rutas por defecto sin pasar opciones.

### Qué escribe en cada sitio

**OpenCode** (`~/.config/opencode`, o `--opencode-dir`):

| Ruta | Contenido |
|---|---|
| `opencode.json` | `provider.refuseless` con modelos, `npm`, `options.baseURL` y `options.apiKey = "{env:REFUSELESS_API_KEY}"` |
| `plugins/abliterated-optimizer.js` | el plugin |
| `agents/` (o `agent/` si ya existe) | `executor*.md` |
| `abliterated-optimizer.json` | ajustes del plugin |
| `delegations.json` | reglas (solo se crea si no existe; tus reglas nunca se pisan) |
| `delegations.mjs`, `delegations.cmd` | CLI de reglas |
| `lib/delegations-core.mjs` | núcleo compartido por CLI y UI (reglas, validación, ajustes, catálogo, detección de rechazo) |
| `lib/context.mjs`, `lib/threads.mjs`, `lib/plans.mjs` | estado por sesión, lectura de T3/OpenCode y plan en `.md` |
| `coordination.mjs`, `coordination.cmd`, `COORDINATION.md` | CLI de bloqueos por ruta entre agentes (ver [Coordinación](#coordinacion)) |
| `mcp/delegations-mcp.mjs` | servidor MCP «delegaciones» (plan en cualquier hilo de T3) |
| `hooks/claude-plan-hook.mjs` | hook PreToolUse de Claude Code (planificarSiempre) |
| `t3/frontend-t3.mjs`, `t3/delegations-t3.js` | integración de «Delegaciones» en el frontend de T3 |
| `skills/manage-delegations/SKILL.md` | skill para gestionar la delegación desde el chat |
| `auth.json` | **solo con `--api-key`/`--set-key`**: credencial `refuseless` (nunca va en el ZIP portable) |
| `capabilities.json` | mapa de capacidades de los modelos (se crea también offline) |
| `delegations-ui.mjs`, `ui/server.mjs`, `ui/public/*` | interfaz visual |
| `abliterated-optimizer.version.json` | huella de versión (`version: 3`, fecha, ruta del paquete); la usa `--status` y la migración |
| `plans/<ses>/*.md` + `session-context.json` | **se crean al usar la interfaz** (plan por conversación), no en la instalación |

> **`agent/` o `agents/`: las dos valen.** OpenCode admite las dos carpetas para subagentes.
> El instalador respeta la que ya exista, escribe en las dos si están las dos (para no dejar
> una versión vieja en la que no se actualiza) y solo crea `agents/` cuando no hay ninguna.
> Ver `agent/` en una instalación que viene de v1 **no es un error** ni hay que renombrarla:
> el plugin, la interfaz y el catálogo leen ambas y no duplican agentes si conviven.

**Pi** (`~/.pi/agent`, o `--pi-dir`):

| Ruta | Contenido |
|---|---|
| `models.json` | `providers.refuseless.models`, `baseUrl`, `api`, `apiKey` |
| `extensions/abliterated-optimizer.ts` | la extensión |
| `extensions/subagent/{agents,index}.ts` | tool `subagent` de Pi (se copia del paquete, con backup) |
| `agents/executor*.md` | subagentes |
| `abliterated-optimizer.json` | ajustes de la extensión |
| `abliterated-optimizer.version.json` | huella de versión (la usa `--status` y la migración) |

Si no usas T3 Code y prefieres una variable de entorno (o no quieres guardarla desde el
instalador), el propio instalador puede dejarla puesta:

```bash
node install.mjs --set-key TU_CLAVE    # verifica y la guarda en auth.json/models.json + entorno
```

o a mano:

```powershell
setx REFUSELESS_API_KEY "tu_clave_aqui"    # Windows; abre una terminal nueva después
```
```bash
echo 'export REFUSELESS_API_KEY="tu_clave_aqui"' >> ~/.bashrc   # macOS / Linux
```

### Pausar o activar al instante (sin reiniciar)

Tanto el plugin de OpenCode como la extensión de Pi releen `abliterated-optimizer.json` en caliente:

```bash
node install.mjs --disable   # pausa el bloqueo al instante (sin reiniciar)
node install.mjs --enable    # lo vuelve a activar
node install.mjs --status    # estado, parejas, reglas, versión instalada y último refresco
```

O edita a mano `enabled: false` en:
- OpenCode: `~/.config/opencode/abliterated-optimizer.json`
- Pi: `~/.pi/agent/abliterated-optimizer.json`

<a id="actualizar"></a>
### Actualizar desde v1 o v2

Si ya tenías instalada una versión anterior del paquete, **no hay que desinstalar nada**:
`node install.mjs` (o `--all`) detecta la instalación previa y la sustituye por v3. Para verlo
antes de tocar nada:

```bash
node install.mjs --status     # «versión instalada: 3» o «anterior/desconocida (v1|v2)»
node install.mjs --dry-run    # enseña qué haría, sin escribir
```

**Cómo detecta la versión** (la primera que encaja):

| Tipo | Señales en la carpeta de config |
|---|---|
| `v3` | existe `abliterated-optimizer.version.json` con `version: 3` |
| `v2` | hay `delegations.json`, `delegations-ui.mjs` o `ui/` con contenido (en Pi, `extensions/abliterated-optimizer.ts`), sin huella v3 |
| `v1` | hay `plugins/abliterated-optimizer.js`, `abliterated-optimizer.json` o `agent(s)/executor*.md`, sin lo de v2 ni huella |
| `desconocida` | quedan ficheros del paquete (p. ej. solo `lib/`, `coordination.mjs` o una huella de otra versión) que no encajan arriba |

Con eso imprime un bloque como `Instalación anterior detectada: v2 (12 ficheros). Se va a
sustituir por v3.` y la lista de rutas encontradas.

**Qué se sustituye** (con copia `.bak-<timestamp>` de cada fichero antes de tocarlo): el plugin,
`agent(s)/executor*.md`, `delegations.mjs`/`.cmd`, `delegations-ui.mjs`, `ui/`, `lib/*`,
`coordination.mjs`/`.cmd` + `COORDINATION.md` y la extensión de Pi. La tarea programada sigue
igual y `refresh-models.mjs` se reescribe en `~/.refuseless-models`.

**Qué se conserva tal cual**: `delegations.json` (tus reglas, **byte a byte**), `destinations.json`,
`session-context.json`, `plans/` y `opencode.json`/`models.json` (solo se les añade el
proveedor y los modelos). Nada de eso se sobrescribe.

**Qué se fusiona**: `abliterated-optimizer.json`. Se respeta lo que tengas y solo se añaden las
claves nuevas que falten (`preguntarDestino`, `respaldoRechazo`, `patronesRechazo`,
`respetarAgentes`, `paresPorDefecto`, `subagenteDefecto`, `pares`…), dejando antes un
`.bak-<timestamp>` del original. La lista no está escrita a mano: es **la propia plantilla** del
paquete, así que cualquier clave que se añada a `opencode/abliterated-optimizer.json` (o a
`pi/abliterated-optimizer.json`) se fusiona sola en las instalaciones existentes. Si el fichero
no es JSON válido se avisa y se deja intacto.

**Qué se borra** (restos que v3 ya no usa, también con backup): el `abliterated-optimizer.js`
suelto en la raíz del config (lo dejaba el ZIP de v1), `agent(s)/orchestrator.md` si alguna
variante lo escribió como fichero, y extensiones de Pi copiadas a `plugins/` o `extensions/`
con la extensión equivocada. Además, si v1 añadió el agente primario `orchestrator` y
`default_agent` a `opencode.json`, se retiran (con backup). Los `.bak-*` **nunca** se tocan.
Si no hay restos, lo dice: `sin restos obsoletos de v1/v2 que borrar`.

Al terminar se escribe la huella `abliterated-optimizer.version.json`
(`{ version: 3, instaladoEn, paquete, origen: "install" }`), que `--uninstall` borra.

**Carpetas antiguas del paquete.** Si junto a esta carpeta siguen `delegar-abliterated-v1` y
`delegar-abliterated-v2`, el instalador solo **avisa**. Para borrarlas:

```bash
node install.mjs --clean-packages            # las elimina (nunca la carpeta v3)
node install.mjs --clean-packages --dry-run  # solo las lista
```

Si una carpeta está en uso por un proceso, se avisa y se continúa con las demás.

---

<a id="modelos"></a>
## Modelos: se actualizan solos

La lista de modelos **ya no está escrita a mano**. Se lee de la API de Refuseless
(`/v1/models`) y se aplica a:

- **OpenCode / T3 Code** → `provider.refuseless.models` de `opencode.json`
- **Pi** → `providers.refuseless.models` de `models.json`

Se copian solos: contexto, máximo de salida, razonamiento, visión y niveles de esfuerzo. Los
modelos nuevos que publique Refuseless aparecen sin tocar nada, y los que retire se quitan.

No hay una **cifra fija** de modelos: la lista crece o decrece cuando Refuseless publica o
retira modelos, así que no la compares con un número escrito aquí. El refresco deduplica por
el `id` interno, no por el nombre visible: dos ids parecidos (por ejemplo `kimi-k3.1-pro` y
`kimi-3.1-pro-fast`) son modelos distintos y conviven sin duplicarse.

<a id="credenciales"></a>
### ¿De dónde saca la clave? (las 5 fuentes)

**No se escribe en `opencode.json`** (ahí queda `{env:REFUSELESS_API_KEY}`). Se resuelve en
caliente, en este orden:

1. `--api-key CLAVE` (si lo pasas a mano esa vez)
2. variable de entorno `REFUSELESS_API_KEY`
3. **la credencial que T3 Code / OpenCode ya tienen guardada** (`opencode.db`, tabla
   `credential`, integración `refuseless`; requiere `node:sqlite`, Node 22.5+)
4. `auth.json` de OpenCode
5. `apiKey` literal de `models.json` de Pi (si no es una referencia `$ENV`)

En una instalación normal con T3 Code no hay que configurar nada: el punto 3 ya funciona.
La salida de `--refresh`/`--json` indica de qué fuente salió (`keySource`).

Si el PC no tiene T3 Code (o quieres fijar la clave), `--api-key`/`--set-key` la **verifican**
contra la API y la **dejan guardada** en `auth.json` (OpenCode) y en `models.json` (Pi), además de
persistirla como `REFUSELESS_API_KEY` del usuario (`setx` en Windows; `export` en tu perfil de
shell en macOS/Linux). Así la fuente 2 funciona tras reiniciar sin hacer nada a mano. Una clave
rechazada (HTTP 401/403) aborta la instalación en vez de guardarse. `--no-env` evita tocar el
entorno y `--offline` guarda sin verificar (para instalar sin red).

<a id="alias-respaldo"></a>
### Alias propios, `.refuseless-models.json` y lista de respaldo

- Si tienes un alias propio apuntando a un modelo real (por ejemplo
  `deepseek-v4.1-flash-1017` → `deepseek-v4.1-flash-fast`), **se conserva** y solo se le
  actualizan límites y capacidades. No se duplica la entrada.
- El script anota lo que gestiona en `<config>/.refuseless-models.json`
  (`keys`, `ids`, `updatedAt`, `source`, `removed`). Solo borra lo que añadió él y Refuseless
  ya no sirve; tus alias heredados se respetan.
- Si no hay credencial o no hay red al instalar, usa una **lista de respaldo incluida en el
  paquete** y avisa (`usando la lista de respaldo incluida en el paquete`).

```bash
node install.mjs --refresh   # forzar ahora
node install.mjs --auto      # (re)programar el refresco automático y salir
node install.mjs --no-auto   # instalar sin programar el refresco
node install.mjs --status    # ver si está programado y cuándo fue el último refresco
```

También puedes usar el CLI directamente, sin instalar nada:

```bash
node refresh-models.mjs --opencode      # solo OpenCode / T3 Code
node refresh-models.mjs --pi            # solo Pi
node refresh-models.mjs --dry-run       # ver qué haría
node refresh-models.mjs --json          # salida para scripts
```

Tras un refresco, **reinicia OpenCode / Pi o pulsa Refresh en T3 Code → Settings → Providers**
para que la interfaz lo vea.

<a id="tarea-programada"></a>
### Refresco automático: la tarea programada

Al instalar se programa un refresco **cada 6 horas**:

- **Windows:** tarea programada `Refuseless-Models-Refresh`.
- **Linux/macOS:** línea de `cron` marcada con `# refuseless-models-refresh` (`17 */6 * * *`).

El CLI queda copiado en `~/.refuseless-models/` (con su `lib/` y, en Windows, `refresh.cmd`),
así que la tarea sigue funcionando aunque muevas o borres este paquete.

#### Cómo queda en Windows

Se registra con los cmdlets de PowerShell (`Register-ScheduledTask`), no con `schtasks`, para
que **sí arranque con batería** y se ejecute al volver si el equipo estaba apagado:

| Ajuste | Valor |
|---|---|
| `AllowStartIfOnBatteries` / `DontStopIfGoingOnBatteries` | activos (corre con batería) |
| `StartWhenAvailable` | sí (si el equipo estaba apagado, se ejecuta al volver) |
| `MultipleInstances` | `IgnoreNew` (sin solaparse) |
| `ExecutionTimeLimit` | 1 hora |

Orden de intentos al registrar:

1. **`LogonType S4U`** — corre sin sesión iniciada y sin guardar la contraseña.
   **Requiere privilegios de administrador**; sin ellos Windows responde *"Acceso denegado"*.
2. **`LogonType Interactive`** — necesita tu sesión abierta, pero mantiene los ajustes de
   batería. Se usa automáticamente si S4U falla.
3. **`schtasks`** — último recurso (queda en "solo interactivo" y sin batería); avisa.

Salida real con sesión de administrador:

```
programado: tarea "Refuseless-Models-Refresh" cada 6 h (S4U, corre sin sesión y con batería)
```

#### Comprobarla

```powershell
Get-ScheduledTask -TaskName Refuseless-Models-Refresh |
  Select-Object State, @{n='LogonType';e={$_.Principal.LogonType}}
(Get-ScheduledTask -TaskName Refuseless-Models-Refresh).Settings |
  Select-Object DisallowStartIfOnBatteries, StopIfGoingOnBatteries, StartWhenAvailable
Get-ScheduledTaskInfo -TaskName Refuseless-Models-Refresh |
  Select-Object LastRunTime, LastTaskResult, NextRunTime
```

O, más corto:

```powershell
node install.mjs --status
```

que resume inicio de sesión, batería, estado y último resultado (`0` = OK). Ejemplo real:

```
refresco automático: sí (tarea "Refuseless-Models-Refresh")
  inicio de sesión: S4U (sin sesión iniciada)
  batería:          corre con batería
  estado:           Ready
  último resultado: 0 (OK) · ...
```

En Linux/macOS depende de `cron` y del estado del equipo.

#### Quitarla

```powershell
# Opción 1: el instalador (también borra el CLI copiado en ~/.refuseless-models)
node install.mjs --uninstall

# Opción 2: solo la tarea
Unregister-ScheduledTask -TaskName Refuseless-Models-Refresh -Confirm:$false
# o, si se registró con schtasks:
schtasks /Delete /TN Refuseless-Models-Refresh /F
```

En Linux/macOS: borra la línea con `# refuseless-models-refresh` de `crontab -e`.

---

<a id="reglas"></a>
## Reglas de delegación

`pares` vale para pocos casos. Para tener **muchas reglas**, una por modelo, y con destinos
distintos, el plugin lee además `delegations.json` (en la misma carpeta de configuración):

```json
{
  "version": 1,
  "reglas": [
    { "id": "r-1a2b3c", "modelo": "refuseless/qwen4-35b-abliterated",
      "tipo": "agente", "destino": "executor-qwen4", "habilitada": true },

    { "id": "r-4d5e6f", "modelo": "refuseless/glm-5.3-abliterated",
      "tipo": "modelo", "destino": "refuseless/deepseek-v4.1-flash-fast",
      "habilitada": true, "nota": "GLM abliterated" },

    { "id": "r-7a8b9c", "modelo": "refuseless/deepseek-v4.1-flash-1017-abliterated",
      "tipo": "externo", "destino": "claudeAgent/claude-opus-5-5", "contexto": "brief",
      "fallback": "executor-deepseek", "habilitada": true }
  ]
}
```

Si `delegations.json` no existe o está corrupto, el plugin se comporta **exactamente** como
antes (`pares` + `marca`). Se relee en caliente (mtime), sin reiniciar OpenCode.

<a id="pares"></a>
### Emparejamiento por defecto (`pares`) — por alias **y** por id

| Modelo principal | Subagente asignado | Modelo que ejecuta las tareas |
|---|---|---|
| `refuseless/qwen4-35b-abliterated` | `executor-qwen4` | `refuseless/qwen4-35b` |
| `refuseless/deepseek-v4.1-flash-1017-abliterated` (alias) | `executor-deepseek` | `refuseless/deepseek-v4.1-flash-fast` |
| `refuseless/deepseek-v4.1-flash-abliterated` (**id** del anterior) | `executor-deepseek` | `refuseless/deepseek-v4.1-flash-fast` |
| `refuseless/deepseek-v4.1-flash-abliterated-fast` | `executor-deepseek` | `refuseless/deepseek-v4.1-flash-fast` |
| `refuseless/kimi-k3.1-pro-abliterated` | `executor-kimi` | `refuseless/kimi-k3.1-pro` |
| `refuseless/glm-5.3-abliterated` / `glm-5.3-flash-abliterated` *(u otro con la marca)* | `executor` | `refuseless/deepseek-v4.1-flash-fast` |

**Por qué hay dos entradas para DeepSeek.** `pares` se indexa por el **modelo que informa el
host**, y el host informa del `id` del modelo, no de la clave con la que lo declaras en
`opencode.json`. En la práctica:

- en `opencode.json` el alias es `deepseek-v4.1-flash-1017-abliterated`;
- el host informa del `id` `deepseek-v4.1-flash-abliterated`.

Antes solo existía la entrada por alias, así que el par **no acertaba** y la sesión caía en el
genérico (`subagenteDefecto`). Ahora hay entradas por **alias y por id** en el plugin, en
`opencode/abliterated-optimizer.json`, en `pi/abliterated-optimizer.json` y en esta tabla.
Si añades tus propias parejas, mete las dos formas cuando difieran.

<a id="prioridad"></a>
### Prioridad

**regla exacta del modelo** (sin distinguir mayúsculas) → **`pares`** → **`marca`**.

La regla puede escribirse como `proveedor/modelo` o como el id suelto: el plugin compara contra
ambos. Con una regla activa, cualquier `agent` que pida el modelo se reescribe al destino
(antes solo se tocaban `executor`, `executor-*`, `general` y `explore`; el resto se ignoraba en
silencio).

<a id="tipos"></a>
### Los tres tipos de regla

Los ids internos del fichero son los de siempre (`agente`, `modelo`, `externo`); la interfaz y
el CLI los enseñan con un nombre más claro. `--type` acepta el id o el alias visible.

| id | Nombre visible | `destino` | Qué hace |
|---|---|---|---|
| `agente` | **Usar un perfil** | nombre de subagente (`executor-qwen4`) | El trabajo se delega en ese subagente local. La regla **se aplica siempre**. |
| `modelo` | **Cambiar solo el modelo** | `proveedor/modelo` normal (`refuseless/deepseek-v4.1-flash-fast`) | No cambia el agente: la llamada a `subagent` lleva `model: "proveedor/modelo"`. |
| `externo` | **Salir a otro proveedor** | `proveedor/modelo` o `proveedor/` de otro proveedor (`claudeAgent/claude-opus-5-5`) | La llamada a `subagent` se convierte en `delegate_task` del MCP `t3-code`. |

Alias de `--tipo`: `perfil` = `agente`, `cambiar-modelo` = `modelo`, `proveedor` = `externo`.
Los mensajes de error y `validate` nombran el tipo visible con su id entre paréntesis
(`"Usar un perfil" (agente)`), para que nunca haya que adivinar qué se guardó.

**OpenCode:** los tres funcionan tal cual.
**Pi:** `agente` funciona; `modelo` y `externo` se resuelven en local (ver [Pi](#pi)).

<a id="respetar"></a>
### Excepciones: `respetarAgentes`

Si hay agentes especiales que no quieres pisar, lístalos en `abliterated-optimizer.json`; con una
regla activa se respetan tal cual:

```json
{ "respetarAgentes": ["reviewer", "general-fast"] }
```

Si el agente pedido ya es el destino de la regla, tampoco se toca (no-op). En Pi se aplica la
misma lista.

<a id="mcp"></a>
### Namespaces de MCP (`mcp__servidor__tool`)

En OpenCode 2.5.1 las tools de MCP no llegan con su nombre corto: llegan como
`mcp__<servidor>__<tool>` (por ejemplo `mcp__t3-code-abc__delegate_task`). El plugin nunca
compara nombres por igualdad exacta:

- **`permitidas`** se compara por nombre corto, así que `mcp__x__read` cuenta como `read`.
- Las tools que registra el propio plugin (`proponer_plan`, `marcar_tarea`, `cancelar_plan`) se **unen siempre** a
  `permitidas`: aunque el `abliterated-optimizer.json` sea antiguo y no las liste, el orquestador
  nunca se queda sin poder proponer, marcar ni cancelar su plan.
- Para `delegate_task` se busca en el catálogo (`api.tool.list()`) y se usa **el nombre real**
  (el namespaced) al cambiar de tool; si no se hiciera, el host fallaría con
  *"Tool is not available for this request"*.
- Una llamada manual a `delegate_task` (aunque llegue namespaced) se reconoce y no se bloquea.

<a id="claude"></a>
### Delegación externa (Claude vía T3 Code)

```powershell
node delegations.mjs add --model refuseless/deepseek-v4.1-flash-1017-abliterated `
     --type external --destination claudeAgent/claude-opus-5-5 --context brief --fallback executor-deepseek
```

- `destino` se parte por la **primera** barra: `providerInstanceId` + `model`
  (`claudeAgent/claude-opus-5-5` fija el slug real del manifiesto; `claudeAgent/` usa el modelo
  por defecto del proveedor).
- **Usa el slug real del manifiesto** (`claude-opus-5-5`, `claude-sonnet-5-5`,
  `claude-haiku-5-5`, `claude-fable-5-2`). Los alias cortos legacy (`opus`, `sonnet`, `haiku`,
  `fable`) siguen aceptándose: el plugin los resuelve a su slug con el campo `aliases` del
  manifiesto/caché de T3, pero ya no se listan como entradas propias del catálogo. Con
  `claudeAgent/` (modelo vacío) el plugin **omite** el campo `model` en vez de enviarlo
  vacío, porque `model: ""` es **rechazado**.
- `driverType` se ignora; la clave real del MCP es `driverKind` (opcional).
- `contexto: "brief"` (por defecto) prefija al brief un bloque corto de salvaguardas y lo
  recorta a ~4000 caracteres en frontera de palabra. `delegate_task` no arrastra historial del
  padre, así que el hijo solo ve ese texto.
- `contexto: "completo"` no prefija ni recorta: se manda el prompt tal cual.
- `fallback` es el plan B: si `delegate_task` no está disponible en la petición (MCP `t3-code`
  sin cargar), la llamada a `subagent` se queda como está y se reescribe el agente al del
  fallback; el mensaje de bloqueo también lo menciona.
- Si tú llamas a `delegate_task` a mano, se respeta tu `task` y solo se fuerza el `target`.

**Error transitorio `parent_not_active`.** A veces `delegate_task` responde
`provider_not_...` / `parent_not_active` (*"The calling provider no longer owns an active thread
run"*). No es un fallo de la regla: **reintentar la misma llamada una vez funciona**. El plugin
lo recuerda en el brief delegado y en el mensaje de bloqueo, para que el orquestador no se rinda
a la primera.

<a id="destino-conversacion"></a>
### Elegir destino al empezar el chat

Por defecto mandan **las reglas** (regla del modelo → pareja → marca → `executor`). Si activas el
ajuste **`preguntarDestino`**, en el **primer turno** de cada conversación el plugin pregunta a qué
destino delegar, y esa elección **anula las reglas solo para esa sesión**.

```powershell
# 1) Genera el catálogo de destinos (una vez, y cuando cambies proveedores en T3 Code)
node delegations.mjs destinations --refresh

# 2) Enciéndelo en Ajustes (interfaz) o a mano en abliterated-optimizer.json:
#    { "preguntarDestino": true }
```

**El flujo, en orden:**

1. La sesión principal (modelo abliterated) intenta usar una herramienta de trabajo (`bash`,
   `edit`, MCP…). Se bloquea, como siempre. **También cuenta si la primera acción es delegar**
   (`subagent`/`task`/`delegate_task`): la llamada se detiene antes de ejecutarse.
2. **En esa primera acción relevante —y solo en la primera de la conversación—** el mensaje de
   error pide al modelo que use la herramienta `question` (o `ask_question`) con la pregunta
   «¿A qué destino delego en esta conversación?» y estas opciones numeradas:

   ```
   0. Automático (usar reglas)                        -> id: auto
   1. executor-qwen4 · refuseless/qwen4-35b            -> id: agente:executor-qwen4
   2. claudeAgent · Claude Opus 5.5                    -> id: externo:claudeAgent/claude-opus-5-5
   ```

   Los **locales** son subagentes de OpenCode (salen de `agents/*.md`); los **externos**,
   proveedores de T3 Code, con etiqueta `Proveedor · Modelo`.
3. El modelo devuelve el **id interno tal cual** (`agente:…` / `externo:…`) en `agent` (o el
   nombre del agente a secas). Si ese destino está en el catálogo, se acepta como **override de
   la sesión** y se recuerda durante el resto de la conversación.
4. A partir de ahí **cualquier delegación de esa sesión se reescribe a ese destino**, ignorando
   reglas y parejas. Repetir el mismo destino es un no-op. La opción `0` deja el comportamiento
   normal: siguen mandando las reglas.
5. El override **no se hereda** entre conversaciones: cada sesión pregunta una vez.

**El catálogo (`destinations.json`)** vive en la carpeta de configuración de OpenCode:

```json
{ "version": 1, "actualizado": "2026-12-13T22:29:48.328Z", "fuente": "t3",
  "locales":  [ { "agente": "executor-qwen4", "modelo": "refuseless/qwen4-35b" } ],
  "externos": [ { "providerInstanceId": "claudeAgent", "modelo": "claude-opus-5-5", "etiqueta": "Claude Opus 5.5" } ] }
```

- Se genera desde **`~/.t3/userdata/settings.json`** (`providerInstances` con
  `enabled !== false`; `driver`/`displayName`) y **`~/.t3/userdata/model-manifest.json`**
  (`providers[driver].models[]` con `status: "current"`), más los agentes de `agents/`.
- La variable **`ABLITERATED_OPTIMIZER_T3_DIR`** cambia esa carpeta de T3 (útil para probar o para otra
  instalación).
- **Alias de `claudeAgent`**: el catálogo ya **no** lista `opus`, `sonnet`, `haiku` ni `fable`
  como entradas propias; el id canónico es el slug del manifiesto (`claude-opus-5-5`, …). Las
  referencias legacy que todavía existan en reglas, `session-context.json` o `destinations.json` se
  resuelven en tiempo de ejecución con el campo `aliases` del manifiesto y, como respaldo, de
  `~/.t3/caches/claudeAgent.json`. Así `claudeAgent/opus` y `claudeAgent/fable` siguen
  funcionando, pero siempre se envían a T3 como `claude-opus-5-5` y `claude-fable-5-2`.
- Las entradas con **`"manual": true`** son tuyas: `--refresh` las conserva **siempre** y nunca
  las borra. Si `destinations.json` está corrupto, el refresco **no lo pisa** (sale con código 1).
- Puedes añadir entradas a mano editando el JSON (marca `"manual": true` para que sobrevivan).

**Límites:**

- Solo actúa en la **primera acción relevante** de cada conversación (herramienta de trabajo o
  delegación) y **solo si `preguntarDestino` está encendido**; apagado, el comportamiento es
  exactamente el de siempre.
- Si falta `destinations.json` o está corrupto, el mensaje lo **avisa** y se sigue con las reglas
  (nunca rompe la sesión). Regenera con `node delegations.mjs destinations --refresh`. En una
  **delegación** no se corta la llamada: solo se anota el aviso y la delegación sigue con las
  reglas.
- Un destino externo **debe estar en el catálogo** para poder usarse:
  `node delegations.mjs destinations --check externo:claudeAgent/claude-opus-5-5` (sale 1 si no está) y
  `validate` avisa de las reglas `externo` que apunten fuera del catálogo.
- **Pi no tiene selector**: su API no expone una herramienta de pregunta equivalente a
  `question`/`ask_question` (ver `TODO(api)` en `pi/extensions/abliterated-optimizer.ts`). En Pi
  siguen mandando solo las reglas.
- El override del selector es **por proceso**: si reinicias OpenCode a mitad de conversación, se
  pierde. Para que sobreviva a reinicios, fija el destino desde la pestaña **Conversaciones**
  (se guarda en `session-context.json`; ver [Conversaciones, cambio en caliente y plan por
  tareas](#conversaciones)).

<a id="conversaciones"></a>
### Conversaciones, cambio en caliente y plan por tareas

La pestaña **Conversaciones** de la interfaz lee tus hilos de T3 Code (y el coste/tokens de
OpenCode) y deja dos decisiones por conversación: **a qué destino delega** y **qué plan de
tareas** sigue. El destino se guarda en `session-context.json`; el plan, en ficheros `.md`
reales. El plugin los aplica **desde la siguiente delegación**, sin reiniciar OpenCode.

**Va por pasos**, uno a la vez, para que quepa en el panel de T3:

1. **Conversación**: proyecto y lista de chats (título, modelo, hora, ramas, activa).
2. **Qué hacer**: la **rama** (la principal o un subagente) y cinco acciones: *Plan de tareas*,
   *Añadir una tarea*, *Ejecutar el plan*, *Destino de la sesión* y *Coste y mensajes*. Cada una
   dice su estado (p. ej. «3 tareas · Borrador»).
3. **La acción elegida**. La barra de pasos de arriba deja volver atrás en cualquier momento.

Una tarea nueva se escribe en un formulario con **Cancelar** (o Escape), que no deja rastro. Si
no hay otros cambios pendientes, «Añadir» la guarda al momento. **Ejecutar plan** guarda antes
lo que esté sin guardar. **Descartar cambios** vuelve al plan guardado, y **Cancelar plan**
(otra cosa: el plan entero deja de ejecutarse) solo aparece cuando hay plan.

**El plan son ficheros `.md`.** Una tarea = un fichero editable a mano:

```
<config>/plans/<sesIdCorto>/plan.json        manifiesto (orden, estado y ruta de cada tarea)
<config>/plans/<sesIdCorto>/t01-leer-pdf.md  frontmatter + prompt (el cuerpo ES el prompt)
<config>/plans/<sesIdCorto>/t02-redactar.md
```

```markdown
---
id: t1
titulo: Leer el PDF
sesion: ses_xxx
destino: externo:antigravity/gemini-4-carbon
respaldo: agente:executor-deepseek
estado: pendiente
orden: 1
creada: 2026-12-13T23:40:00.000Z
---

Lee el PDF y extrae las tablas. Al terminar, escribe `tablas.csv`.
```

El **cuerpo del `.md` es la fuente de verdad**: si lo editas a mano, la interfaz y el plugin
leen el fichero, no una copia. `session-context.json` guarda solo el índice (ruta y estado de
cada tarea) para que el hook no recorra la carpeta en cada bloqueo.

**Estados del plan**: `borrador` → `confirmado` → `ejecutando` → `terminado` (o `cancelado`).
Mientras está en **borrador** el plugin **bloquea el trabajo y también `subagent`**: no se
ejecuta nada hasta que lo confirmes. **Editar cualquier tarea de un plan ya confirmado lo
devuelve a borrador** (y borra `confirmadoEn`): el plan no vuelve a correr hasta que lo
confirmes otra vez. Al confirmar, el plugin arranca la sesión solo (llama a
`api.session.prompt({ sessionID, text, resume: true })`, con backoff de 30 s y sin repetir si ya
hay una tarea `en_curso`); en la web verás «al confirmar arranca solo en unos segundos». Si el
arranque falla, el plan guarda el error y la interfaz lo enseña.

No hay un interruptor para saltarse la confirmación: **todo plan nace en borrador** y hay que
confirmarlo (desde la web, con **Confirmar**). Es la garantía de que un plan propuesto por el
modelo no se ejecuta sin que lo revises.

**Tools del plugin** para que el orquestador también pueda llevar el plan:

| Tool | Qué hace |
|---|---|
| `proponer_plan` | Crea `plans/<ses>/tNN-slug.md` y `plan.json` en **borrador**. El usuario lo confirma en la web (o el panel nativo). |
| `marcar_tarea` | Marca `pendiente`, `en_curso`, `hecha` o `cancelada` una tarea (actualiza `.md`, manifiesto e índice). |
| `cancelar_plan` | Cancela el plan de la conversación (o de `sesionID`): queda `cancelado` y el vigía lo ignora. Sirve para descartar un borrador sin depender de la UI. |

**Prioridad del destino.** Con el plan confirmado o en marcha, **el destino de la tarea que toca**
(la primera pendiente; si no queda, la que está en curso) manda en la delegación: el agente que
eliges para cada tarea en Conversaciones se aplica, no solo se sugiere. Si esa tarea está en `auto`,
manda el destino fijado en la conversación, que va **por encima de las reglas, de las parejas y del
selector de `preguntarDestino`**. Si también es `auto`, todo funciona como siempre.

**«Planificar antes de ejecutar» (`planificarSiempre`).** Interruptor en **Ajustes** (apagado por
defecto). Encendido, en las conversaciones que gobiernan las reglas (orquestador abliterated), y
también en **cualquier sesión que no resuelva destino** (otro proveedor, modelo sin regla ni
pareja): el interruptor es del usuario y no depende de las reglas — antes no se aplicaba en esas
sesiones (fallo corregido).

1. Sin plan, el orquestador **no puede trabajar ni delegar**: el bloqueo le pide `proponer_plan`.
   Las tools del plan, las permitidas (`todowrite`, `question`…) y los subagentes pasan siempre.
   **Leer no es trabajar**: `read`, `glob`, `grep`, `list`, `webfetch`, `todowrite`/`todoread`/`todo`
   pasan sin plan, para que pueda inspeccionar el proyecto antes de proponerlo (mismo criterio que
   el hook de Claude). Con un plan en **borrador** sí se bloquean: lo que toca es confirmarlo.
2. El plan queda en **borrador** (ya bloqueado como siempre). En **Conversaciones → Plan** eliges el
   agente de cada tarea y pulsas **«Ejecutar plan»**.
3. Al ejecutarse, cada delegación va al agente de su tarea, en orden.
4. Con el plan **terminado** o **cancelado**, el trabajo nuevo vuelve a pedir un plan nuevo.

Apagado, se delega directamente según la configuración (reglas, parejas y destino de la
conversación) y **un plan en borrador no bloquea**: el orquestador puede trabajar y delegar con
normalidad mientras el plan espera confirmación (el borrador sólo lo frena con el interruptor
encendido). Se puede cambiar en cualquier momento; aplica desde la siguiente llamada.

```jsonc
// abliterated-optimizer.json
{ "planificarSiempre": true }
```

**El plan en el mensaje de bloqueo.** Si la sesión tiene tareas, el bloqueo añade:

> Plan definido por el usuario: 1) Leer el PDF → Claude Opus 5.5; 2) Redactar el resumen → automático
> (las reglas). Ejecuta cada tarea con su destino, en orden.

**Límites, dichos claros:**

- El cambio **aplica desde la siguiente delegación** de esa sesión; la que esté en curso no se
  reescribe a mitad.
- El plan **lo ejecuta el modelo**: el plugin lo mete en el mensaje y arranca la sesión, pero si
  el modelo se salta una tarea, el plugin no la marca como hecha.
- Los datos salen de `~/.t3/userdata/statev2.sqlite` y `~/.local/share/opencode/opencode.db`,
  **abiertas en solo lectura y cerradas en cada consulta**. **T3 tiene que estar escribiendo en
  su base** para que veas cambios.
- La correlación sesión ↔ hilo se hace por `active_provider_thread_id` (`…native-thread:ses_…`);
  cuando el hilo raíz aún no tiene sesión nativa (`pending:run:…`), el `ses_` se busca en
  `orchestration_v2_projection_provider_threads`.
- **Coste medido:** leer el árbol y el estado de una conversación ronda los **~25 ms extremo a
  extremo** (SQLite en solo lectura, sin caché persistente), así que la pestaña se refresca sin
  que se note.
- Sin `session-context.json` ni `plans/`, el plugin se comporta **exactamente** como antes. Un
  fichero corrupto no rompe nada: se avisa y siguen mandando las reglas.
- Si un nodo no tiene sesión de OpenCode asociada, se ve su árbol y su estado, pero no hay coste,
  tokens ni destino que fijar.

**Dentro de T3 Code: cada tarea es un subagente de T3 (`planHilosT3`, encendido por defecto).**
Si la conversación es un hilo de T3, el vigía no crea sesiones hijas de OpenCode: lanza cada tarea
con `delegate_task` **como el propio hilo**. Así:

- la tarea aparece en el panel **Subagents** de T3, como cualquier subagente;
- puede ir a **cualquier proveedor**: `externo:claudeAgent/…`, Codex, Antigravity… directo, y
  `agente:X` / `modelo:…` como un hilo de OpenCode con el modelo del agente (T3 no deja elegir el
  agente de OpenCode, así que se usa su modelo);
- una tarea en `auto` hereda el **destino fijo de la conversación** (antes lo ignoraba y caía a las
  reglas) y, si también es `auto`, las reglas;
- T3 despierta al hilo padre con el resultado de cada subagente.
- Cada `delegate_task` va con `interactionMode: "default"` explícito: si el hilo está en modo Plan
  de T3, los hijos saldrían en solo lectura y T3 rechazaría el trabajo
  (`interaction_mode_escalation_denied`). Los hijos siempre ejecutan.

Cómo funciona por dentro (detalle y pruebas en `docs/t3-thread-research.md`):

- T3 da a cada hilo su servidor MCP `t3-code-<sha256(hilo)[:16]>` con su credencial. El plugin la
  lee con `api.mcp.transform` (sin modificar nada) y sabe cuál es la de cada sesión por su regla de
  permiso `allow t3-code-<hash>_*`.
- `delegate_task` exige que el padre tenga un turno activo o subagentes pendientes
  (`parent_not_active`). Si hace falta, el vigía abre un turno del padre con un aviso («el plugin
  está lanzando las tareas… no delegues») y lanza las tareas dentro de ese turno.
- Cada tarea guarda `sesionHija: "t3:<taskId>"` (`t3:lanzando` mientras sale). El bloqueo
  anti-duplicado y la UI («Ejecutando en el subagente de T3 …») funcionan igual que con las
  sesiones hijas.
- El vigía consulta `task_status` cada 45 s como red de seguridad: `completed` → `hecha`; `failed`,
  `cancelled` o `interrupted` → `error`, con el motivo en `planError`. Las tareas de T3 no caducan por
  el plazo de inactividad: una tarea larga no es una tarea abandonada.
- Un destino que T3 rechaza (`model_unavailable`, `capability_denied`…) deja la tarea en `error` con
  el motivo, para corregirlo en el plan; no se relanza en bucle.
- Fuera de T3 (OpenCode suelto, Pi), o con `planHilosT3: false`, se usan las sesiones hijas de
  abajo. Si la sesión es de T3 pero esta instancia del plugin no tiene su credencial (otra
  carpeta), no lanza nada: lo hará la instancia que sí la tiene.

**En cualquier hilo de T3, no solo los de OpenCode (Claude, Antigravity, Pi…).** El plan ya no
depende de OpenCode. Tres piezas, todas fuera de él:

1. **MCP `delegaciones`** (`mcp/delegations-mcp.mjs`, stdio, sin dependencias). Se registra en T3
   como servidor MCP de usuario y T3 se lo da a **todos** los agentes. El instalador lo hace solo
   cuando detecta T3 (`~/.t3/userdata/settings.json`, o `$T3CODE_HOME`/`--t3-home`), con copia
   `.bak-*` y sin tocar los demás `mcpServers`; `--no-mcp-t3` lo omite y `--uninstall` lo quita.
   Tools: `proponer_plan`, `ver_plan`, `ver_destinos`, `marcar_tarea` y `cancelar_plan`. El hilo
   dueño lo saca de `T3CODE_THREAD_ID`, que T3 pone en el entorno de los agentes y que heredan sus
   MCP (si falta, las tools piden `hilo`). Dentro de OpenCode no ofrece ninguna tool: allí están
   las del plugin. Si la interfaz no está en marcha, la arranca (sin navegador, desvinculada del
   MCP).
2. **Vigía de T3** (`lib/plan-t3.mjs`), dentro del servidor de la interfaz. Los planes de estos
   hilos se guardan con la clave `t3:<threadId>` (carpeta `plans/t3-<id>`); los de OpenCode
   siguen con su `ses_…` y los lleva el plugin, que ignora los `t3:` para no lanzar nada dos
   veces. Al confirmar el plan (panel nativo, interfaz web o API):
   - elige el lote (en paralelo las tareas que no se pisan; en serie con `planParalelo:false`);
   - manda al hilo, con `t3 thread send`, la orden de lanzar cada tarea con `delegate_task`, con
     título (`[plan t1] …`), `target` (el destino elegido) y texto exactos. El texto empieza por
     una marca `[plan-id <carpeta>/<tarea>/r<reintento>]`. Si el hilo espera la respuesta a una
     pregunta o una aprobación, la orden espera: no se cuela como respuesta;
   - sigue los subagentes **en la base de datos de T3** (solo lectura, tabla de subagentes): el
     que lleva la marca, o el título `[plan tN]`, es el de la tarea. `completed` → `hecha`;
     `failed`/`interrupted` → reintento (hasta `planMaxReintentos`) o `error`; `cancelled` →
     `error`. También reconoce los subagentes nativos del proveedor (p. ej. la tool Agent de
     Claude) si llevan la marca. **No depende de que el modelo marque nada.**
   - una tarea sin subagente pasado `planSinActividadMs` vuelve a mandarse o pasa a `error`.
3. **Hook de Claude Code** (`hooks/claude-plan-hook.mjs`, PreToolUse en `~/.claude/settings.json`,
   lo pone el instalador). Con «Planificar antes de ejecutar» (`planificarSiempre`) activo, en un
   hilo de Claude de T3 bloquea las tools de trabajo (editar, shell, Agent, `delegate_task`…) hasta
   que haya un plan confirmado, igual que el plugin en OpenCode. Fuera de T3, con el ajuste
   apagado o en un subagente, no hace nada. Antigravity y Pi no tienen hooks: allí el plan funciona
   pero no se impone.

**Cómo se impone el plan en cada proveedor** (lo mismo, por caminos distintos):

| Proveedor | Quién lo impone | Qué pasa sin plan confirmado |
| --- | --- | --- |
| **OpenCode** (hilo u sesión suelta) | el **plugin** (`execute.before`) | el plugin bloquea el trabajo y delega igual que siempre; puede leer para preparar el plan |
| **Claude en T3** (`claudeAgent`) | **hook PreToolUse** de Claude Code + **modo Plan** de T3 | el hook deniega las tools de trabajo con el aviso del plan; en modo Plan de T3 el agente ya es de solo lectura y el aviso le pide cambiar el hilo a modo normal para ejecutar |
| **Antigravity / Pi** (y cualquier otro) | solo el **MCP `delegaciones`** | el plan existe y el vigía lo lanza, pero **no se impone**: el modelo puede trabajar sin plan (no hay hooks) |

Detalles que importan:

- **Los hijos nunca heredan el modo Plan.** La orden del vigía pide `delegate_task` con
  `interactionMode: "default"` explícito en cada tarea: si el hilo padre está en modo Plan, sin eso
  los subagentes saldrían en solo lectura y T3 rechazaría cualquier escalada
  (`interaction_mode_escalation_denied`).
- **Hilos de T3 en modo Plan sin plan**: el hook no llega a dispararse (el agente ni intenta
  escribir), así que el **vigía** les manda un aviso: que propongan el plan con `proponer_plan` y
  que **avisen al usuario de que el hilo está en modo Plan de T3** y tiene que cambiarlo a modo
  normal para ejecutar. Se manda **una vez por hilo y estado** (registro en
  `plans/avisos-plan.json`), solo con `planificarSiempre` encendido y nunca si el hilo espera una
  respuesta. El modo no se puede cambiar por API sobre un hilo vivo: lo cambia el usuario.
- **Fallo cerrado**: con `planificarSiempre` encendido el vigía no manda ningún lote si el plan no
  está `confirmado`/`ejecutando`, y si `abliterated-optimizer.json` no se puede leer **no lanza nada**
  (mejor un plan parado que ejecutar sin el filtro que pediste).
- **El hook se carga desde `~/.claude/settings.json`**: T3 lanza el CLI real de Claude Code con
  `settingSources: [user, project, local]`. Si configuras un **`CLAUDE_CONFIG_DIR` propio** en el
  proveedor (Ajustes → Claude → «CLAUDE_CONFIG_DIR path»), T3 deja de cargar los settings de
  usuario y el hook **no se aplica**: instálalo (o copia `hooks/claude-plan-hook.mjs` y su entrada
  `PreToolUse`) en ese directorio.

Destinos: `externo:prov/modelo` va directo a ese proveedor; `agente:X` y `modelo:prov/modelo`, a
OpenCode con ese modelo; `auto` usa el destino fijo de la conversación y, si tampoco hay, el
subagente hereda el proveedor y el modelo del hilo.

Límite: un proceso externo no puede crear subagentes de un hilo (`delegate_task` actúa en nombre
del hilo que lo llama). Por eso, fuera de OpenCode, la orden la ejecuta el modelo del hilo; el
vigía solo decide qué y cómo, y comprueba en T3 que se hizo. En los hilos de OpenCode el plugin
sí tiene la credencial del hilo y lanza las tareas él mismo (arriba).

Probado con T3 real: un hilo de Claude propuso el plan con el MCP y se confirmó. El vigía mandó la
orden, el modelo lanzó `[plan t1] …` en `claudeAgent/claude-haiku-5-5` y el plan acabó
`terminado` sin que nadie lo marcara.

Verificado además el **hook del plan en T3 real**, por partes: el hook instalado, ejecutado con
el `T3CODE_THREAD_ID` de un hilo real recién creado (`t3 thread start`), responde con el
`permissionDecision: "deny"` y el aviso del plan (exit 0), y T3 lanza el CLI de Claude con
`settingSources: [user, project, local]` y le pasa `T3CODE_THREAD_ID` en el entorno, que es lo
que el hook necesita. Queda **pendiente de observar** el denegado dentro de un turno real de
Claude. Para comprobarlo:

```bash
t3 thread start . "Crea hola.txt con el texto hola" --provider claudeAgent --model claude-haiku-5-5 --json
t3 thread show <threadId> --json   # debe salir el aviso de «Planificar antes de ejecutar»
```

**Ejecución en paralelo: sesiones hijas y bloqueo anti-duplicado.** Con `planParalelo` (encendido
por defecto) el vigía no arranca una tarea y espera: lanza **a la vez** todas las pendientes que no
se pisan, **cada una en su propia sesión hija** (`api.session.create({ parentID, … })`). Dos tareas
que mencionan la misma ruta o fichero en su prompt se serializan.

Cada tarea así lanzada queda ligada a su hijo en `plan.json`, en `session-context.json` y en su
`.md` (`sesionHija: ses_…`, `viaHija: true`). Con eso:

- **Se ve**: la web (Conversaciones → Plan) y el panel nativo pintan «Ejecutando por sesión hija
  <id corto>» junto a la tarea, y «Ejecutada por la sesión hija …» cuando ya terminó.
- **No se duplica**: mientras haya una tarea `en_curso` **con `sesionHija`**, `execute.before`
  **bloquea** `subagent`/`task`/`delegate_task` del orquestador padre con un mensaje explícito
  («El plan lo están ejecutando sesiones hijas en paralelo; no delegues manualmente — espera a que
  terminen o consulta el panel»). No depende de que el modelo se acuerde.
- **Sólo en la vía paralela**: en secuencial la tarea en curso **no** tiene `sesionHija` (la ejecuta
  el propio orquestador cuando el vigía se lo pide), así que el padre sigue delegando con
  normalidad. Las tools de trabajo (bloqueadas o permitidas por las reglas) no cambian por esto.
- **Al terminar**, la hija marca su tarea (`marcar_tarea` con el `sesionID` del plan): la tarea pasa
  a `hecha` **conservando** qué hijo la hizo (traza) y el bloqueo se levanta en cuanto no queda
  ninguna hija en marcha. Si la tarea vuelve a la cola (reintento por abandono, reabrir el plan) se
  olvida el hijo anterior: un `sesionHija` viejo bloquearía al padre por un duplicado que ya no
  existe.

Límite conocido: entre que una hija termina y el vigía lanza la siguiente pendiente (hasta 5 s de
su ciclo) no hay hija en marcha, así que ese instante no está bloqueado. Si el padre delega justo
entonces, el plugin marca esa tarea `en_curso` y el vigía no la relanza mientras siga en curso
(la recuperación de tareas abandonadas, 10 min, sigue aplicando como antes).

<a id="rechazo"></a>
### Respaldo ante un rechazo

A veces un subagente no hace la tarea: contesta «no puedo…» por sus guardarraíles. El plugin lo
detecta en `execute.after` (heurística ES/EN con guarda: solo un texto **corto** con frase de
rechazo cuenta como rechazo; un texto **largo** —una explicación o un informe, tenga o no
señales de trabajo— no se toca) y **sustituye el resultado** por una orden de reintentar la
**misma** tarea con el plan B.

- **Plan B de una regla o tarea**: `respaldo` (`fallback` sigue valiendo como alias) con la forma
  `agente:NOMBRE`, `modelo:proveedor/modelo` o `externo:proveedor/modelo`.
- **Sin plan B explícito**: se usa el **gemelo abliterado** del destino si existe en el catálogo
  (p. ej. `deepseek-v4.1-flash-1017` → `deepseek-v4.1-flash-abliterated`).
- **`respaldoRechazo`** en Ajustes: `auto` (reintenta), `preguntar` (pide confirmación con
  `question`) u `off` (no toca el resultado).
- **Máximo 2 reintentos** por tarea (firma = hash del prompt + agente). Al tercero pide
  intervención al usuario en vez de reintentar en bucle.
- El reintento **no se bloquea**: el `before` reconoce que esa llamada ya va al plan B y la deja
  pasar tal cual (si la reescribiera, volvería al modelo que rechazó).
- `patronesRechazo` permite añadir frases propias (lista de textos o regex).

Límite conocido: en `externo` la llamada se transforma en `delegate_task` y el resultado llega
de forma asíncrona desde el hilo hijo, así que ahí no hay detección de rechazo.

<a id="pi"></a>
### Qué soporta Pi y qué no

La extensión de Pi lee `abliterated-optimizer.json` y también `delegations.json` (en
`~/.pi/agent/`, junto a los ajustes) con **el mismo formato y la misma prioridad** que el plugin
de OpenCode: regla exacta del modelo → `pares` → `marca`. Si el fichero no existe o está
corrupto, se comporta como siempre (`pares` + `marca`). También respeta `respetarAgentes`.
Los dos ficheros se releen en caliente (mtime).

| Aspecto | Pi |
|---|---|
| Reglas `agente` | Sí: se reescribe `agent`, `tasks[].agent` y `chain[].agent`. |
| Reglas `modelo` | **Sin `model` por llamada**: se delega en el `fallback` o en un subagente cuyo `.md` lleve ese `model:` en el frontmatter. |
| Reglas `externo` | **No hay `delegate_task`**: se usa el `fallback` o un subagente con ese modelo; nunca se llama a otro proveedor. |
| Sin destino aplicable | La llamada se deja como está y el mensaje de bloqueo explica cómo crear el subagente. |
| Subagentes | Nunca se bloquean: el hijo se lanza en otro proceso `pi` con `PI_ABLITERATED_OPTIMIZER_SUBAGENT=1` y allí la extensión se desactiva sola. |
| `permitidas` por defecto | `subagent`, `task`, `todowrite`, `todoread`, `todo`, `question`, `ask_question`. |
| `preguntarDestino` / `planificarSiempre` / `respaldoRechazo` | **No aplican**: Pi no tiene herramienta de pregunta ni las tools del plan (`proponer_plan`), ni reintenta la tarea por su cuenta. El fichero de Pi trae `respaldoRechazo` solo para que el formato sea el mismo que el de OpenCode. |
| Depuración | `PI_ABLITERATED_OPTIMIZER_DEBUG=<ruta>` (sin definir, coste cero). |

Motivo: el esquema de la tool `subagent` de Pi es
`{ agent, task, tasks, chain, agentScope, confirmProjectAgents, cwd }` y **no acepta `model`**.
El modelo del hijo sale del `agent.model` de su `.md` o del modelo del padre.

<a id="depuracion"></a>
### Depuración

```powershell
$env:OPENCODE_ABLITERATED_OPTIMIZER_DEBUG = "$env:TEMP\delegar.log"   # OpenCode; sin la variable no hay coste
$env:PI_ABLITERATED_OPTIMIZER_DEBUG       = "$env:TEMP\delegar-pi.log" # Pi
```

Se anotan las decisiones: ajustes cargados, modelo de la sesión, regla aplicada, reescrituras,
bloqueos y errores del catálogo.

---

<a id="cli"></a>
## CLI: referencia completa

Todo lo que sigue sale de `--help` real de cada script (verificado en esta versión).

<a id="cli-delegaciones"></a>
### `delegations.mjs` — reglas de delegación

```bash
node delegations.mjs <comando> [opciones]
```

| Comando | Alias | Qué hace | Opciones propias |
|---|---|---|---|
| `list` | `ls` | Tabla de reglas (id, estado, modelo, tipo, destino, extra, nota) | `--json` |
| `add` | — | Añade una regla | `--model` `--type` `--destination` `[--context]` `[--fallback]` `[--note]` `[--id]` `[--force]` |
| `remove` | `rm`, `del` | Quita una regla | `--id` o `--model` |
| `enable` | — | Activa una regla | `--id` o `--model` |
| `disable` | — | Desactiva sin borrar | `--id` o `--model` |
| `validate` | `check` | Integridad del fichero + avisos | `--json` |
| `destinations` | `destinos` | Catálogo del selector por conversación (locales + externos) | `[--refresh]` `[--check ID]` `[--json]` |
| `export` | — | Copia las reglas a otro fichero | `<ruta.json>` |
| `import` | — | Fusiona reglas sin duplicar | `<ruta.json>` |

| Opción global | Efecto |
|---|---|
| `--dir DIR` | Carpeta de configuración de OpenCode (defecto `~/.config/opencode`). |
| `--json` | Salida JSON para scripts (todos los comandos). |
| `--dry-run` | No escribe nada; anuncia `[dry-run] crearía backup` sin ruta. |
| `-h`, `--help` | Ayuda y salida 0. |

Notas:

- Se aceptan `--clave valor` y `--clave=valor`. Las opciones heredadas en español
  (`--modelo`, `--tipo`, `--destino`, `--contexto`, `--respaldo`, `--nota`, `--forzar`,
  `--refrescar`, `--comprobar`) siguen aceptándose como alias.
- `--type` acepta el id (`agent`, `model`, `external`) o su alias visible (`perfil`,
  `cambiar-modelo`, `proveedor`) y los ids heredados (`agente`, `modelo`, `externo`); siempre
  se guarda el id en inglés.
- `--force` solo tiene sentido en `add` (permite duplicados exactos `model` + `type`).
- **`--fallback` es el nombre actual del plan B** (`agent:NOMBRE`, `model:prov/modelo` o
  `external:prov/modelo`). `--respaldo` se acepta como alias heredado; si se omite, se
  usa el gemelo abliterado del destino cuando exista. `--context` (`brief`/`full`) solo
  aplica a `external`.
- **Sin `--dir`** el CLI usa la configuración por defecto **aunque estés en otra carpeta**. Desde
  esta versión avisa por `stderr` de la ruta real que se va a leer/escribir y sugiere
  `--dir .`. No cambia `stdout` ni los códigos de salida.
- Escritura **atómica** (temporal + rename) y copia `.bak-<timestamp>` antes de sobrescribir.
- Si el JSON está corrupto **no se pisa**: avisa y sale con código 1.

**Códigos de salida**

| Código | Significado |
|---|---|
| `0` | Bien (también `validate` con avisos, o `disable` repetido). |
| `1` | Error de datos o fichero (regla inexistente, duplicado, JSON corrupto, `import` sin nada que fusionar y con conflictos). |
| `2` | Error de uso (comando/opción desconocida, falta un valor, `export`/`import` sin ruta). |

Ejemplos:

```powershell
node delegations.mjs list
node delegations.mjs add --model refuseless/qwen4-35b-abliterated `
     --type agent --destination executor-qwen4
node delegations.mjs add --model refuseless/glm-5.3-abliterated `
     --type model --destination refuseless/deepseek-v4.1-flash-fast --note "GLM abliterated"
node delegations.mjs disable --model refuseless/glm-5.3-abliterated   # también --id
node delegations.mjs enable  --id r-4d5e6f
node delegations.mjs remove  --model refuseless/qwen4-35b-abliterated
node delegations.mjs validate
node delegations.mjs destinos                          # catálogo actual
node delegations.mjs destinations --refresh              # regenera desde ~/.t3 y agents/
node delegations.mjs destinations --check externo:claudeAgent/claude-opus-5-5
node delegations.mjs export "$env:TEMP\reglas.json"
node delegations.mjs import "$env:TEMP\reglas.json"   # fusiona sin duplicar
node delegations.mjs list --json
node delegations.mjs add ... --dry-run                # no escribe nada
```

En Windows también hay `delegations.cmd` (mismo uso: `delegations.cmd list`).

<a id="cli-install"></a>
### `install.mjs` — instalador

| Opción | Efecto |
|---|---|
| `--opencode` / `--pi` / `--all` | Fuerza el destino (por defecto, autodetecta; si no hay ninguno, solo OpenCode). |
| `--refresh` | Solo actualiza modelos desde la API y sale (0/1). |
| `--offline` | No consulta la API: usa la lista de respaldo incluida (instalar sin red). |
| `--enable` / `--disable` | Activa o desactiva la delegación en caliente. |
| `--status` | Estado, parejas, reglas, refresco, tarea programada y **versión instalada** (v3 o anterior/desconocida). |
| `--uninstall` | Quita plugin/extensión, ajustes, subagentes, CLI/UI, refresco, MCP de T3 y la huella de versión. |
| `--auto` | (Re)programa el refresco automático y sale. |
| `--no-auto` | Instala sin programar el refresco. |
| `--api-key CLAVE` | Verifica y guarda la clave (`auth.json` / `models.json` / entorno) y sigue instalando. |
| `--set-key CLAVE` | Solo verifica y guarda la clave, sin instalar nada más. |
| `--no-env` | No persiste `REFUSELESS_API_KEY` en el entorno del usuario. |
| `--base-url URL` | Endpoint alternativo (defecto `https://api.refuseless.com/v1`). |
| `--dry-run` | Simula sin escribir ni programar nada (también lista las carpetas antiguas). |
| `--clean-packages` | Borra las carpetas `delegar-abliterated-v1`/`-v2` hermanas de v3 y sale (nunca v3). |
| `--no-t3` | No prepara la integración en T3 Code (frontend, hook de Claude ni MCP). |
| `--no-mcp-t3` | No registra el servidor MCP `delegaciones` en T3 Code. |
| `--no-hook-claude` | No añade el hook PreToolUse de `~/.claude/settings.json` («Planificar antes de ejecutar» en hilos de Claude de T3). Se añade con copia `.bak-*`, conserva tus otros hooks y `--uninstall` lo quita. |
| `--t3-home DIR` | Carpeta de datos de T3 Code (defecto `$T3CODE_HOME` o `~/.t3`); permite probar el registro del MCP sin tocar el T3 real. |
| `--opencode-dir DIR` | Config de OpenCode personalizada. **Implica solo OpenCode.** |
| `--pi-dir DIR` | Carpeta de agente de Pi personalizada. **Implica solo Pi.** |
| `-h`, `--help` | Ayuda y salida 0. |

Con `--opencode-dir`/`--pi-dir` o `--dry-run`, el instalador **no** toca lo global: no borra
`~/.refuseless-models`, no toca la tarea programada, no modifica `~/.claude` ni `~/.t3` (salvo que
redirijas T3 con `--t3-home`/`T3CODE_HOME`) y, al instalar, tampoco las crea. Para forzar el
refresco automático, ejecuta `node install.mjs --auto` explícitamente.

Al terminar, la **verificación** comprueba los ficheros copiados, la sintaxis de los módulos
(`node --check`) y que `capabilities.json` tenga modelos `refuseless/*`; si algo falta, sale con
código 1.

<a id="cli-package"></a>
### `package.mjs` — paquete portable para cualquier PC

| Opción | Efecto |
|---|---|
| (ninguna) | Genera `dist/t3-orchestrator-optimizer-<version>/` y su `.zip`. |
| `--sin-zip` | Solo la carpeta (sin `.zip`). |
| `--salida DIR` | Otra carpeta de salida (defecto `dist/`). |
| `--force` | Rehace el destino si ya existe. |
| `-h`, `--help` | Ayuda. |

Incluye exactamente lo que necesita `install.mjs` (incluidos `install.cmd`/`install.sh`,
`package.json` y `LICENSE`) y excluye tests, `docs/`, `dist/`, `.git`, `node_modules`, copias
`.bak-*` y datos del usuario. El ZIP se escribe con Node (`zlib`) y se **verifica releyéndolo**
(CRC y bytes de cada entrada). No lleva rutas de esta máquina: el empaquetador avisa si encuentra
alguna.

<a id="cli-refresh"></a>
### `refresh-models.mjs` — refresco de modelos

| Opción | Efecto |
|---|---|
| `--opencode` / `--pi` / `--all` | Destinos. |
| `--api-key CLAVE` / `--base-url URL` | Credencial/endpoint. |
| `--opencode-dir DIR` / `--pi-dir DIR` | Rutas personalizadas. |
| `--dry-run` | Simula sin escribir. |
| `--json` | Salida JSON (`ok`, `keySource`, `models`, `results`, rutas). |
| `--quiet` | Sin mensajes informativos (para cron). |
| `-h`, `--help` | Ayuda. |

Sale con `0` si el refresco fue bien y `1` si no (sin credencial, sin red, HTTP no-OK).

<a id="cli-build"></a>
### `build-exe.mjs` — compilar el ejecutable

| Opción | Efecto |
|---|---|
| `--bun` | Fuerza bun (falla si no está en el PATH). |
| `--sea` | Fuerza Node SEA. |
| `--no-embed` | No regenera `ui/public.generated.mjs`. |
| `--clean` | Borra `dist/` antes de compilar. |
| `-h`, `--help` | Ayuda. |

<a id="cli-coordination"></a>
### `coordination.mjs` — bloqueos por ruta entre agentes

```bash
node coordination.mjs reclamar <ruta...> [--agente NOMBRE] [--ttl SEG] [--espera SEG] [--force] [--sin-pid] [--note TEXTO]
node coordination.mjs liberar  [<ruta...>] [--agente NOMBRE] [--todo]
node coordination.mjs estado   [--json]
node coordination.mjs ejecutar <ruta...> -- <comando...>
node coordination.mjs limpiar
```

| Comando | Qué hace |
|---|---|
| `reclamar` | Toma el cerrojo de una o varias rutas. Si ya están ocupadas, sale con `3` (o reintenta con `--espera`). |
| `liberar` | Suelta tus rutas (o todas con `--todo`). |
| `estado` | Tabla de reclamaciones vivas/zombis (agente, rutas, edad, TTL, motivo). `--json` para scripts. |
| `ejecutar` | Reclama, ejecuta el comando y libera pase lo que pase (éxito, error o Ctrl+C). |
| `limpiar` | Barre reclamaciones caducadas o de procesos muertos. |

| Opción | Efecto |
|---|---|
| `--agente NOMBRE` | Quién reclama (defecto `$ABLITERATED_OPTIMIZER_AGENT` o `usuario@host`). |
| `--ttl SEG` | Vida de la reclamación sin heartbeat (defecto `900`). |
| `--espera SEG` | Reintenta hasta N segundos antes de rendirse (`exit 3`). |
| `--force` | Rompe un bloqueo vivo; la nota del nuevo dueño deja constancia. |
| `--sin-pid` | No guarda PID: la reclamación caduca solo por TTL (dueño efímero). |
| `--note TEXTO` | Descripción corta de lo que vas a hacer. |
| `--todo` | Libera todas las reclamaciones del agente. |
| `--json` | Salida JSON (`estado`). |

**Criterio de zombi.** Una reclamación está viva si su TTL no venció y su PID sigue existiendo.
Es zombi si (a) **venció el TTL**, en cualquier host, o (b) está en el **mismo host**, su **PID
ya no existe** y su **edad supera la mitad del TTL** (`ttl/2`, para no invalidar una reclamación
recién creada desde un shell efímero). Los zombis no bloquean: quien llega después los barre.
Reclamar dos veces con el mismo `--agente` refresca el TTL y devuelve el mismo id.

Códigos de salida: `0` ok · `1` error · `3` ocupado · `4` `ejecutar` no pudo reclamar. El
detalle completo (rutas, solapes, almacenamiento, variables de entorno) está en
[`COORDINATION.md`](COORDINATION.md).

---

<a id="ui"></a>
## Interfaz visual

Para no editar JSON ni recordar comandos. Es una web local: un servidor en `127.0.0.1` que
sirve una página con las reglas, los ajustes y el catálogo.

### Arrancarla con Node

```powershell
node delegations-ui.mjs                     # abre el navegador solo
node delegations-ui.mjs --no-open           # sin abrir el navegador
node delegations-ui.mjs --port 7900         # exige un puerto concreto
node delegations-ui.mjs --no-token          # sin token (solo para entornos de confianza)
node delegations-ui.mjs --reset-token       # regenera token y puerto
node delegations-ui.mjs --dir "$env:TEMP\oc-prueba"   # otra carpeta de configuración
node delegations-ui.mjs --idle-timeout 30   # se cierra tras 30 min sin uso
```

| Opción | Efecto |
|---|---|
| `--dir DIR` | Carpeta de configuración (defecto `~/.config/opencode`). |
| `--port N` | Puerto **exacto** (defecto: el persistido; `7801` la primera vez). Si el puerto persistido está ocupado por otro proceso, se usa el siguiente libre y se persiste. |
| `--no-open` | No abre el navegador. |
| `--no-token` | No pide token (se mantienen las comprobaciones Host/Origin/Content-Type y el loopback). |
| `--reset-token` | Regenera token y puerto (borra el estado persistido). |
| `--idle-timeout MIN` | Cierra tras N minutos sin uso (0 = nunca). |
| `--vigilar-padre` | Cierra la interfaz si el servidor OpenCode dueño (`delegations-ui-parent.json`) muere: la UI se apaga junto a T3 Code. Lo usa el plugin al autoarrancar. |
| `-h`, `--help` | Ayuda. |

Al arrancar imprime la URL completa, la ruta de la carpeta y la del fichero de estado:

```
Interfaz visual de delegaciones
  -------------------------------
  URL:     http://127.0.0.1:7801/?t=<token-de-32-caracteres>
  Carpeta: C:\Users\tu-usuario\.config\opencode
  Token:   <token-de-32-caracteres>
  Estado:  C:\Users\tu-usuario\.config\opencode\delegations-ui.json

  Ctrl+C para cerrar.
```

**La URL no cambia nunca.** Puerto y token se generan la primera vez y se guardan en
`delegations-ui.json` (escritura atómica, estado de usuario). Marca la URL en el navegador y
seguirá funcionando en todos los arranques. Si el fichero está corrupto, se regenera sin
romper (cambiará la URL); con `--reset-token` fuerzas una URL nueva. Si lanzas la UI dos
veces a la vez, la segunda detecta que la primera ya está en marcha (mismo puerto y token),
imprime su URL y sale sin abrir un segundo servidor.

### Ciclo de vida con T3 Code: arranque y apagado automáticos

La interfaz **se arranca y se apaga sola junto a T3 Code** (mientras el ajuste `apagarConT3`
esté activo, que es el defecto):

- **Arranque**: el plugin de OpenCode (que T3 carga en su `opencode serve`) hace, en su
  `setup()` y como máximo cada 5 minutos en cada llamada de tool, un **health-check** barato al
  puerto persistido (`GET /api/estado` con el token de `delegations-ui.json`).
- Si no responde, lanza `delegations-ui.mjs --no-open --vigilar-padre` en segundo plano
  (detached, sin ventana). **No abre el navegador**: la URL es estable y la tienes marcada; así
  no hay un pop-up en cada arranque de T3.
- Es **idempotente**: si la UI ya corre, el health-check pasa y no se lanza nada. Varios
  procesos de OpenCode a la vez tampoco la duplican (el segundo intento choca con
  `EADDRINUSE`, se comprueba por token y sale sin más).
- **Apagado**: el plugin anota su pid en `delegations-ui-parent.json` (en el `setup()` y en
  cada vuelta de su vigía de 60 s). El lanzador, con `--vigilar-padre`, comprueba cada 5 s si
  ese pid sigue vivo; si el servidor de OpenCode muere (cerrar T3 Code, crash o kill del SO),
  la interfaz se cierra sola tras un margen de 10 s — por si T3 se está reiniciando: el nuevo
  servidor refresca el fichero antes de que expire el margen y la UI sobrevive.
- **Complemento (best effort)**: `setup()` del plugin devuelve una función de limpieza que pide
  el cierre por `POST /api/apagar` (con token). OpenCode v2 la ejecuta al descargar el plugin
  en un cierre **gracioso** (`opencode service stop`, reload); con kills forzados —como hace T3
  Code en Windows— no se ejecuta, y ahí es donde actúa el vigía inverso de arriba.
- Ningún fallo de esto rompe la sesión: sin lanzador, sin Node o con spawn imposible, el
  plugin lo anota (si defines `OPENCODE_ABLITERATED_OPTIMIZER_DEBUG`) y sigue.
- Un lanzador arrancado **a mano** sin `--vigilar-padre` nunca se apaga con T3: la UI sobrevive
  hasta que la cierres (o su `--idle-timeout`).

Ajustes en `abliterated-optimizer.json` (se conservan al guardar desde la UI):

| Clave | Defecto | Efecto |
|---|---|---|
| `autoUi` | `true` | `false` desactiva el autoarranque desde el plugin. |
| `abrirUi` | `false` | `true` hace que el autoarranque también abra el navegador. |
| `apagarConT3` | `true` | `false` desactiva el apagado conjunto: la UI sobrevive al servidor de OpenCode. |

Requisito: que `install.mjs` haya copiado el lanzador (`delegations-ui.mjs` + `ui/` + `lib/`)
en la carpeta de configuración; si falta, el autoarranque se omite silenciosamente.

### Dentro de T3 Code: «Delegaciones» en el panel derecho

T3 Code no admite extensiones con interfaz propia, pero sí cargar **su propia interfaz desde
una carpeta** (función oficial «Custom frontend»). El instalador aprovecha eso:
`t3/frontend-t3.mjs` copia la interfaz que trae T3 (`resources/server.asar`, leída sin tocar
nada de la instalación) a `<config>/t3-frontend` y le añade `t3/delegations-t3.js`.

**Activarlo, una sola vez:** en T3 Code, menú **View → Use Custom Frontend…** (o la acción
«Custom frontend» de la paleta de comandos) y elige `~/.config/opencode/t3-frontend`.
**Deshacerlo:** View → **Restore Bundled Frontend**. La pantalla de error de T3 también ofrece
volver a la interfaz original.

Qué aparece:

- **«Delegaciones» en el lanzador de superficies** del panel derecho («Open a surface»), con
  su tecla (`G`, o la primera libre), junto a Browser, Files, Side chat…
- Al elegirla, la interfaz completa (reglas, ajustes, modelos, conversaciones, destinos) ocupa
  ese panel con **los colores del tema de T3**, y los sigue si lo cambias. Cabecera con recargar,
  abrir en el navegador y cerrar.
- **Ctrl+Alt+D** la abre o la cierra desde cualquier sitio, como panel lateral a la derecha.

Cómo se mantiene: el plugin vuelve a sincronizar la carpeta al arrancar el servicio de OpenCode
y, en los chequeos de cada 5 min, cuando detecta que el `server.asar` de T3 cambió (porque T3 se
actualizó). Si no hay cambios no escribe nada. Cuando sí los hay, escribe `index.html` al final
y T3 recarga la ventana sola. Se desactiva con `"frontendT3": false` en
`abliterated-optimizer.json`, y el instalador se lo salta con `--no-t3`. A mano:
`node ~/.config/opencode/t3/frontend-t3.mjs [--force|--estado]`.

Seguridad: la UI solo se deja incrustar por la app de escritorio de T3
(`frame-ancestors t3code: t3code-dev:`), así que ninguna web puede meterla en un iframe. El
script solo actúa con `window.desktopBridge`, es decir, en la app de escritorio y no desde
otros dispositivos. El tema se intercambia por `postMessage` comprobando el origen en los
dos sentidos.

#### Variante nativa: una pestaña real de T3 (`t3/native/`)

En vez de superponerse, «Delegaciones» puede ser una superficie más del panel derecho: pestaña
propia que se cierra, reordena y recuerda como las demás, con tecla `G` en el lanzador y entrada
en el menú «+». Para eso hay que compilar la interfaz de T3 con nuestros cambios. En el repo solo
viven esos cambios: `surface.patch` (sobre ficheros de T3, incluidas las traducciones en/es)
y `DelegationsPanel.tsx`.

```
node t3/native/build.mjs
```

Lee la versión del T3 instalado y descarga ese código, solo lo necesario para `apps/web`, en
`%LOCALAPPDATA%\delegations-t3\t3code`, fuera del repo. La caché queda con el push desactivado.
Después aplica el parche, instala dependencias (`corepack` con el pnpm que pide T3), compila como
la publicación oficial (sin telemetría) y deja el resultado en `~/.config/opencode/t3-frontend-native`.
Esa es la carpeta que hay que elegir en «Custom frontend». Para cambiar la superficie, edita en
la caché y vuelca los cambios con `--guardar-parche`.

**Cuando T3 se actualiza.** La compilación se queda en la versión de T3 para la que se hizo.
`build.mjs` deja en la carpeta una huella (`.delegations-native.json`: versión de T3 y hash
del parche y del panel) y `lib/t3-native.mjs` la compara con el T3 instalado. **Nunca se
reconstruye sin confirmación**:

- **Aviso del sistema.** Al abrir un hilo, el MCP `delegaciones` comprueba en segundo plano; si T3
  cambió de versión, muestra un cuadro «¿Reconstruir ahora el panel?» (Windows y macOS). Solo
  «Sí» reconstruye; con «No» no vuelve a preguntar por esa versión. Al terminar, otro cuadro dice
  si salió bien. `ABLITERATED_OPTIMIZER_NO_T3_NOTICE=1` lo desactiva.
- **Interfaz web.** Arriba aparece el aviso con «Reconstruir el panel…» (pide confirmación),
  sigue la compilación con su log y muestra el resultado. API: `GET /api/t3-native` y
  `POST /api/t3-native/rebuild` con `{"confirmar": true}`.
- **Panel de T3.** Si la versión del servidor de T3 no es la del panel compilado, lo dice arriba
  (botón «Ver»). La pestaña **«Panel de T3»** enseña la versión de T3 en marcha y la del panel,
  si hace falta reconstruir, y «Reconstruir el panel…» con confirmación en línea, progreso, log y
  resultado. Como el panel no puede llamar a la interfaz web, deja la petición en
  `t3-native-request.json` (`{"estado":"pendiente","confirmado":true,"pedido":<ISO>}`) y la interfaz
  web, que sondea ese fichero cada 2 s, la atiende y la marca (`lanzado`, `error`, `caducado` si es
  de hace más de 10 minutos). La interfaz web publica además `t3-native-state.json` (estado y si
  hay mejoras del paquete sin instalar) para que el panel lo lea. Hace falta que la interfaz web
  esté en marcha: arranca sola al abrir un hilo con el MCP `delegaciones`.
- **CLI.** `node t3/native/build.mjs --check [--json]` (sale 3 si conviene reconstruir).

La reconstrucción se adapta sola a lo que se puede adaptar: si el parche no entra limpio se
prueba la fusión a 3 bandas; si solo chocan las traducciones (los dos lados añaden claves), se
fusionan solas y el parche queda guardado ya adaptado. Si T3 cambió algo que el panel usa (una
función que ya no existe, ficheros donde se engancha), la reconstrucción se para **sin tocar el
panel instalado** y dice qué hay que adaptar. Mientras tanto, si T3 fallase con el panel viejo:
Ctrl+K → «Custom frontend» → «Restore bundled frontend».

La pestaña **«Interfaz web»** del panel muestra si la interfaz responde, el puerto, el token y la
**URL completa** con el token (copiar / abrir en el navegador), y deja **cambiar el puerto**
(1024–65535) y regenerar el token. Ambos solo reescriben `delegations-ui.json`: la interfaz web en
marcha vigila ese fichero y, si cambian el puerto o el token, se reinicia sola con ellos (si el
puerto nuevo está ocupado, usa el siguiente libre y lo anota). Esa vigilancia la activan
`delegations-ui.mjs` y `ui/server.mjs` al arrancar desde la línea de órdenes; quien use `start()`
como biblioteca la pide con `vigilarFicheros`.

El panel pide puerto y token a `GET /t3/sesion`. La respuesta solo la puede leer T3 (CORS para
`t3code://app`). Se acepta sin `Origin`, porque T3 se lo quita a sus peticiones http; cualquier
web, que siempre lo envía, recibe 403 sin token.

### Gestionar desde el chat de T3 Code (tools del plugin)

Además del autoarranque, el plugin registra **tools de gestión** que el orquestador puede llamar
desde el propio chat de T3 Code, sin salir del hilo ni depender de una ventana web externa
(mismo mecanismo que `proponer_plan`/`marcar_tarea`: `api.tool.transform`):

| Tool | Qué hace | ¿Modifica? |
|---|---|---|
| `abrir_ui` | Health-check de la UI; si no corre la arranca (aunque `autoUi` sea `false`: es una petición explícita) y devuelve la **URL con token**. Su descripción instruye al modelo a llamar acto seguido a `preview_open` con esa URL para mostrarla **dentro del panel Browser de T3 Code**. | No (lanza la UI) |
| `ver_reglas` | Lista `delegations.json` con id, modelo, destino, tipo y activas/desactivadas. | No |
| `ver_destinos` | Lista el catálogo (`destinations.json`) con los ids internos del selector (`auto`, `agente:<nombre>`, `externo:<prov/modelo>`). | No |
| `ver_plan` | Muestra el plan de la sesión (estado, tareas, destino de cada una). | No |
| `activar_regla` | Activa/desactiva una regla por id (omite `habilitar` para alternar). Copia `.bak-*` y recarga en caliente. | Sí |
| `fijar_destino` | Fija el destino de la conversación (`session-context.json`); `auto` devuelve el mando a las reglas. Valida el formato como la UI y canoniza alias legacy. | Sí |

Las seis entran en `PERMITIDAS_INTERNAS` (plugin y núcleo): el orquestador nunca se bloquea a
sí mismo al llamarlas, ni siquiera con un plan en borrador (configurar delegación no es
«trabajo»). Las escrituras replican la semántica del núcleo (`lib/delegations-core.mjs` y
`lib/context.mjs`): validación, normalización de alias, backup y escritura atómica.

**`preview_open` y el panel Browser de T3**: `preview_open` es una tool de T3 Code (no del
servicio OpenCode), expuesta al runtime como `mcp__t3-code__preview_open`; su contrato acepta
`url` con «Absolute http(s) URL, or a bare host (https; **http for loopback**)», así que la URL
`http://127.0.0.1:<puerto>/?t=<token>` es válida. Como el catálogo del modelo ya contiene las
tools MCP de T3 (de ellas vive la transformación `subagent` → `delegate_task`), el encadenado
`abrir_ui` → `preview_open` está soportado estructuralmente; la verificación end-to-end
con el chat real de T3 queda pendiente (ver «Límites conocidos»). Si `preview_open` no llega a
estar en el catálogo, `abrir_ui` devuelve la URL de todas formas: se puede abrir a mano o marcar
en el navegador.

El instalador copia además un **skill** (`skills/manage-delegations/SKILL.md` en la carpeta
de config, raíz que T3/OpenCode escanean) que documenta para el modelo qué tools usar, en qué
orden y que la interfaz web sigue siendo la fuente de verdad para la vista global.

### Pestañas y qué hace cada una

- **Reglas**: tabla en dos grupos. Primero **Tus reglas**, con columnas en lenguaje llano
  («Activa», «Modelo de la conversación», «Destino», «Cómo», «Contexto», «Plan B», «Nota») y un
  botón «?» de ayuda en cada cabecera. Debajo, **Por defecto**: las filas atenuadas que muestran lo
  que ya pasa sin reglas (parejas y marca → `executor`), con la etiqueta «por defecto» y un
  enlace a Ajustes; si una regla tuya pisa una pareja, la fila lo dice («Sustituida por tu
  regla r-…»). Alta y edición en un formulario con validación en vivo (mismos mensajes que el
  CLI), borrado con confirmación y autocompletado de modelos y agentes.
- **Ajustes del plugin**: `enabled`, `proveedor`, `marca`, `subagenteDefecto`, parejas modelo →
  agente, chips de `respetarAgentes` y de `permitidas`, y **«Si el destino rechaza la tarea»**
  (`respaldoRechazo`: `auto` / `preguntar` / `off`). Escribe `abliterated-optimizer.json` con
  backup atómico (`.bak-<timestamp>` + rename). Cada campo explica qué es y para qué sirve.
  Los **interruptores se guardan solos** al cambiarlos y mandan **solo su campo** (el PUT acepta
  claves parciales y el resto del fichero se conserva): una pestaña con el formulario obsoleto no
  puede revertir lo que se guardó en otra ventana. Si la escritura falla, el interruptor **vuelve**
  al valor del fichero (lo que se ve es lo que aplica) y se avisa; el panel nativo hace lo mismo y
  además los deshabilita mientras hay un guardado en vuelo.
  Las parejas de fábrica viven en **`paresPorDefecto`** (misma lista en `opencode/` y en `pi/`),
  que es la fuente única de verdad: si el fichero no define `pares`, la UI pinta esas filas «por
  defecto» y el plugin aplica esas parejas; si tampoco hay `paresPorDefecto` (fichero antiguo),
  el plugin recurre a su lista interna `DEFAULT_PARES` y la UI a la misma lista del core. Así la
  tabla nunca enseña un «por defecto» distinto del que aplica el plugin.
- **Modelos y agentes**: solo lectura. Modelos por proveedor de `opencode.json` y agentes de
  `agents/` (o `agent/`) con el modelo de su frontmatter. Alimenta el autocompletado.
- **Destinos**: el catálogo del selector por conversación (`destinations.json`). Tabla con los
  destinos **locales** (agente + modelo) y **externos** (proveedor, modelo, etiqueta), numerados
  como en la pregunta del plugin, y la columna **Origen** (`T3` o `manual`). El botón
  **Refrescar desde T3** lo regenera desde `~/.t3/userdata` y `agents/` sin borrar tus entradas
  `manual`; si el fichero está corrupto lo dice y no lo pisa. El interruptor
  **Preguntar destino al empezar** (en Ajustes) enciende o apaga todo el flujo.
- **Conversaciones**: por pasos (conversación → qué hacer → acción). Permite elegir la rama,
  ver coste, tokens y últimos mensajes, fijar el **destino de la sesión** y llevar el **plan de
  tareas** (ver [Conversaciones, cambio en caliente y plan por tareas](#conversaciones)). El
  plan enseña su estado (**Borrador / Confirmado / Ejecutando / Terminado / Cancelado**), deja
  editar por tarea el título, el prompt, el destino y el plan B, y trae **Ejecutar plan**,
  **Reabrir** y **Cancelar plan**, además de la ruta del `.md` de cada tarea.
  Botón **Actualizar** y sondeo suave cada 5 s solo con la pestaña visible (sin websockets).

En la barra superior: ruta del fichero, estado, **Comprobar reglas** (problemas en rojo, avisos
informativos en ámbar), **Importar…**, **Exportar**, **Releer ficheros** y **Abrir carpeta**;
cada botón lleva un `title` que dice qué hace.

### Responsive: de 320 px a 1440 px, sin scroll lateral

La interfaz se adapta a la ventana sin que aparezca **ningún desplazamiento horizontal**, ni de
la página ni dentro de las tablas. Comprobado en Chromium con datos de peor caso (ids y modelos
largos, notas de más de 80 caracteres, plan B `modelo:proveedor/modelo-largo`, árbol de 16
niveles) a **320, 360, 420, 480, 600, 720, 768, 900, 1024, 1150, 1280 y 1440 px**, en las cinco
pestañas, con el modal de regla abierto y el plan desplegado: `scrollWidth === clientWidth` en
todos los casos.

La tabla de Reglas tiene **tres modos** que no se solapan (el modo se decide por el ancho real
del contenedor, no por el de la ventana, con una container query; así no influyen la barra de
scroll vertical ni el padding de `main`):

| Modo | Ancho del contenedor | Ventana (barra de 15 px) | Qué se ve |
|---|---|---|---|
| **Completo** | ≥ 1000 px | ≥ 1091 px | Las 9 columnas. |
| **Medio** | 600 – 999 px | 667 – 1090 px | Se ocultan ID, Contexto, Plan B y Nota; cada fila tiene **«Detalles»** (`aria-expanded` / `aria-controls`, se abre con Enter o Espacio) con esos datos. |
| **Tarjetas** | < 600 px | ≤ 666 px | Una tarjeta por regla, con etiquetas de campo, y también «Detalles». |

- **Destinos** usa dos modos: tabla (≥ 480 px de contenedor, ≥ 540 px de ventana) y tarjetas.
- **Conversaciones** enseña un paso cada vez a cualquier ancho; la rama se elige en un desplegable
  (una línea aunque haya decenas de subagentes). Dentro de T3, la barra superior oculta título y
  ruta y compacta sus botones.
- **Plan de tareas** usa container queries: por debajo de 560 px los campos van a ancho completo
  en una columna y las textareas ocupan el 100 %.
- **Modal de regla**: por debajo de 600 px se convierte en hoja a pantalla completa con el título
  y el pie de acciones fijos.
- La **barra superior** y las pestañas envuelven en varias filas en lugar de desplazarse.

Se mantienen el tema claro y oscuro, el foco visible, el contraste AA, `prefers-reduced-motion`
y `forced-colors`. El detalle de los umbrales y las medidas está en el comentario del bloque
«tablas sin scroll lateral» de `ui/public/styles.css`.

### Ayuda integrada (sin estorbar)

La interfaz explica sus propios conceptos, en capas: lo mínimo siempre visible y el detalle
solo si se pide.

- **Leyenda fija** sobre la tabla de Reglas, una sola frase que se lee como la plantilla de
  cualquier regla: «Cuando el modelo **Modelo** esté al mando, manda el trabajo a **Destino**
  de esta forma **Tipo**.» Las tres palabras van como chips y coinciden con las columnas.
- **Desplegable «Cómo funciona»**, cerrado por defecto y el primero de la pestaña Reglas: un
  diagrama en tres pasos (sesión principal → ¿hay regla? → destino), el orden de prioridad
  (**tu regla → pareja → marca `abliterated` → `executor`**) y un glosario en lenguaje llano
  de *Modelo de la conversación*, *subagente*, *pareja*, `executor` frente a `executor-*`, *hilo
  hijo*, *contexto*, *plan B* y *por defecto*. Es lo que explica por qué existe `executor`.
- **Desplegable «¿Qué es esto?»**, cerrado por defecto, con la tabla de los tres tipos (qué
  hace, formato del destino, ejemplo), tres casos trabajados (Qwen4 → `agente`, GLM → `modelo`,
  Kimi → `externo`) y las dos aclaraciones que más se preguntan: `externo` usa el
  `providerInstanceId` de T3 Code (no `refuseless`), y `contexto`/`fallback` solo existen en
  `externo` (las reglas son opcionales: sin ninguna vale el comportamiento por defecto).
- **Ayuda contextual en el modal**: cada campo dice para qué sirve (`Modelo`, `Tipo`,
  `Contexto`, `Fallback`). El bloque de `Tipo` y la ayuda de `Destino` cambian al elegir el
  tipo (`aria-live="polite"`), igual que el `placeholder` del destino, así que el formato
  esperado se ve sin abrir nada más. Toda la ayuda va enlazada con `aria-describedby`.

### El formulario se explica solo

- **Sugerencia de destino según el modelo.** Al escribir el modelo que orquesta, debajo del
  campo «Va a» aparece una sugerencia con su motivo y un botón «Usar…»: si el modelo contiene
  `qwen4`, `kimi` o `deepseek` propone su `executor-*` (o la pareja exacta de Ajustes, si
  existe); `glm` y cualquier otro abliterated proponen `executor` («no tiene pareja propia»).
  El destino **no** se rellena solo: se explica por qué se sugiere.
- **Vista previa en vivo.** Bajo el formulario se lee la regla en lenguaje natural, actualizada
  al escribir: «Cuando uses *X*, el trabajo irá a *Y* mediante *Z*», más el contexto, el plan B y
  el estado (activa/apagada). En `externo` sin plan B dice lo que pasa de verdad: si el proveedor
  no está disponible (no hay `delegate_task`), el trabajo irá al subagente de reserva, no se
  queda sin ruta.

### Capturas

Las capturas están en `docs/screenshots/` y se versionan con el repo. Están hechas con **datos de
demostración** (carpeta `C:\demo\opencode`, conversaciones y plan inventados), no con datos reales:

| Fichero | Qué muestra |
|---|---|
| `ui-01-rules-light.png` | Pestaña **Reglas**, tema claro, 1280 px: tus reglas y las filas «por defecto» |
| `ui-02-rules-dark.png` | La misma pestaña en tema oscuro |
| `ui-03-how-it-works.png` | Desplegable «Cómo funciona» abierto (diagrama, prioridad y glosario) |
| `ui-04-external-modal.png` | Modal «Nueva regla» en «Salir a otro proveedor» (`externo`) con contexto y plan B |
| `ui-05-settings.png` | Pestaña **Ajustes del plugin** |
| `ui-06-destinations.png` | Pestaña **Destinos**: catálogo local + externo, origen `T3`/`manual` |
| `ui-07-conversations.png` | Pestaña **Conversaciones**, paso 1: lista de hilos de T3 Code |
| `ui-08-plan.png` | **Plan de tareas** en borrador: destino y plan B por tarea, ruta de cada `.md` |
| `ui-09-mobile-420.png` | Pestaña **Reglas** a 420 px: tarjetas, sin scroll lateral |
| `ui-10-actions.png` | Conversaciones, paso 2: qué hacer con la conversación elegida |

> **Estáticos y bundle: cómo se sirve lo que ves.** En **desarrollo**, `ui/server.mjs` sirve
> siempre `ui/public` (HTML, CSS y JS del disco), aunque exista un `ui/public.generated.mjs`
> generado: si ese bundle está desactualizado, avisa por stderr y sigue sirviendo el disco, así
> que un bundle viejo nunca tapa el código nuevo. El **`.exe`** lleva el bundle embebido y no lee
> el disco. Por eso `node build-exe.mjs` regenera `ui/public.generated.mjs` antes de compilar, y
> `tests/ui-smoke.mjs` comprueba que el bundle coincide **byte a byte** con los tres ficheros de
> `ui/public` (o, si no hay bundle, que se sirve el disco): si alguien edita la UI y olvida
> recompilar, la suite lo dice en vez de pasar en silencio.

### Puerto, token y privacidad

- Escucha **solo** en `127.0.0.1`; no es accesible desde la red.
- El **puerto es fijo** (`7801` por defecto; si está ocupado por otro proceso, se usa el
  siguiente libre y se persiste) y el **token es persistente**: se generan la primera vez y
  viven en `delegations-ui.json` (estado de usuario, escritura atómica). La URL no cambia
  entre arranques: se puede marcar y el plugin arranca la UI sola al abrir T3 Code.
- El token va en la URL de la página y en la cabecera `X-Token` de las peticiones; sin él,
  `/api/*` **y la página principal** responden `401` (los estáticos `app.js`/`styles.css` no
  llevan datos y se sirven aparte). `--no-token` desactiva la validación si la quieres fuera
  del todo (siguen Host/Origin/Content-Type); `--reset-token` regenera token y puerto.
- Se rechazan peticiones con `Host` u `Origin` que no sean este servidor (`403`), y cuerpos con
  `Content-Type` distinto de `application/json` (`415`). No hay cabeceras CORS.
- Todo va con `Cache-Control: no-store`. **No hay telemetría** ni peticiones a internet: la
  interfaz funciona sin conexión y no usa CDN ni fuentes externas.

---

<a id="exe"></a>
## El ejecutable portable (`.exe` / `.vbs`)

```powershell
node build-exe.mjs          # genera dist\delegaciones.exe
build-exe.cmd               # lo mismo, con doble clic
```

Dos vías, en este orden:

1. **bun** en el PATH → `bun build --compile --minify --target=bun-windows-x64`
   (rápido y pequeño; sin ventana de consola gracias a `--windows-hide-console`; si tu versión
   de bun no admite esa bandera, el script reintenta sin ella y el binario abrirá consola).
2. **Node SEA** si no hay bun → bundle CommonJS (`dist/sea-main.cjs`) + `--experimental-sea-config`
   + copia de `node.exe` + `npx --yes postject@1.0.0-alpha.6` para inyectar el blob.
   **La primera vez necesita red** para descargar `postject`; sin red el script lo explica y
   sugiere instalar bun o usar `node delegations-ui.mjs`.

Resultado verificado en esta máquina: `dist/delegaciones.exe` de **~94 MB** (94 395 904 bytes,
Node SEA), autocontenido. Lleva dentro el HTML, el CSS y el JS (`ui/public.generated.mjs` se
genera en el build, y la suite de UI comprueba que está al día). Se puede **copiar solo** a
cualquier carpeta y funciona sin Node y sin el paquete al lado; `delegaciones.exe --help`
responde sin más ficheros.

**Consola.** El `.exe` de Node SEA abre una ventana de consola (ahí ves los logs y la URL con el
token). El build genera al lado `dist\delegaciones.vbs`, que arranca el mismo binario con la
ventana oculta: usa el `.exe` si quieres ver logs, y el `.vbs` para abrirlo limpio.

Acepta `--dir`, `--port`, `--no-open`, `--no-token`, `--reset-token`, `--idle-timeout`,
`--vigilar-padre` y `--help` (los mismos que `delegations-ui.mjs`). Puerto y token también son
persistentes: el `.exe` usa el mismo `delegations-ui.json` de la carpeta de configuración, así
que la URL del `.exe` y la del lanzador de Node son la misma.

---

<a id="coordinacion"></a>
## Coordinación entre agentes (bloqueos por ruta)

Cuando **dos agentes —o dos sesiones del mismo agente—** trabajan en la misma carpeta, se pisan:
uno reescribe `ui/public/app.js` mientras el otro lo está tocando y el segundo commit borra el
trabajo del primero. `coordination.mjs` pone un cerrojo **por ruta** en disco para evitarlo. Es
un semáforo barato, sin dependencias, que cualquiera consulta antes de escribir; **no** es un
sistema distribuido ni un gestor de tareas.

```powershell
# reclamar antes de tocar; trabajar; commit; liberar
node coordination.mjs reclamar ui/public --agente claude --ttl 1800 --note "refactor de app.js"
# ... trabajar ...
git commit -am "ui: refactor de app.js"
node coordination.mjs liberar ui/public --agente claude

# esperar a que el otro suelte (exit 3 si no llega)
node coordination.mjs reclamar ui/public --agente claude --espera 120

# reclamar + ejecutar + liberar pase lo que pase
node coordination.mjs ejecutar ui/public dist --agente claude -- node build-exe.mjs

# ver el mapa, liberar todo lo mío y barrer zombis
node coordination.mjs estado
node coordination.mjs liberar --todo --agente claude
node coordination.mjs limpiar
```

- **Rutas normalizadas y relativas a la raíz del paquete**, así que dos agentes con `cwd` distinto
  se ven entre sí (`ui/public` desde la raíz y `../ui/public` desde `ui/` son la misma ruta). El
  solape es **por segmentos**: `ui/public` solapa con `ui/public/app.js`, pero `ui` **no** con
  `ui-x`.
- **Zombis:** una reclamación está viva si su TTL no venció y su PID existe. Es zombi si venció
  el TTL, o si en el **mismo host** su PID ya no existe y su **edad supera la mitad del TTL**
  (`ttl/2`, gracia deliberada para que una reclamación recién creada desde un shell efímero no se
  invalide). `--sin-pid` no guarda PID: caduca solo por TTL.
- Si te bloquea: `estado`, `--espera SEG` o `--force` (solo si el dueño está muerto o abandonó;
  deja constancia en la nota). Códigos: `0` ok · `1` error · `3` ocupado · `4` `ejecutar` no pudo
  reclamar.
- Estado en `.coordination/` (ignorado por git). La guía completa está en
  [`COORDINATION.md`](COORDINATION.md).

> **Regla de convivencia.** Cualquier agente que vaya a tocar `lib/`, `ui/`, `tests/` o
> `README.md` debe reclamarlos antes con `coordination.mjs` y liberarlos al terminar: dos agentes
> editando los mismos ficheros a la vez es justo lo que el cerrojo evita.

---

<a id="verificacion"></a>
## Verificación: qué está probado y qué no

### Suites automáticas (sin instalar nada)

Todo ocurre en carpetas temporales del sistema; no toca tu configuración real. Requieren
**Node 22.5+** (usan `node:sqlite`).

| Suite | Comando | Pruebas |
|---|---|---|
| CLI + instalador + portable | `node tests/smoke.mjs` | 240 |
| Plugin OpenCode | `node tests/plugin-smoke.mjs` | 539 |
| Interfaz | `node tests/ui-smoke.mjs` | 405 |
| Integración en T3 Code | `node tests/t3-smoke.mjs` | 154 |
| Planes de T3 (cualquier proveedor) | `node tests/plan-t3-smoke.mjs` | 148 |
| Migración v1/v2 → v3 | `node tests/migration-smoke.mjs` | 113 |
| Coordinación | `node tests/coordinacion-smoke.mjs` | 67 |
| Extensión Pi | `node tests/pi-smoke.mjs` | 52 |
| Capacidades de modelos | `node tests/capacidades-smoke.mjs` | 46 |
| Hilos (T3/OpenCode) | `node tests/hilos-smoke.mjs` | 39 |
| Panel nativo de T3 | `node tests/t3-native-smoke.mjs` | 37 |
| Auditoría del vigía | `node tests/audit-watchdog-smoke.mjs` | 9 |
| **Total** (`npm run test:all`) | | **1849** |

`tests/smoke.mjs` cubre además el contrato de salida del CLI (stdout, stderr y códigos exactos),
los backups atómicos, el JSON corrupto, los avisos, los alias visibles de `--tipo`
(`perfil`/`cambiar-modelo`/`proveedor`), el catálogo de destinos (`destinos`, `--refresh` con
un `~/.t3` sintético vía `ABLITERATED_OPTIMIZER_T3_DIR`, entradas `manual`, `--json`, `--comprobar`) y que el
instalador en sandbox no toca lo global. La instalación limpia se prueba de verdad: instala en
`%TEMP%`, arranca `delegations-ui.mjs` en el puerto 7911 y exige `200` en `/`, `/api/estado`,
`/api/conversaciones` y `/api/destinos`.

La **portabilidad** también se prueba (bloque A23 de `tests/smoke.mjs`): un PC sin OpenCode ni Pi
instala solo OpenCode, `--opencode-dir` no toca una carpeta de Pi existente, `opencode.jsonc` se
parsea y se reescribe sin abortar, `--api-key` deja la clave en `auth.json`/`models.json` sin
escribirla en `opencode.json`, el MCP `delegaciones` se registra en un `--t3-home` sintético
(conservando otros `mcpServers` y con `.bak-*`) y el paquete generado por `package.mjs` instala
de verdad desde su propia carpeta.

`tests/migration-smoke.mjs` prueba la sustitución de instalaciones anteriores con configs
sintéticas en `%TEMP%`: detección (`ninguna`/`v1`/`v2`/`v3`/`desconocida`), migración de v1 y v2
(backups, restos obsoletos, `delegations.json` intacto byte a byte), fusión de
`abliterated-optimizer.json` antiguo —incluida una prueba genérica que recorre la plantilla de
OpenCode y de Pi y exige que **todas** sus claves acaben en el destino con su valor por defecto,
sin pisar las del usuario—, reinstalación v3-sobre-v3 sin backups nuevos, `--uninstall`
borrando la huella, y `--clean-packages` (con y sin `--dry-run`) sobre carpetas v1/v2 falsas.

Para probar el instalador sin escribir:

```powershell
node install.mjs --opencode --opencode-dir "$env:TEMP\oc-prueba" --dry-run --no-auto
```

### Pruebas end-to-end (OpenCode real y Claude en vivo)

Ejecutadas con `opencode --standalone` y `XDG_CONFIG_HOME` aislado:

| Caso | Resultado |
|---|---|
| Modelo abliterated + herramienta de trabajo | Bloquea y delega en `executor-deepseek`; el hijo ejecuta. |
| Delegación reescrita (`general` → `executor-deepseek`) | Hijo real con `refuseless/deepseek-v4.1-flash-fast`. |
| Modelo normal (`qwen4-35b`) | Ejecuta sin bloquear. |
| Regla `modelo` | Bloqueo y ejecución en el modelo destino. |
| Regla `externo` sin MCP `t3-code` | Cae al `fallback` (o al subagente de reserva si no lo hay) y lo explica. |
| Subagentes | Sin bloqueos anidados. |
| Nombre de la tool de trabajo | En 2.5.1 es `shell` (no `bash`); el bloqueo la cubre igual. |
| Claude `claudeAgent` + alias `opus`/`sonnet`/`haiku` | Funciona. |
| Claude `claudeAgent/` (sin `model`) | Funciona: se omite el campo. |
| Claude `model: ""` | Rechazado (por eso se omite). |
| Claude `driverType` | Ignorado; la clave real es `driverKind` (opcional). |
| `parent_not_active` | Reintentar una vez funciona. |
| Tarea programada | Registrada con `LogonType S4U`, batería OK, `LastTaskResult = 0`. |
| `.exe` aislado | Copiado solo a `%TEMP%`, `--help` y arranque OK. |

### Límites conocidos

- **S4U necesita administrador.** Sin privilegios se registra `Interactive` (requiere sesión
  abierta) o, como último recurso, `schtasks` (sin batería).
- **El `.exe` de Node SEA abre consola.** Para abrirlo sin ventana, usa `delegaciones.vbs`.
- **La interfaz está verificada por las suites y con capturas.** Las suites prueban API, token,
  Origin, mutaciones, la ayuda integrada (leyenda, los dos desplegables, ayuda contextual del
  modal y que los `aria-describedby` apuntan a nodos existentes) y la frescura del bundle. Las
  capturas de `docs/screenshots/` documentan el aspecto (claro/oscuro, estrecho, modal, validar,
  ajustes, «Cómo funciona», filas «por defecto» y vista previa).
- **Pi no acepta `model` por llamada.** Las reglas `modelo`/`externo` solo pueden apuntar a un
  subagente local (por `fallback`, por el subagente de reserva en `externo`, o por el `model:` de
  su `.md`).
- **Los ids de Claude** salen del manifiesto de T3: hoy trae slugs reales y `aliases`
  explícitos. El catálogo sólo lista slugs; los alias cortos (`opus`/`sonnet`/`haiku`/`fable`)
  siguen siendo válidos como referencias legacy y se normalizan a su slug antes de delegar.
- **La credencial de T3 Code** requiere `node:sqlite` (Node 22.5+); si no, usa
  `REFUSELESS_API_KEY`.
- **`bun` produce un binario distinto** (sin consola) al de Node SEA; el tamaño y el
  comportamiento de consola dependen de la vía usada.
- **El encadenado `abrir_ui` → `preview_open` está verificado estructuralmente, no end-to-end.**
  `preview_open` es una tool de T3 Code (no del servicio OpenCode) y las tools del plugin viven
  en el servicio: ambas acaban en el catálogo del modelo (de las tools MCP de T3, `mcp__t3-code__*`,
  vive la transformación `subagent` → `delegate_task`, y `proponer_plan` aparece en el chat de T3),
  pero no se ha probado con un chat real de T3. Además T3 puede exponer sus tools en modo
  *deferred* (solo `tool_search`/`tool_call` declaradas directamente), en el que `preview_open`
  requeriría un paso extra. Por eso `abrir_ui` devuelve la URL **siempre**: si `preview_open` no
  está al alcance, la URL se entrega al usuario (abrir a mano / marcar en el navegador).

---

<a id="problemas"></a>
## Solución de problemas

| Síntoma | Causa probable | Arreglo |
|---|---|---|
| No aparecen los modelos nuevos | La interfaz cachea, o el refresco no corrió | `node install.mjs --refresh` y reinicia OpenCode/Pi (o Refresh en T3 Code). Revisa `keySource`. |
| `no encontré ninguna credencial` | Sin `--api-key`, sin `REFUSELESS_API_KEY`, sin credencial en T3 Code | Define `REFUSELESS_API_KEY` o pasa `--api-key`. |
| La delegación no salta | El modelo no coincide: alias ≠ id, o `enabled: false` | Revisa `node install.mjs --status`; añade el par/regla por **id y alias**; comprueba `proveedor` y `marca`. |
| Se bloquea pero no reescribe el agente | `respetarAgentes` incluye ese agente, o ya es el destino | Quita el agente de `respetarAgentes`; revisa la regla. |
| `delegate_task` no existe | El MCP `t3-code` no está cargado en esa petición | Carga el MCP o define `fallback` en la regla `externo`. |
| `parent_not_active` | Error transitorio del proveedor externo | Reintenta la misma llamada **una vez**. |
| `Tool is not available for this request` | Se intentó usar el nombre corto de una tool MCP | No edites el plugin: ya resuelve el nombre real del catálogo; actualiza a esta versión. |
| El CLI escribió en `~/.config/opencode` y no en mi carpeta | Se omitió `--dir` (el CLI usa la config por defecto) | Usa `--dir .`; la versión actual ya avisa por `stderr` con la ruta real. |
| `delegations.json no es JSON válido` (exit 1) | JSON corrupto: el CLI **no** lo pisa | Corrige el fichero o restaura un `.bak-<timestamp>`. |
| La tarea programada no se ejecuta | Registrada como `Interactive` sin sesión, o batería desactivada | `node install.mjs --status`; si hace falta S4U, ejecuta `node install.mjs --auto` **como administrador**. |
| La UI responde `401` | Falta el token en la URL (o cambiaste de `delegations-ui.json`) | Abre la URL completa con `?t=...` que imprime al arrancar, o lee el token de `<config>\delegations-ui.json`. Si perdiste la URL: `node delegations-ui.mjs --reset-token` regenera token y puerto. |
| La UI no arranca al abrir T3 Code | Falta el lanzador, o `autoUi: false`, o el puerto está ocupado por otro proceso | Comprueba que existe `<config>\delegations-ui.mjs`; arránpala a mano (`node delegations-ui.mjs`) y fija `autoUi: true` en `abliterated-optimizer.json`. |
| `403 Host/Origin no permitido` | Acceso por otro host/proxy | Usa `http://127.0.0.1:<puerto>`. |

---

<a id="desinstalar"></a>
## Desinstalar

```bash
node install.mjs --uninstall
```

Elimina el plugin/extensión, `abliterated-optimizer.json`, `delegations.mjs`/`.cmd`/`.json`,
`delegations-ui.mjs`, los módulos de `lib/` (`delegaciones-core`, `hilos`, `contexto`,
`planes`), `ui/` (servidor y estáticos), el skill `skills/manage-delegations/SKILL.md`,
`coordination.mjs`/`.cmd`/`COORDINATION.md`, los archivos `executor*.md`, la huella
`abliterated-optimizer.version.json`, el hook de Claude, el MCP `delegaciones` de T3 (solo si apunta
a esta instalación) y el refresco automático (tarea programada / cron y `~/.refuseless-models`),
haciendo copia de seguridad `.bak-*` previa.
**No borra tus modelos** en `opencode.json` ni `models.json`, ni tus planes en `plans/` /
`session-context.json`, ni el estado de usuario de la UI (`delegations-ui.json`,
`tools-catalog.json`): si vuelves a instalar, recuperarás la misma URL.

**Solo toca lo global en la instalación real.** Con `--opencode-dir`/`--pi-dir` (destino
personalizado) o `--dry-run`, el instalador **no** borra `~/.refuseless-models`, no toca la
tarea programada y, al instalar, tampoco la crea: así una prueba en una carpeta temporal no
reprograma el equipo. Para forzarla, ejecuta `node install.mjs --auto` explícitamente.

---

<a id="msi"></a>
## ¿Y un instalador `.msi`?

No hay: el binario es **portable** a propósito (un solo fichero, sin registro ni
desinstalador). Si necesitas un MSI, se puede envolver `dist/delegaciones.exe` con
[WiX](https://wixtoolset.org/) o [Inno Setup](https://jrsoftware.org/isinfo.php) en unos
minutos; no se incluye para no atar el paquete a una cadena de herramientas de Windows.

---

<a id="estructura"></a>
## Estructura del repo

Ficheros versionados (los generados están en `.gitignore`):

```
install.mjs                     instalador (modelos, plugin, subagentes, reglas, UI, refresco)
package.mjs                  genera dist/t3-orchestrator-optimizer-<version>/ + .zip portable
install.cmd                    lanzador de un clic para Windows (comprueba Node y ejecuta)
install.sh                     lanzador de un clic para macOS/Linux (chmod +x)
package.json                    metadatos npm (versión, engines >=18, bin `delegar`, files)
LICENSE                         licencia MIT
refresh-models.mjs              CLI de refresco de modelos (también se copia a ~/.refuseless-models)
delegations.mjs                CLI de reglas de delegación (delegations.json)
delegations.cmd                wrapper de Windows para el CLI anterior
delegations-ui.mjs             arranca la interfaz visual (servidor local + navegador)
build-exe.mjs                   compila dist/delegaciones.exe (bun o Node SEA)
build-exe.cmd                   doble clic para compilar
README.md                       presentación, instalación, T3 Code y desinstalación (inglés)
README.es.md                    lo mismo en español
REFERENCIA.md                   este documento (referencia completa)
SECURITY.md                     qué datos toca, dónde guarda la clave y cómo avisar de un fallo
CHANGELOG.md                    cambios por versión
CONTRIBUTING.md                 cómo contribuir (personas y agentes)
COORDINATION.md                 guía del bloqueo por ruta entre agentes
coordination.mjs                CLI de bloqueos por ruta (evita que dos agentes se pisen)
coordination.cmd                wrapper de Windows para el CLI anterior
.gitignore                      ignora dist/, ui/public.generated.mjs, *.bak-*, *.tmp-*,
                                .refuseless-models.json, *.log, node_modules/ y .coordination/

lib/delegations-core.mjs       núcleo compartido: reglas, validación, ajustes, catálogo, rechazo
lib/context.mjs                estado por sesión (destino fijo + índice del plan)
lib/plans.mjs                  plan en ficheros .md (una tarea = un .md) + manifiesto
lib/threads.mjs                   lectura de hilos de T3 Code y sesiones de OpenCode
lib/plan-t3.mjs                 vigía de planes de hilos de T3 de cualquier proveedor (clave t3:<hilo>)
mcp/delegations-mcp.mjs        servidor MCP «delegaciones» (plan en cualquier hilo de T3)
hooks/claude-plan-hook.mjs      hook PreToolUse de Claude Code (planificarSiempre en hilos de Claude)
lib/refuseless-models.mjs       núcleo: clave, API, mapeo a OpenCode/Pi, fusión y poda
lib/capabilities.mjs             mapa de capacidades de los modelos (capabilities.json)
lib/t3-native.mjs               compara el panel nativo compilado con el T3 instalado

opencode/plugins/abliterated-optimizer.js   plugin de OpenCode
opencode/abliterated-optimizer.json         ajustes por defecto (pares y paresPorDefecto por alias e id)
opencode/delegations.json                reglas de ejemplo (vacío)
opencode/agents/executor.md               subagente genérico
opencode/agents/executor-deepseek.md      subagente DeepSeek normal
opencode/agents/executor-qwen4.md         subagente Qwen normal
opencode/agents/executor-kimi.md          subagente Kimi normal
opencode/skills/manage-delegations/SKILL.md
                                          skill: gestionar la delegación desde el chat (se copia a <config>/skills/)

pi/extensions/abliterated-optimizer.ts      extensión de Pi
pi/extensions/subagent/index.ts           tool `subagent` de Pi
pi/extensions/subagent/agents.ts          descubrimiento de agentes de Pi
pi/abliterated-optimizer.json               ajustes por defecto para Pi
pi/agents/executor.md                     subagente genérico
pi/agents/executor-deepseek.md            subagente DeepSeek normal
pi/agents/executor-qwen4.md               subagente Qwen normal
pi/agents/executor-kimi.md                subagente Kimi normal

ui/server.mjs                   servidor HTTP local de la interfaz (token, 127.0.0.1)
ui/public/index.html            página (pestañas Reglas, Ajustes del plugin, Modelos y agentes, Conversaciones y Destinos)
ui/public/app.js                lógica de la página (sin frameworks)
ui/public/styles.css            estilos (claro/oscuro, sin CDN)
ui/public.generated.mjs         GENERADO en el build: estáticos embebidos para el .exe
t3/frontend-t3.mjs              copia la interfaz de T3 Code a t3-frontend con «Delegaciones» integrado
t3/delegations-t3.js           script inyectado en T3: entrada en el lanzador, panel y tema
t3/native/build.mjs         compila T3 con «Delegaciones» como superficie nativa
t3/native/surface.patch      cambios sobre ficheros de T3 (store, lanzador, pestaña, traducciones)
t3/native/DelegationsPanel.tsx panel React de la superficie nativa

tests/smoke.mjs                 CLI + instalador + contrato de salida
tests/plugin-smoke.mjs          plugin de OpenCode (contrato 2.5.1)
tests/ui-smoke.mjs              interfaz (API, token, mutaciones)
tests/t3-smoke.mjs              integración en T3 Code (asar, sincronización, inyección)
tests/pi-smoke.mjs              extensión de Pi
tests/coordinacion-smoke.mjs    bloqueos por ruta entre agentes
tests/hilos-smoke.mjs           hilos de T3 Code y sesiones de OpenCode
tests/migration-smoke.mjs       detección y sustitución de instalaciones v1/v2
tests/plan-t3-smoke.mjs         planes en hilos de T3 de cualquier proveedor (MCP, vigía, hook)
tests/capacidades-smoke.mjs     mapa de capacidades de los modelos
tests/audit-watchdog-smoke.mjs auditoría del vigía de planes
tests/t3-native-smoke.mjs       detección de versión y reconstrucción del panel nativo

docs/screenshots/                  capturas de la interfaz con datos de demostración (ver «Capturas»)
docs/t3-thread-research.md  notas técnicas: cómo T3 Code crea y sigue los subagentes

dist/                           artefactos de compilación y paquetes portables (ignorado por git):
                                delegaciones.exe, delegaciones.vbs, sea-main.cjs,
                                sea-config.json, sea-prep.blob y
                                t3-orchestrator-optimizer-<version>/ + .zip (package.mjs)
```

---

<a id="licencia"></a>
## Licencia y estado

- **Estado:** funcional y en uso. Versión **3.0.0** (ver `package.json`). Las doce suites
  (`npm run test:all`) pasan en verde.
- **Licencia:** [MIT](LICENSE).
- **Compatibilidad probada:** OpenCode 2.5.1, `pi-coding-agent` 1.10 y T3 Code de escritorio
  (Windows). La API de plugins puede cambiar entre versiones mayores; las suites de `tests/` son
  la referencia de lo que se espera.
- Proyecto independiente: no está afiliado a OpenCode, Pi, T3 Code, Refuseless ni Anthropic.
