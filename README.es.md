# t3-orchestrator-optimizer

[English](README.md) · **Español**

[![Licencia: MIT](https://img.shields.io/badge/licencia-MIT-blue.svg)](LICENSE)
![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-339933.svg)
![Sin dependencias](https://img.shields.io/badge/dependencias-0-brightgreen.svg)
![OpenCode · Pi · T3 Code](https://img.shields.io/badge/para-T3%20Code%20%C2%B7%20OpenCode%20%C2%B7%20Pi-6f42c1.svg)
![Proveedor: Refuseless](https://img.shields.io/badge/proveedor-Refuseless-orange.svg)

**Abarata el uso de los modelos *abliterated* («sin censura»).** Los modelos abliterated de
[Refuseless](https://refuseless.com) son las versiones **sin censura** de los modelos normales:
cuestan bastante más por token que sus gemelos «normales» (censurados, estándar), que hacen
exactamente el mismo trabajo por una fracción del precio. Con este optimizador, el modelo
abliterated **solo planifica y coordina**, y todo el trabajo que
gasta tokens (leer ficheros, editar, ejecutar comandos, MCPs…) se delega automáticamente en el
modelo normal equivalente, más barato, en otro subagente o en otro proveedor de T3 Code (Claude,
Codex…). Incluye reglas por modelo, una interfaz web local, planes de tareas que tú confirmas
antes de ejecutarse e integración en T3 Code.

> [!IMPORTANT]
> **Dos requisitos antes de empezar:**
>
> 1. **Por ahora solo funciona con [Refuseless](https://refuseless.com).** Los modelos, las
>    parejas abliterated → normal y la clave de API son los de Refuseless. Con modelos de otros
>    proveedores no se bloquea ni se delega nada (aunque sí pueden ser el *destino* de una
>    delegación).
> 2. **Necesitas [OpenCode](https://opencode.ai) instalado.** El optimizador es, ante todo, un
>    plugin de OpenCode: T3 Code ejecuta los modelos de Refuseless a través de su proveedor
>    OpenCode, y las reglas, la interfaz y los planes viven en la carpeta de OpenCode. Sin
>    OpenCode no funciona en T3 Code. (La única excepción es Pi, que tiene su propia extensión con
>    menos funciones.)

> [!NOTE]
> **Idioma.** El código, la documentación para desarrolladores y la referencia técnica completa
> ([REFERENCE.md](REFERENCE.md)) están en inglés. La interfaz sigue el idioma de T3 Code (ver
> [Idioma de la interfaz](#idioma)); las capturas de abajo muestran la versión en español.

![Pestaña Reglas de la interfaz](docs/screenshots/es/ui-01-rules-light.png)

---

## Índice

1. [Por qué: cuánto se ahorra](#ahorro)
2. [Cómo funciona](#como-funciona)
3. [Qué incluye](#que-incluye)
4. [Requisitos](#requisitos)
5. [Instalación](#instalacion)
6. [La clave de Refuseless](#clave)
7. [Integración en T3 Code](#t3-code)
8. [Uso diario](#uso)
9. [Desinstalación](#desinstalacion)
10. [Privacidad y seguridad](#seguridad)
11. [Solución de problemas](#problemas)
12. [Desarrollo y pruebas](#desarrollo)
13. [Idioma de la interfaz](#idioma)
14. [Licencia](#licencia)

La **referencia técnica completa** (todas las opciones, ficheros, flujos y límites) está en
[REFERENCE.md](REFERENCE.md), en inglés.

---

<a id="ahorro"></a>
## Por qué: cuánto se ahorra

En un agente de código, la mayor parte de los tokens no los gasta «pensar», sino **trabajar**: el
contenido de los ficheros que se leen, la salida de los comandos, los resultados de las
herramientas… Todo eso entra en el contexto del modelo que ejecuta la herramienta. Si ese modelo
es el abliterated, pagas su tarifa por cada línea leída.

Con el optimizador, ese trabajo va a parar al contexto del **modelo normal**, y el abliterated
solo ve el plan y los resúmenes que le devuelven los subagentes. Precios de la API de Refuseless
(USD por millón de tokens, diciembre de 2026; cambian con el tiempo, y la pestaña **Capacidades**
de la interfaz enseña los actuales):

| Modelo abliterated (orquesta) | Entrada / salida | Delega por defecto en | Entrada / salida | Entrada más barata |
|---|---|---|---|---|
| `deepseek-v4.1-flash-abliterated` | 0,11 / 0,38 | `deepseek-v4.1-flash-fast` | 0,014 / 0,09 | ≈ 8× |
| `kimi-k3.1-pro-abliterated` | 1,40 / 2,80 | `kimi-k3.1-pro` | 0,25 / 2,50 | ≈ 5,6× |
| `glm-5.3-abliterated` | 1,00 / 2,00 | `deepseek-v4.1-flash-fast` | 0,014 / 0,09 | ≈ 70× |
| `glm-5.3-flash-abliterated` | 0,12 / 0,50 | `glm-5.3-flash` (su gemelo) | — | su gemelo |
| `qwen4-35b-abliterated` | 0,05 / 0,16 | `qwen4-35b` | 0,04 / 0,14 | ≈ 1,25× |

**Matiz de DeepSeek.** El par que viene configurado manda el trabajo a `deepseek-v4.1-flash-fast`
(la versión 1017), que es lo más barato: ≈ 8×. Su **gemelo exacto** es
`deepseek-v4.1-flash-1214` (0,04 / 0,12): delegar en él daría un ahorro de ≈ 2,75×, menos que con
el `-fast`, así que se mantiene el `-fast` como destino por defecto. Si prefieres fidelidad de
modelo sobre precio, crea una regla que apunte a `model:refuseless/deepseek-v4.1-flash-1214`.

**Matiz de Qwen.** `qwen4-35b-abliterated` apenas se abarata (≈ 1,25×): el precio del gemelo
normal es casi el mismo, así que el ahorro real en Qwen es pequeño.

**Parejas automáticas.** Cada vez que se refresca la lista de modelos (al arrancar T3 y en la tarea
de cada 6 h) se recalculan solas las parejas de **todos** los modelos `*-abliterated`: se busca su
gemelo normal exacto (`X-abliterated` → `X`); si no existe, el más barato de su familia y, si
tampoco, el más barato de los disponibles. Un modelo nuevo tiene pareja sin tocar nada. Las parejas
escritas a mano en los ajustes mandan sobre las automáticas.

Cuánto ahorras en total depende de cuánto trabajo delegue cada conversación, pero cuanto más lee
y ejecuta el agente, más se nota. Además puedes delegar tareas concretas en otros proveedores de
T3 Code (por ejemplo, en tu suscripción de Claude) con una regla `external`.

### Por qué el subagente arranca sin el contexto completo

El ahorro no viene solo de «usar un modelo más barato», sino de **no darle al modelo caro todo lo
que ha pasado en la conversación**. Delegar a un subagente que **no tiene el contexto completo**
tiene estas ventajas:

- **Contexto nuevo y limpio.** El subagente arranca con contexto fresco: el modelo principal le
  pasa un prompt concreto con lo mínimo necesario, no reenvía la conversación entera ni los
  ficheros que ya ha leído. Así el trabajo caro no se arrastra de un turno a otro.
- **Las salidas caras se quedan en el subagente.** El contenido de los ficheros, la salida de los
  comandos y los resultados de las herramientas se leen y se procesan **en el modelo barato**, y no
  entran en el contexto del modelo principal, que es el caro (los abliterated cuestan entre ≈ 5× y
  ≈ 70× más por token que su gemelo normal, según la tabla de arriba).
- **El contexto del principal se mantiene pequeño y enfocado.** Quedaría dedicado a **planificar,
  coordinar y sintetizar** —decidir qué hacer, a quién delegarlo y qué conclusión sacar—, que es
  justo lo que exige criterio. Cada turno paga así menos tokens del modelo caro.
- **Vías en paralelo sin multiplicar el coste.** Varias subtareas pueden ejecutarse a la vez en
  subagentes distintos: se obra en paralelo, pero el gasto del modelo principal no se multiplica,
  porque su contexto sigue siendo pequeño.
- **Plan B acotado.** Si un subagente se atasca o se niega a hacer la tarea, solo ese punto se
  relanza con el modelo abliterated (o con el plan B de la regla) y el resto del trabajo sigue en
  el modelo barato. El desbloqueo es local, no global.

En resumen: el subagente recibe **instrucciones concretas y el contexto mínimo**, y por eso
delegar es mucho más barato que hacer el trabajo tú mismo con todo el historial delante. El
modelo principal deja de ser el que lee, busca y ejecuta, y pasa a ser el que decide.

<a id="como-funciona"></a>
## Cómo funciona

```mermaid
flowchart LR
    U[Tu petición] --> O["Sesión principal<br/>modelo abliterated"]
    O -- "read / edit / shell / MCP" --> B{{"Plugin: bloqueado<br/>«delega esto»"}}
    B --> R{"¿Qué destino?"}
    R -- "1. tu regla del modelo" --> D
    R -- "2. pareja por defecto" --> D
    R -- "3. marca «abliterated»" --> D
    D["Destino"] --> A["Subagente local<br/>(executor-deepseek…)"]
    D --> M["Mismo agente,<br/>otro modelo"]
    D --> X["Otro proveedor de T3 Code<br/>(Claude, Codex…)"]
```

1. Eliges como modelo principal uno **abliterated** de Refuseless (por ejemplo
   `refuseless/deepseek-v4.1-flash-abliterated`).
2. Cuando intenta usar una herramienta de trabajo, el plugin la **bloquea** y le indica a quién
   delegarla. Las herramientas de coordinación (`todowrite`, `question`, el plan…) siguen libres.
3. El destino sale, por este orden, de **tu regla para ese modelo**, de la **pareja por defecto**
   (abliterated → su gemelo normal) o del subagente genérico `executor`.
4. Con cualquier **modelo normal** u otro proveedor no se bloquea nada: todo funciona como
   siempre. Los subagentes nunca se bloquean.

Hay tres formas de delegar (los «tipos» de regla):

| Tipo | En la interfaz | Qué hace | Ejemplo de destino |
|---|---|---|---|
| `agent` | Usar un perfil | Delega en un subagente local | `executor-qwen4` |
| `model` | Cambiar solo el modelo | Mismo agente, con otro modelo | `refuseless/deepseek-v4.1-flash-fast` |
| `external` | Salir a otro proveedor | Abre un hilo en otro proveedor de T3 Code (`delegate_task`) | `claudeAgent/claude-opus-5-5` |

<a id="que-incluye"></a>
## Qué incluye

- **Plugin de OpenCode** y **extensión de Pi** que aplican la delegación, releen la configuración
  en caliente (sin reiniciar) y se pausan con `node install.mjs --disable`.
- **Reglas por modelo** (`delegations.json`) gestionables desde la interfaz o con el CLI
  `delegations.mjs`.
- **Interfaz web local** (`http://127.0.0.1:7801`, con token): reglas, ajustes, modelos,
  destinos, conversaciones de T3 Code y planes de tareas. Arranca y se apaga sola junto a T3 Code.
- **Planes de tareas** («Planificar antes de ejecutar»): el orquestador propone un plan, tú eliges
  el destino de cada tarea y lo confirmas; cada tarea es un fichero `.md` editable.
- **Selector de destino por conversación** (opcional): en el primer turno pregunta a quién delegar.
- **Respaldo ante rechazos**: si un subagente se niega a hacer la tarea, se reintenta con un plan B.
- **Respaldo ante modelos caídos**: si el modelo destino devuelve `503 model_unavailable`, se
  detecta como fallo del proveedor, ese modelo queda en cuarentena unos minutos y se reintenta la
  tarea en un destino sano (plan B o un subagente cuyo modelo funcione), avisando en la sesión.
- **Parejas automáticas** para todos los modelos `*-abliterated`, recalculadas en cada refresco de
  modelos (también al arrancar T3): un modelo nuevo encuentra su gemelo normal sin configurar nada.
- **Integración en T3 Code**: servidor MCP `delegations`, panel «Delegaciones» en la barra lateral
  y hook de Claude Code.
- **Modelos siempre al día**: la lista de modelos de Refuseless se lee de su API y se refresca
  al arrancar T3 y cada 6 horas (tarea programada en Windows, `cron` en macOS/Linux).
- **Cero dependencias**: solo módulos de Node. Sin `npm install`.

| | |
|---|---|
| ![Conversaciones](docs/screenshots/es/ui-07-conversations.png) | ![Plan de tareas](docs/screenshots/es/ui-08-plan.png) |
| **Conversaciones** de T3 Code | **Plan de tareas** con destino por tarea |
| ![Nueva regla](docs/screenshots/es/ui-04-external-modal.png) | ![Tema oscuro](docs/screenshots/es/ui-02-rules-dark.png) |
| Alta de una regla «Salir a otro proveedor» | Tema oscuro |

---

<a id="requisitos"></a>
## Requisitos

| Requisito | Detalle |
|---|---|
| **Node.js 18+** | Recomendado **22.5+**: hace falta `node:sqlite` para leer la credencial que guarda T3 Code y para la pestaña Conversaciones. |
| **OpenCode 2.x** | **Obligatorio** (salvo que solo uses Pi). Probado en 2.5.1. T3 Code ejecuta los modelos de Refuseless a través de su proveedor OpenCode, así que el instalador lo instala si falta (`npm install -g @opencode/cli`) y activa el proveedor OpenCode en T3 (`--no-opencode-cli` lo omite). |
| **T3 Code** (recomendado) | App de escritorio. Si está instalada, el instalador prepara la integración. |
| **Pi 1.9+** (opcional) | Probado en `pi-coding-agent` 1.10. Solo con `--pi` o `--all`. Alternativa a OpenCode con menos funciones (sin selector de destino, planes ni respaldo ante rechazos). |
| **Cuenta de Refuseless** | **Obligatoria**: por ahora es el único proveedor de modelos compatible. Ver [La clave de Refuseless](#clave). |
| Sistema | Windows, macOS o Linux. La integración visual en T3 Code está probada en Windows. |

---

<a id="instalacion"></a>
## Instalación

### Desde el repositorio

Antes de nada, instala [OpenCode](https://opencode.ai) y, si usas T3 Code, comprueba que su
proveedor **OpenCode** está activo (*Settings → Providers*).

```bash
git clone https://github.com/alejandroxv/t3-orchestrator-optimizer.git
cd t3-orchestrator-optimizer

node install.mjs --dry-run --no-auto   # opcional: ver qué haría, sin escribir nada
node install.mjs                       # instalar
```

Después, **reinicia OpenCode / T3 Code** (o en T3: *Settings → Providers → Refresh*) y elige un
modelo abliterated de Refuseless como modelo de la conversación.

Por defecto el instalador detecta qué tienes (OpenCode en `~/.config/opencode`, Pi en
`~/.pi/agent`) y, si no encuentra nada, instala solo OpenCode. Opciones habituales:

```bash
node install.mjs --opencode            # solo OpenCode (y T3 Code)
node install.mjs --pi                  # solo Pi
node install.mjs --all                 # OpenCode + Pi
node install.mjs --api-key TU_CLAVE    # instalar y guardar la clave de Refuseless
node install.mjs --offline             # sin red: usa la lista de modelos incluida
node install.mjs --no-t3               # sin integración en T3 Code
node install.mjs --no-t3-panel         # prepara el panel pero no cambia T3 a él
node install.mjs --status              # estado, reglas, versión y último refresco
node install.mjs --help                # todas las opciones
```

En Windows también puedes hacer doble clic en `install.cmd`; en macOS/Linux,
`chmod +x install.sh && ./install.sh`. Ambos comprueban que hay Node y pasan los argumentos a
`install.mjs`.

### Actualizaciones

Al abrir un hilo de T3 Code, el plugin mira (como mucho cada 12 horas) si hay una
[versión publicada](https://github.com/alejandroxv/t3-orchestrator-optimizer/releases) más nueva y
pregunta si quieres instalarla; tus reglas y ajustes se conservan. A mano (la única forma en Linux):

```bash
node ~/.config/opencode/delegations.mjs update            # --dry-run solo comprueba
```

`"checkUpdates": false` en `abliterated-optimizer.json` desactiva la comprobación automática.

### Paquete portable (otro PC, sin git)

```bash
node package.mjs    # genera dist/t3-orchestrator-optimizer-<versión>.zip
node package.mjs --out ../builds --force   # otra carpeta de salida, sobrescribiendo un paquete anterior
node package.mjs --no-zip                  # solo la carpeta, sin comprimir
```

Copia el ZIP al otro equipo, descomprímelo y ejecuta `install.cmd` (Windows) o `./install.sh`.
El ZIP no lleva tests, datos tuyos ni credenciales.

### Qué toca el instalador

Todo con copia de seguridad `.bak-<fecha>` antes de modificar un fichero existente:

| Dónde | Qué |
|---|---|
| `~/.config/opencode/` | Proveedor `refuseless` en `opencode.json`, plugin, subagentes `executor*.md`, ajustes, reglas, CLI, interfaz web, MCP y hook |
| `~/.pi/agent/` | Solo con `--pi`/`--all`: proveedor en `models.json`, extensión, subagentes y ajustes |
| `~/.t3/userdata/settings.json` | Registra el servidor MCP `delegations` (sin tocar tus otros servidores; sustituye la entrada `delegaciones` antigua de esta instalación) |
| `~/.claude/settings.json` | Añade un hook `PreToolUse` (conserva tus otros hooks) |
| `~/.refuseless-models/` | Copia del script de refresco + tarea programada `Refuseless-Models-Refresh` (o línea de `cron`) |

> **Nombres de ficheros.** Los artefactos internos se llaman ahora en inglés, en línea con el
> código: `abliterated-optimizer.js`/`.json` (plugin y ajustes), `delegations.json` (reglas),
> `delegations.mjs` (CLI), `session-context.json`, `capabilities.json`, `destinations.json`,
> `delegations-ui.json` y la carpeta `plans/`. Si venías de una versión anterior (nombres en
> español: `delegar-abliterated.*`, `delegaciones.json`, `contexto-sesion.json`,
> `capacidades.json`, `planes/`), el instalador y el propio plugin **migran** los ficheros al
> arrancar y aceptan las claves antiguas de la configuración durante la transición; no pierdes
> reglas, planes ni ajustes.

Tus reglas (`delegations.json`), tus modelos añadidos a mano y el resto de tus ajustes **nunca se
pisan**. Si ya tenías una versión anterior (v1/v2), se detecta y se sustituye conservando tus datos.

---

<a id="clave"></a>
## La clave de Refuseless

La clave **no se escribe en `opencode.json`** (allí queda `{env:REFUSELESS_API_KEY}`). Se busca, por
este orden:

1. `--api-key CLAVE` al ejecutar el instalador o el refresco;
2. la variable de entorno `REFUSELESS_API_KEY`;
3. la credencial que **T3 Code / OpenCode ya tienen guardada** (requiere Node 22.5+);
4. `auth.json` de OpenCode;
5. `models.json` de Pi.

Si ya añadiste Refuseless como proveedor en T3 Code, no tienes que hacer nada. Si no, la **configuración
inicial** pregunta el proveedor de OpenCode (de momento solo Refuseless) y su clave: al instalar desde una
terminal o al abrir Delegaciones (panel de T3 o interfaz web). La clave se comprueba, se guarda y se
actualiza la lista de modelos. Después pregunta si reiniciar T3 Code para aplicar los cambios. Para cambiarla:
**Delegaciones → Ajustes → Clave de Refuseless**, o desde la terminal:

```bash
node install.mjs --set-key TU_CLAVE   # la verifica contra la API y la guarda
```

Se guarda en `auth.json` (OpenCode), `models.json` (Pi) y como variable de usuario
`REFUSELESS_API_KEY` (`setx` en Windows; `export` en tu perfil de shell en macOS/Linux). Con
`--no-env` no se toca el entorno. Una clave rechazada por la API aborta la instalación.

---

<a id="t3-code"></a>
## Integración en T3 Code

T3 Code lanza OpenCode por debajo, así que **el plugin funciona en T3 sin hacer nada más** en
cuanto reinicias T3. Además hay cuatro piezas opcionales, de menos a más integración:

### 1. Servidor MCP `delegations` (automático)

Da a **todos** los agentes de T3 (Claude, Codex, OpenCode, Pi…) las herramientas
`propose_plan`, `get_plan`, `list_destinations`, `mark_task` y `cancel_plan`, para que
cualquier hilo pueda llevar un plan de tareas. El instalador lo registra solo si detecta T3. Si lo
instalaste con `--no-mcp-t3`, o quieres hacerlo a mano, añade esto a
`~/.t3/userdata/settings.json` dentro de `mcpServers` (ajusta las rutas):

```json
"delegations": {
  "enabled": true,
  "transport": {
    "type": "stdio",
    "command": "C:\\Program Files\\nodejs\\node.exe",
    "args": ["C:\\Users\\TU_USUARIO\\.config\\opencode\\mcp\\delegations-mcp.mjs"],
    "env": []
  }
}
```

Usa la ruta **absoluta** de `node` (`where node` en Windows, `which node` en macOS/Linux).

### 2. Panel «Delegaciones» dentro de T3 (recomendado)

T3 permite cargar su interfaz desde una carpeta («Custom frontend»). El instalador prepara una
copia de la interfaz de T3 con «Delegaciones» añadido en `~/.config/opencode/t3-frontend` y
**hace que T3 la use solo**:

- Si T3 Code está **cerrado** mientras instalas, queda configurado en el momento.
- Si T3 Code está **abierto**, una ventana te pregunta si quieres reiniciar T3 ahora. Con *Sí*, T3
  se cierra, se configura el panel y T3 se vuelve a abrir solo (las conversaciones que estén
  trabajando en ese momento se interrumpen). Con *No*, se configura la próxima vez que cierres T3.
  T3 solo lee este ajuste al arrancar y lo sobrescribe mientras está abierto.

Después tienes:

- **«Delegaciones»** en el lanzador del panel derecho («Open a surface»), con tecla `G`;
- **`Ctrl+Alt+D`** para abrirlo o cerrarlo desde cualquier sitio.

Nunca sustituye un frontend personalizado tuyo, y lo hace una sola vez. Si vuelves con
*View → Restore Bundled Frontend*, no se vuelve a activar. El panel usa los colores del tema de
T3, y cuando T3 se actualiza, el plugin vuelve a sincronizar la carpeta solo.

Para hacerlo a mano: *View → Use Custom Frontend…* (o `Ctrl+K` → «Custom frontend») y elige
`~/.config/opencode/t3-frontend` (en Windows: `C:\Users\TU_USUARIO\.config\opencode\t3-frontend`).
Instala con `--no-t3-panel` para preparar la carpeta sin cambiar T3 a ella.
`node ~/.config/opencode/t3/frontend-t3.mjs --activate` lo vuelve a activar después de restaurar.

### 3. Panel nativo (avanzado)

En lugar de superponerse, «Delegaciones» puede ser una pestaña real del panel derecho (se cierra,
se reordena y se recuerda como las demás). Descarga el código de
T3 de la misma versión que tienes instalada (unos 150 MB) y sus dependencias. Solo hacen falta Node y
npm; si tienes **git** se usa, y entonces el parche se adapta mejor a versiones nuevas de T3. El
instalador ofrece compilarlo (`--native-panel` lo hace sin preguntar), o a mano:

```bash
node t3/native/build.mjs              # compila en ~/.config/opencode/t3-frontend-native
node t3/native/build.mjs --check      # ¿hay que reconstruir tras actualizar T3?
node t3/native/build.mjs --launch     # en segundo plano, con ventana de progreso (Windows)
```

Al terminar, T3 pasa a usar `~/.config/opencode/t3-frontend-native` solo (en el momento si T3 está
cerrado y, si no, cuando lo cierres). Cuando T3 se actualiza, el panel se recompila solo al abrir un hilo y la ventana se recarga al terminar (con `"autoRebuildPanel": false` en `abliterated-optimizer.json` pregunta antes). En Windows, una ventana muestra la recompilación: pasos, registro en directo, errores y un botón Reintentar. El panel nativo se compila desde un
clon de este repositorio: el ZIP portable no incluye `t3/native/`.

### 4. Hook de Claude Code (automático)

Con «Planificar antes de ejecutar» activado, el hook impide que un hilo de **Claude** en T3 edite o
ejecute nada hasta que haya un plan confirmado. Fuera de T3, o con el ajuste apagado, no hace nada.
Se omite con `--no-hook-claude`.

> Si en T3 configuras un `CLAUDE_CONFIG_DIR` propio para Claude, T3 deja de leer
> `~/.claude/settings.json` y el hook no se aplica: copia allí la entrada `PreToolUse`.

### Abrir la interfaz web

- Se arranca sola al abrir T3 (y se apaga con él). La URL con el token se imprime al arrancarla a
  mano y se guarda en `~/.config/opencode/delegations-ui.json`.
- A mano: `node ~/.config/opencode/delegations-ui.mjs` (abre el navegador). El plugin la arranca
  con `--watch-parent`, que la apaga cuando muere el servidor de OpenCode dueño.
- Desde el chat: pide «abre la interfaz de delegaciones»; la herramienta `open_ui` devuelve la
  URL y el agente puede abrirla en el navegador integrado de T3.
- Ejecutable (opcional, Windows): `node build-exe.mjs` compila la interfaz en un único
  `dist/delegations.exe` autocontenido que no necesita Node instalado.

---

<a id="uso"></a>
## Uso diario

**Reglas.** Lo más cómodo es la pestaña **Reglas** de la interfaz. Con el CLI:

```bash
cd ~/.config/opencode
node delegations.mjs list
node delegations.mjs add --model refuseless/qwen4-35b-abliterated --type agent --destination executor-qwen4
node delegations.mjs add --model refuseless/kimi-k3.1-pro-abliterated --type external \
     --destination claudeAgent/claude-opus-5-5 --fallback agent:executor-kimi
node delegations.mjs disable --model refuseless/qwen4-35b-abliterated
node delegations.mjs validate
```

**Planes de tareas.** Activa «Planificar antes de ejecutar» en *Ajustes*. El orquestador tendrá que
proponer un plan (`propose_plan`); lo revisas en *Conversaciones → Plan de tareas*, eliges el
destino de cada tarea y pulsas **Ejecutar plan**. Las tareas se lanzan como subagentes de T3 y su
estado se sigue solo. Un plan se puede reabrir desde la misma vista para editarlo de nuevo.

**Desde el chat** (OpenCode / T3): el plugin registra además `list_rules`, `list_destinations`,
`list_capabilities`, `set_rule_enabled`, `set_destination` y `open_ui`, para que pidas al agente
ver o cambiar la configuración sin salir del hilo.

**Agentes trabajando en la misma carpeta.** `node coordination.mjs claim <rutas> --agent NOMBRE`
pone un bloqueo por ruta en disco (`release`, `status`, `run`, `clean`; opciones `--wait`,
`--force`, `--note`, `--no-pid`, `--all`). Ver [COORDINATION.md](COORDINATION.md) (en inglés).

> **Los nombres antiguos siguen funcionando.** Las versiones anteriores usaban nombres públicos en
> español: servidor MCP `delegaciones` y herramientas `proponer_plan`, `ver_plan`, `marcar_tarea`,
> `cancelar_plan`, `ver_destinos`; herramientas del plugin `abrir_ui`, `ver_reglas`,
> `ver_capacidades`, `activar_regla`, `fijar_destino`; rutas como `/api/estado` o
> `/api/sesion/:id/plan/confirmar`; opciones como `--agente`, `--forzar`, `--salida`, `--sin-zip`
> o `--vigilar-padre`; `dist/delegaciones.exe`. Todos se siguen aceptando como alias, y los ficheros
> de datos escritos por versiones anteriores se siguen leyendo.

**Pausar o reactivar** la delegación al instante, sin reiniciar:

```bash
node install.mjs --disable
node install.mjs --enable
```

**Actualizar.** `git pull` y vuelve a ejecutar `node install.mjs`: detecta la instalación anterior y
la sustituye conservando reglas, planes y ajustes.

---

<a id="desinstalacion"></a>
## Desinstalación

1. **Cierra T3 Code** si usas el panel: así el desinstalador devuelve T3 a su interfaz original
   solo. Con T3 abierto, usa antes *View → Restore Bundled Frontend*.
2. Ejecuta el desinstalador desde la carpeta del repositorio:

   ```bash
   node install.mjs --uninstall          # OpenCode (y T3 Code)
   node install.mjs --uninstall --all    # OpenCode + Pi
   ```

   Quita el plugin y la extensión, los subagentes, el CLI, la interfaz, el servidor MCP de T3, el
   hook de Claude, la tarea programada de refresco y `~/.refuseless-models`, dejando copia
   `.bak-*` de lo que borra.

**Lo que se conserva a propósito** (por si reinstalas) y cómo quitarlo si quieres una limpieza total:

| Qué queda | Dónde | Cómo quitarlo |
|---|---|---|
| Modelos de Refuseless | `provider.refuseless` en `opencode.json`; `providers.refuseless` en `models.json` de Pi | Borra esa entrada a mano |
| Tus planes y estado de la UI | `plans/`, `session-context.json`, `destinations.json`, `capabilities.json`, `delegations-ui.json`, `tools-catalog.json` en `~/.config/opencode` | Bórralos |
| Panel nativo compilado | `~/.config/opencode/t3-frontend-native` y la caché `%LOCALAPPDATA%\delegations-t3` | Borra las carpetas |
| Copias de seguridad | `*.bak-*` junto a cada fichero modificado | Bórralas cuando ya no las necesites |
| Clave guardada | `auth.json` (entrada `refuseless`) y `models.json` de Pi | Borra la entrada |
| Variable de entorno | `REFUSELESS_API_KEY` | Ver abajo |

```powershell
# Windows
[Environment]::SetEnvironmentVariable("REFUSELESS_API_KEY", $null, "User")
```

```bash
# macOS / Linux: borra la línea «export REFUSELESS_API_KEY=…» de ~/.bashrc, ~/.zshrc o ~/.profile
```

---

<a id="seguridad"></a>
## Privacidad y seguridad

- **Sin telemetría.** Las únicas peticiones a internet son a la API de Refuseless (lista de
  modelos) y, solo si tú compilas el panel nativo (`t3/native/build.mjs`) o el `.exe`
  (`build-exe.mjs`), a GitHub y al registro de npm.
- **La interfaz escucha solo en `127.0.0.1`**, exige un token y rechaza peticiones con otro
  `Host`/`Origin`. No usa CDN.
- **La clave no va en `opencode.json`** ni en el paquete portable ni en este repositorio.
- Las bases de datos de T3 Code y OpenCode se abren **en solo lectura**.

Detalles y cómo avisar de una vulnerabilidad: [SECURITY.md](SECURITY.md).

---

<a id="problemas"></a>
## Solución de problemas

| Síntoma | Qué hacer |
|---|---|
| No aparecen los modelos de Refuseless | `node install.mjs --refresh` y reinicia (o *Refresh* en T3 → Settings → Providers). |
| `no encontré ninguna credencial` | `node install.mjs --set-key TU_CLAVE` o define `REFUSELESS_API_KEY`. |
| La delegación no salta | `node install.mjs --status`: comprueba que está activa y que el modelo tiene regla o pareja. |
| La interfaz responde `401` | Abre la URL completa con `?t=…` (está en `delegations-ui.json`) o regenera con `node delegations-ui.mjs --reset-token`. |
| T3 no muestra «Delegaciones» | Cierra T3 Code y vuelve a abrirlo (el panel se activa al cerrar T3). Si no, ejecuta `node ~/.config/opencode/t3/frontend-t3.mjs --activate` o comprueba que *View → Use Custom Frontend…* apunta a `t3-frontend`. Si T3 falla, *Restore Bundled Frontend*. |
| `parent_not_active` al delegar en Claude | Error transitorio de T3: reintentar una vez funciona. |

Para depurar: `OPENCODE_ABLITERATED_OPTIMIZER_DEBUG=/ruta/optimizer.log` (OpenCode) o `PI_ABLITERATED_OPTIMIZER_DEBUG` (Pi).
Más casos en [REFERENCE.md](REFERENCE.md#troubleshooting) (en inglés).

---

<a id="desarrollo"></a>
## Desarrollo y pruebas

```bash
npm run test:all    # las 12 suites (≈1880 pruebas); necesitan Node 22.5+
npm test            # solo la suite principal (CLI + instalador)
```

Las pruebas trabajan en carpetas temporales y no tocan tu configuración. La estructura del
repositorio, la API de la interfaz y los detalles internos están en
[REFERENCE.md](REFERENCE.md#repo-structure) (en inglés); cómo contribuir, en
[CONTRIBUTING.md](CONTRIBUTING.md).

---

<a id="idioma"></a>
## Idioma de la interfaz

La interfaz —web, panel de T3, CLI, instalador y los avisos que aparecen en el chat— sigue **el
idioma de T3 Code**: español si T3 Code está en español (cualquier variante), catalán, euskera o gallego; inglés en cualquier otro caso. Si T3 está
configurado para seguir al sistema, o no está instalado, sigue **el idioma del sistema operativo**. Para forzar
uno, define `ABLITERATED_OPTIMIZER_LANG=es` o `ABLITERATED_OPTIMIZER_LANG=en`. Los prompts que se
envían a los modelos están en inglés, y los modelos te responden en el idioma en que les escribas.
Detalles en [REFERENCE.md](REFERENCE.md#interface-language) (en inglés).

---

<a id="licencia"></a>
## Licencia

[MIT](LICENSE) © 2026 Alejandro.

Proyecto independiente: no está afiliado a OpenCode, Pi, T3 Code, Refuseless ni Anthropic, y los
precios citados son orientativos (consulta siempre los de Refuseless). Los
nombres de esos productos pertenecen a sus dueños.
