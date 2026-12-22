---
name: manage-delegations
description: Gestiona la delegación del plugin abliterated-optimizer desde el chat de T3 Code u OpenCode. Lista las reglas y los destinos, consulta el plan de una conversación, consulta las capacidades de los modelos (visión, razonamiento, tools, precio y fuente), fija el destino de una conversación, activa o desactiva una regla y abre la interfaz visual en el panel Browser de T3. Úsalo cuando el usuario quiera ver o cambiar la configuración de delegación sin salir del chat.
---

# Gestionar delegaciones desde el chat

El plugin `abliterated-optimizer` registra estas tools en el chat (no hay que instalar nada
extra). Sirven para administrar la configuración de delegación **sin salir del hilo** y sin
depender de una ventana web externa.

## Fuente de verdad

La configuración vive en ficheros de la carpeta de OpenCode (`delegations.json`,
`destinations.json`, `session-context.json`, `plans/`). Estas tools **leen y escriben esos mismos
ficheros**, así que el chat y la interfaz web nunca se desincronizan. La **interfaz visual sigue
siendo la fuente de verdad para la vista global** (tabla completa de reglas, pestaña
Conversaciones, catálogo de modelos): úsala con `abrir_ui` cuando haga falta ver todo junto.

## Tools disponibles

| Tool | Qué hace | ¿Modifica? |
|---|---|---|
| `ver_reglas` | Lista las reglas de delegación (id, modelo, destino, tipo, activas). | No |
| `ver_destinos` | Lista el catálogo de destinos con sus ids internos (`auto`, `agente:<nombre>`, `externo:<prov/modelo>`). | No |
| `ver_plan` | Muestra el plan de tareas de esta conversación (estado, tareas, destino). | No |
| `ver_capacidades` | Lista las capacidades de los modelos (capabilities.json): visión, razonamiento, tools y precio, con su fuente (api/catalogo/manifiesto/fallback) y las inferidas del catálogo marcadas. | No |
| `activar_regla` | Activa o desactiva una regla por id. Omite `habilitar` para alternar. | Sí (copia `.bak-*`) |
| `fijar_destino` | Fija el destino de esta conversación (`auto`, `agente:`, `modelo:`, `externo:`). Manda sobre las reglas. | Sí |
| `abrir_ui` | Abre la interfaz visual y devuelve su URL con token. | No (lanza la UI si no corre) |
| `proponer_plan` | Propone un plan de tareas (borrador hasta que el usuario lo confirma). | Sí |
| `marcar_tarea` | Marca una tarea del plan como `en_curso`, `hecha` o `cancelada`. | Sí |
| `cancelar_plan` | Cancela el plan de esta conversación (o `sesionID`): queda `cancelado` y no se ejecuta. | Sí |

## Flujo recomendado

1. **Lee antes de escribir.** Ante «¿cómo está configurada la delegación?», llama a `ver_reglas`
   y `ver_destinos`. Ante «¿en qué queda el plan?», llama a `ver_plan`.
2. **Mutaciones simples.** Para «desactiva la regla X», llama a `activar_regla` con el id que
   devolvió `ver_reglas`. Para «delega todo en Claude en este chat», llama a `fijar_destino` con
   un id de `ver_destinos` (p. ej. `externo:claudeAgent/claude-opus-5-5`); `auto` devuelve el
   mando a las reglas.
3. **Ver la interfaz dentro de T3.** La forma integrada es la entrada **«Delegaciones»** del
   lanzador de superficies del panel derecho de T3 (o **Ctrl+Alt+D**). Aparece si T3 usa el
   frontend propio `~/.config/opencode/t3-frontend`, que se activa una vez con View → Use Custom
   Frontend… Si el usuario no la ve, explícale ese paso.
4. **Ver la interfaz (alternativa).** Para «muéstrame la UI», llama a `abrir_ui` y **a continuación** llama a
   `preview_open` con la URL devuelta: eso la muestra dentro del panel Browser de T3 Code (acepta
   `http` de `127.0.0.1`). Si `preview_open` no está en tu catálogo, entrega la URL al usuario para
   que la abra en su navegador.

## Notas

- Los cambios son **en caliente**: el plugin relee los ficheros por `mtime`, así que activar una
  regla o fijar un destino afecta desde la siguiente delegación, sin reiniciar OpenCode.
- `activar_regla` y `fijar_destino` hacen **copia de seguridad** (`.bak-*`) antes de escribir.
- Estas tools son internas del plugin (`PERMITIDAS_INTERNAS`): el orquestador puede llamarlas sin
  que se bloquee, aunque haya un plan en borrador.
- Si `ver_destinos` avisa de que no hay catálogo, genéralo con `delegations.mjs destinos
  --refrescar` (o desde la interfaz, pestaña Destinos).