/* app.js — delegations interface (vanilla, no dependencies).
 *
 * Talks to ui/server.mjs. The session token comes in the URL (?t=...) and is sent in the
 * X-Token header on every request to /api/*.
 */
(function () {
  "use strict";

  // ---------------------------------------------------------------- language
  //
  // ui/server.mjs writes <html lang="es|en"> with the T3 Code language. index.html is written in
  // English; with "es" the Spanish texts of I18N_ES replace those of every [data-i18n] element
  // (content) and, for the attributes listed in data-i18n-attr, the key "<key>@<attribute>".
  // Strings built here go through L(english, spanish).

  var LANG = document.documentElement.lang === "es" ? "es" : "en";

  function L(en, es) { return LANG === "es" ? es : en; }

  /* I18N_ES:begin */
  // Spanish texts of index.html: key of data-i18n -> text; "<key>@<attribute>" -> attribute value.
  var I18N_ES = {
    "page.title": "Delegaciones — t3-orchestrator-optimizer",
    "page.skip": "Saltar al contenido",
    "page.heading": "Reglas de delegación",
    "top.path@title": "Carpeta de configuración de OpenCode que se está editando",
    "top.path": "cargando…",
    "top.pill": "cargando",
    "top.groupCheck@aria-label": "Comprobación",
    "top.validate@title": "Busca errores en las reglas: ids repetidos, formatos de destino, modelos que no existen",
    "top.validate": "Comprobar reglas",
    "top.groupCopy@aria-label": "Copiar reglas a otro equipo",
    "top.import@title": "Añade las reglas de un fichero .json exportado antes (no borra las tuyas)",
    "top.import": "Importar…",
    "top.export@title": "Descarga todas tus reglas en un fichero .json",
    "top.export": "Exportar",
    "top.groupFolder@aria-label": "Carpeta de configuración",
    "top.reload@title": "Vuelve a leer los ficheros, por si los cambiaste a mano",
    "top.reload": "Releer ficheros",
    "top.folder@title": "Abre la carpeta de configuración en el explorador de archivos",
    "top.folder": "Abrir carpeta",
    "tabs@aria-label": "Secciones",
    "tabs.rules": "Reglas",
    "tabs.settings": "Ajustes del plugin",
    "tabs.catalog": "Modelos y agentes",
    "tabs.conversations": "Conversaciones",
    "tabs.destinations": "Destinos",
    "tabs.capabilities": "Capacidades",
    "t3.title": "Panel Delegaciones de T3 Code",
    "t3.rebuild": "Reconstruir el panel…",
    "rules.heading": "Tus reglas <span class=\"count\" id=\"count-rules\">0</span>",
    "rules.new": "Nueva regla",
    "rules.off": "<strong>La delegación está apagada en «Ajustes del plugin».</strong> <span>Ni tus reglas ni el comportamiento por defecto se aplican hasta que la enciendas.</span>",
    "legend.phrase": "Cuando el <strong class=\"legend__key\">Modelo de la conversación</strong> esté al mando, manda el trabajo a un <strong class=\"legend__key\">Destino</strong> de esta <strong class=\"legend__key\">forma</strong>.",
    "legend.footer": "Así se lee cada fila de la tabla. Sin reglas ya hay un comportamiento por defecto (filas atenuadas); tus reglas solo lo cambian o lo amplían.",
    "how.summary": "Cómo funciona",
    "how.path": "El recorrido del trabajo",
    "how.flow@aria-label": "Recorrido de un encargo, en tres pasos",
    "how.step1": "<span class=\"flow__num\" aria-hidden=\"true\">1</span> <strong class=\"flow__title\">Sesión principal</strong> <span class=\"flow__text\">Trabajas con un modelo, por ejemplo <code>qwen4-35b-abliterated</code>. Ese es el <em>modelo que orquesta</em>: planifica, pero no hace el trabajo pesado.</span>",
    "how.step2": "<span class=\"flow__num\" aria-hidden=\"true\">2</span> <strong class=\"flow__title\">¿Hay una regla para ese modelo?</strong> <span class=\"flow__branch\"><span class=\"flow__yes\">Sí</span> se aplica tu regla.</span> <span class=\"flow__branch\"><span class=\"flow__no\">No</span> se usa lo de por defecto: su <em>pareja</em> o, si no tiene, <code>executor</code>.</span>",
    "how.step3": "<span class=\"flow__num\" aria-hidden=\"true\">3</span> <strong class=\"flow__title\">Destino</strong> <span class=\"flow__text\">Un <em>perfil</em> ya preparado («Usar un perfil»), otro modelo con el mismo perfil («Cambiar solo el modelo») o un <em>hilo hijo</em> en otro proveedor de T3 Code («Salir a otro proveedor»).</span>",
    "how.priority": "Orden de prioridad: <strong>tu regla</strong> → <strong>pareja</strong> (Ajustes) → <strong>marca abliterated</strong> → <code>executor</code>. La primera que encaja es la que vale.",
    "how.glossary": "Glosario",
    "glossary.model": "<dt>Modelo de la conversación</dt> <dd>El modelo de la sesión principal, el que está «al mando». Es la columna por la que se busca la regla. (Antes se llamaba «modelo que orquesta»: el nombre chocaba con el tipo de regla «Cambiar solo el modelo», <code>model</code>.)</dd>",
    "glossary.subagent": "<dt>Subagente</dt> <dd>Un ayudante de OpenCode definido en un fichero <code>agents/&lt;nombre&gt;.md</code>. Recibe el encargo, lo hace y devuelve el resultado a la sesión principal.</dd>",
    "glossary.pair": "<dt>Pareja</dt> <dd>El subagente «normal» que acompaña a un modelo abliterated: el mismo modelo sin abliterated. Qwen4 abliterated → <code>executor-qwen4</code>.</dd>",
    "glossary.executor": "<dt><code>executor</code> y <code>executor-*</code></dt> <dd><code>executor</code> es el subagente <strong>genérico de reserva</strong>: recibe el trabajo de cualquier modelo abliterated que no tenga pareja (por ejemplo, GLM). <code>executor-deepseek</code>, <code>executor-qwen4</code> y <code>executor-kimi</code> son las <strong>parejas concretas</strong> de cada modelo.</dd>",
    "glossary.child": "<dt>Hilo hijo</dt> <dd>Solo en «Salir a otro proveedor»: una conversación nueva en otro proveedor de T3 Code (Claude, Codex…). Empieza de cero: no ve el historial de tu sesión.</dd>",
    "glossary.context": "<dt>Contexto</dt> <dd>Solo al salir a otro proveedor: qué recibe el hilo hijo. <code>brief</code> = un resumen del encargo con un preámbulo que lo sitúa; <code>full</code> = el texto del encargo tal cual.</dd>",
    "glossary.planb": "<dt>Plan B (respaldo)</dt> <dd>Adónde va la tarea si el destino no está disponible (proveedor externo sin <code>delegate_task</code>) <strong>o si rechaza la tarea</strong> por sus guardarraíles. Si no lo defines, se usa el gemelo abliterado del destino o, si no hay, el subagente de reserva de Ajustes.</dd>",
    "glossary.default": "<dt>Por defecto</dt> <dd>Lo que pasa sin ninguna regla. Sale de «Ajustes del plugin» (marca, parejas y subagente de reserva) y se ve en las filas atenuadas de la tabla.</dd>",
    "types.summary": "¿Qué es esto?",
    "types.intro": "Las tres formas de mandar el trabajo (columna <strong>Cómo</strong>, el «tipo» de la regla). El <strong>destino</strong> (columna <strong>Destino</strong>) se escribe distinto según la forma elegida. Los nombres visibles son nuevos; el fichero guarda los ids de siempre (<code>agent</code>, <code>model</code>, <code>external</code>).",
    "types.caption": "Los tres tipos de regla",
    "types.colForm": "Forma",
    "types.colWhat": "Qué hace",
    "types.colFormat": "Formato del destino",
    "types.colExample": "Ejemplo",
    "types.cellForm@data-label": "Forma",
    "type.agent": "Usar un perfil",
    "types.agentWhat@data-label": "Qué hace",
    "types.agentWhat": "Delega en un agente ya preparado: trae su propio modelo, sus instrucciones y sus herramientas. Solo escribes su nombre.",
    "types.agentFormat@data-label": "Formato del destino",
    "types.agentFormat": "Nombre del agente, sin barra.",
    "types.cellExample@data-label": "Ejemplo",
    "type.model": "Cambiar solo el modelo",
    "types.modelWhat@data-label": "Qué hace",
    "types.modelWhat": "Delega igual que siempre, pero tú eliges el modelo. Útil para enviar el trabajo a otro modelo sin crear un perfil nuevo.",
    "types.cellFormat@data-label": "Formato del destino",
    "types.modelFormat": "proveedor/modelo",
    "type.external": "Salir a otro proveedor",
    "types.externalWhat@data-label": "Qué hace",
    "types.externalWhat": "Sale a otro programa (Claude, Gemini, Codex…) en un hilo aparte, sin el contexto de esta conversación.",
    "types.externalFormat": "providerInstanceId/modelo",
    "types.examples": "Tres ejemplos trabajados",
    "types.example1": "<strong>Qwen4 abliterated</strong> → «Usar un perfil» (<code>agent</code>) → destino <code>executor-qwen4</code>. El <code>.md</code> del agente ya fija <code>model: refuseless/qwen4-35b</code>, así que la regla solo nombra al agente.",
    "types.example2": "<strong>GLM abliterated</strong> → «Cambiar solo el modelo» (<code>model</code>) → destino <code>refuseless/deepseek-v4.1-flash-1017</code>. GLM no tiene pareja, así que la regla elige el modelo directamente.",
    "types.example3": "<strong>Kimi abliterated</strong> → «Salir a otro proveedor» (<code>external</code>) → destino <code>claudeAgent/claude-opus-5-5</code>, contexto <code>brief</code> y plan B <code>executor-deepseek</code> (si Claude no responde).",
    "types.providerNote": "<strong>Ojo con el proveedor al salir fuera:</strong> usa el <code>providerInstanceId</code> de T3 Code (<code>claudeAgent</code>, <code>codex</code>, <code>antigravity</code>…), no <code>refuseless</code>.",
    "types.optionalNote": "<strong>Contexto y plan B</strong> solo existen al salir a otro proveedor. Y las reglas son opcionales: sin ninguna, sigue valiendo el comportamiento por defecto (marca <code>abliterated</code> → <code>executor</code>/pareja).",
    "rules.region@aria-label": "Tabla de delegaciones: tus reglas y las de por defecto",
    "rules.caption": "Delegaciones por modelo: primero tus reglas, después el comportamiento por defecto",
    "th.active": "Activa<button type=\"button\" class=\"tip\" aria-label=\"¿Qué es «Activa»?\" aria-describedby=\"tip-active\">?</button>",
    "th.model": "Modelo de la conversación<button type=\"button\" class=\"tip\" aria-label=\"¿Qué es «Modelo de la conversación»?\" aria-describedby=\"tip-model\">?</button>",
    "th.destination": "Destino<button type=\"button\" class=\"tip\" aria-label=\"¿Qué es «Destino»?\" aria-describedby=\"tip-destination\">?</button>",
    "th.type": "Cómo<button type=\"button\" class=\"tip\" aria-label=\"¿Qué es «Cómo»?\" aria-describedby=\"tip-type\">?</button>",
    "th.context": "Contexto<button type=\"button\" class=\"tip\" aria-label=\"¿Qué es «Contexto»?\" aria-describedby=\"tip-context\">?</button>",
    "th.fallback": "Plan B<button type=\"button\" class=\"tip\" aria-label=\"¿Qué es «Plan B»?\" aria-describedby=\"tip-fallback\">?</button>",
    "th.note": "Nota",
    "th.actions": "Acciones",
    "rules.groupYours": "Tus reglas <span class=\"group__sub\">mandan sobre lo de por defecto</span>",
    "rules.empty": "<strong>No hay reglas.</strong> Sin reglas, cada modelo abliterated delega en su pareja o en <code>executor</code>: es lo que ves en las filas «por defecto». Crea una con «Nueva regla» solo si quieres cambiarlo.",
    "rules.groupDefault": "Por defecto <span class=\"group__sub\" id=\"default-sub\">lo que pasa sin reglas · no se edita aquí, sale de Ajustes</span> <button type=\"button\" class=\"btn btn--link\" id=\"btn-go-settings\">Cambiar en Ajustes</button>",
    "tip.active": "Apágala para guardar la regla sin que se aplique. Las filas «por defecto» se apagan todas a la vez desde Ajustes.",
    "tip.model": "El modelo con el que corre la conversación principal. Cuando trabajas con ese modelo, se aplica la fila.",
    "tip.destination": "Adónde se manda el trabajo: un perfil (executor, executor-qwen4…), otro modelo (proveedor/modelo) o, al salir a otro proveedor, provider/model de T3 Code.",
    "tip.type": "Usar un perfil: un agente ya preparado, con el modelo de su .md. Cambiar solo el modelo: mismo perfil, pero el modelo que fija la regla. Salir a otro proveedor: hilo aparte en otro programa de T3 Code.",
    "tip.context": "Solo al salir a otro proveedor. brief: resumen del encargo con un preámbulo. full: el texto tal cual. El hilo hijo nunca ve el historial.",
    "tip.fallback": "Plan B: adónde va la tarea si el destino no está disponible o rechaza el encargo. Si no lo defines, se usa el gemelo abliterado del destino o el subagente de reserva.",
    "settings.heading": "Ajustes del plugin <span class=\"pill\" id=\"settings-without-save\" data-state=\"notice\" hidden title=\"Hay cambios en este formulario que aún no se han guardado. Se perderían al cambiar de pestaña o cerrar la página.\">Cambios sin guardar</span>",
    "settings.intro": "Definen el comportamiento <strong>por defecto</strong>, el que se aplica cuando no hay ninguna regla. Se guardan en <code id=\"path-settings\">abliterated-optimizer.json</code> y el plugin los relee solo, sin reiniciar OpenCode. Los <strong>interruptores se guardan solos</strong> al cambiarlos; los textos, parejas y listas se guardan con «Guardar ajustes».",
    "settings.enabled": "Delegación encendida",
    "settings.enabledHelp": "Apagada, el plugin no delega nada ni bloquea herramientas: ni reglas ni comportamiento por defecto.",
    "settings.planAlways": "Planificar antes de ejecutar",
    "settings.planAlwaysHelp": "Antes de trabajar o delegar, el orquestador tiene que proponer un plan de tareas. No se ejecuta nada hasta que eliges el agente de cada tarea y pulsas «Ejecutar plan» en Conversaciones. Con esto apagado, se delega directamente según las reglas.",
    "settings.planParallel": "Ejecutar el plan en paralelo",
    "settings.planParallelHelp": "Encendido, el vigía lanza a la vez las tareas del plan que no se pisan, cada una en su propio subagente (sesión hija). Si dos tareas mencionan la misma ruta o fichero en su prompt, esas se ejecutan en serie. Apagado, todo el plan se ejecuta en serie, como siempre.",
    "settings.planThreads": "Ejecutar el plan con subagentes de T3",
    "settings.planThreadsHelp": "Dentro de T3 Code, cada tarea del plan se lanza como un subagente de T3: aparece en el panel Subagents y puede ir a cualquier proveedor (Claude, Codex, Antigravity, OpenCode…). Apagado, o fuera de T3, se usan sesiones hijas de OpenCode.",
    "settings.askDestination": "Preguntar destino al empezar",
    "settings.askDestinationHelp": "Pregunta a qué destino delegar en el primer turno de cada conversación, con la lista de la pestaña «Destinos». Esa elección manda sobre las reglas durante esa conversación. Con esto apagado, mandan siempre las reglas.",
    "settings.refusal": "Si el destino rechaza la tarea",
    "settings.refusalAuto": "Automático: reintentar con el gemelo abliterado",
    "settings.refusalAsk": "Preguntar antes de reintentar",
    "settings.cleanup": "Borrar lo completado",
    "settings.cleanupNever": "No borrar nunca",
    "settings.cleanupDays": "Pasados unos días",
    "settings.cleanupHours": "Pasadas unas horas",
    "settings.cleanupAmount@aria-label": "Número de días u horas",
    "settings.cleanupHelp": "Borra las subtareas de OpenCode que acabaron bien y los planes terminados o cancelados cuando llevan ese tiempo sin actividad. Nunca borra tus conversaciones principales, ni lo que falló, se interrumpió o sigue en marcha. <strong>No se puede deshacer.</strong>",
    "settings.refusalOff": "No hacer nada",
    "settings.refusalHelp": "Cuando un subagente responde «no puedo…» en vez de trabajar, el plugin puede reenviar la <strong>misma</strong> tarea a un modelo abliterado. <strong>Automático</strong>: usa el gemelo abliterado del destino (si existe) o el Plan B de la regla. <strong>Preguntar</strong>: pide confirmación al modelo antes de reintentar. <strong>No hacer nada</strong>: el rechazo se queda como está.",
    "settings.mark": "Marca de los modelos abliterated",
    "settings.markHelp": "Texto que delata a un modelo abliterated en su nombre. Si lo lleva y no tiene pareja, delega en el subagente de reserva.",
    "settings.subagent": "Subagente de reserva",
    "settings.subagentHelp": "El genérico, para modelos con la marca pero sin pareja. Normalmente <code>executor</code>.",
    "settings.provider": "Proveedor",
    "settings.providerHelp": "Las parejas y la marca solo miran modelos de este proveedor. Tus reglas valen para cualquiera.",
    "setup.title": "Configuración inicial",
    "setup.provider": "1. Proveedor de OpenCode",
    "setup.providerHelp": "De momento es el único para el que está preparado Delegaciones.",
    "setup.key": "2. Clave de la API de Refuseless",
    "setup.next": "Continuar",
    "setup.back": "Atrás",
    "setup.later": "Ahora no",
    "key.heading": "Clave de Refuseless",
    "key.help": "Se comprueba con Refuseless antes de guardarla en este ordenador, y no se vuelve a mostrar. Tus claves están en tu cuenta de Refuseless.",
    "key.label": "Clave de Refuseless",
    "key.save": "Comprobar y guardar",
    "settings.pairs": "Parejas: modelo abliterated → su subagente",
    "settings.pairsHelp": "Cada modelo abliterated delega en su pareja «normal» (p. ej. <code>qwen4-35b-abliterated</code> → <code>executor-qwen4</code>). Escribe el modelo sin proveedor. Una regla para el mismo modelo tiene prioridad.",
    "settings.addPair": "Añadir pareja",
    "settings.respected": "Agentes que no se tocan",
    "settings.respectedHelp": "Si la sesión pide expresamente uno de estos agentes (p. ej. <code>reviewer</code>), se respeta en lugar de redirigirlo al destino de la regla.",
    "settings.respectedLabel": "Nombre del agente que no se toca",
    "settings.add": "Añadir",
    "settings.allowed": "Herramientas que el modelo al mando puede usar él mismo",
    "settings.allowedHelp": "El resto se bloquea para obligarle a delegar. Es una whitelist por nombre corto: permitir <code>read</code> permite también todas las <code>mcp__x__read</code> de cualquier servidor MCP. Las tools del plugin (<code>propose_plan</code>, <code>mark_task</code>, …) siempre están activas y no se pueden quitar. El catálogo largo (tools del host y de servidores MCP) ya no se lista aquí: lo que hubiera guardado se conserva y el plugin lo honra; para verlo o editarlo, abre directamente <code>abliterated-optimizer.json</code>. ¿Falta alguna? Escríbela aquí abajo y se guarda como entrada manual (se suma a las de arriba).",
    "settings.toolsList@aria-label": "Tools internas del plugin (siempre activas)",
    "settings.allowedLabel": "Nombre de la herramienta permitida",
    "settings.save": "Guardar ajustes",
    "settings.discard": "Deshacer cambios sin guardar",
    "catalog.heading": "Modelos y agentes disponibles",
    "catalog.intro": "Solo lectura. Los modelos salen de <code>opencode.json</code> y los agentes de la carpeta <code>agents/</code>; son las sugerencias que ves al escribir una regla. Junto a cada agente, el modelo con el que trabaja.",
    "catalog.models": "Modelos <span class=\"count\" id=\"count-models\">0</span>",
    "catalog.agents": "Agentes (subagentes) <span class=\"count\" id=\"count-agents\">0</span>",
    "dest.heading": "Destinos de la conversación <span class=\"count\" id=\"count-destinations\">0</span>",
    "dest.refresh@title": "Vuelve a leer ~/.t3/userdata y agents/ y regenera destinations.json (conserva tus entradas manuales)",
    "dest.refresh": "Refrescar desde T3",
    "dest.intro": "La lista que el plugin ofrece cuando el ajuste <strong>«Preguntar destino al empezar»</strong> está encendido: el primer bloqueo de cada conversación pregunta a qué destino delegar. Los <strong>locales</strong> son subagentes de OpenCode (salen de <code>agents/</code>); los <strong>externos</strong>, los proveedores que T3 Code tiene instalados y activados. Se guarda en <code id=\"path-destinations\">destinations.json</code>.",
    "dest.region@aria-label": "Tabla de destinos disponibles",
    "dest.caption": "Destinos locales y externos del selector por conversación",
    "dest.colDestination": "Destino",
    "dest.colModel": "Modelo",
    "dest.colLabel": "Etiqueta",
    "dest.colOrigin": "Origen",
    "dest.empty": "<strong>No hay destinos todavía.</strong> Pulsa «Refrescar desde T3» para leer los proveedores configurados y los agentes de <code>agents/</code>. Sin catálogo, el selector no se ofrece y mandan las reglas.",
    "caps.heading": "Capacidades de los modelos <span class=\"count\" id=\"count-capabilities\">0</span>",
    "caps.refresh@title": "Reconstruye capabilities.json con las fuentes locales: catálogo de opencode.db, manifiesto de T3 y fallback (conserva lo que trajo la API)",
    "caps.refresh": "Refrescar",
    "caps.intro": "Solo lectura. Qué sabe cada modelo: si acepta imágenes (<strong>visión</strong>), si razona, si usa <strong>tools</strong>, su <strong>precio</strong> y de dónde sale cada dato (<strong>fuente</strong>: api, catálogo, manifiesto o fallback). Lo que resuelve el catálogo models.dev se marca <strong>inferido</strong>: no viene confirmado de la API de Refuseless. Se guarda en <code id=\"path-capabilities\">capabilities.json</code>.",
    "caps.region@aria-label": "Tabla de capacidades por modelo",
    "caps.caption": "Capacidades de cada modelo conocido, con su fuente y si es inferida",
    "caps.colModel": "Modelo",
    "caps.colVision": "Visión",
    "caps.colReasoning": "Razonamiento",
    "caps.colPrice": "Precio",
    "caps.colSource": "Fuente",
    "caps.colInferred": "Inferido",
    "caps.empty": "<strong>No hay capacidades todavía.</strong> Pulsa «Refrescar» para reconstruirlas con las fuentes locales (catálogo de opencode.db, manifiesto de T3 y fallback). El refresco con la API de Refuseless lo hace la tarea de 6 h (<code>refresh-models.mjs</code>).",
    "conv.heading": "Conversaciones",
    "conv.groupRefresh@aria-label": "Actualizar conversaciones",
    "conv.refresh@title": "Vuelve a leer los hilos de T3 Code y el estado de la sesión",
    "conv.refresh": "Actualizar",
    "conv.intro": "Elige una conversación y luego qué hacer con ella: su <strong>plan de tareas</strong>, a qué <strong>destino</strong> delega o cuánto lleva gastado. El plugin aplica los cambios desde la siguiente delegación, sin reiniciar OpenCode.",
    "conv.steps@aria-label": "Pasos",
    "conv.step1": "Conversación",
    "conv.step2": "Qué hacer",
    "conv.step3": "Acción",
    "conv.project": "Proyecto",
    "conv.allProjects": "Todos los proyectos",
    "conv.showClosed": "<input type=\"checkbox\" id=\"conv-show-closed\" /> Mostrar planes terminados o cancelados",
    "conv.listEmpty": "No hay conversaciones que mostrar. Abre una en T3 Code y pulsa «Actualizar».",
    "conv.branch": "Rama",
    "conv.branchHelp": "La conversación principal o uno de sus subagentes.",
    "conv.withoutSession": "Esta rama no tiene sesión de OpenCode: no se le puede fijar destino ni escribir un plan.",
    "plan.heading": "Plan de tareas",
    "plan.groupStatus@aria-label": "Estado del plan",
    "plan.draft": "Borrador",
    "plan.unsaved@title": "Hay ediciones locales del plan que aún no se han guardado. Se perderían al cambiar de conversación.",
    "plan.unsaved": "Cambios sin guardar",
    "plan.groupActions@aria-label": "Acciones del plan",
    "plan.addTask": "Añadir tarea",
    "plan.run@title": "Confirma el plan: el plugin envía la primera tarea a la sesión en unos segundos",
    "plan.run": "Ejecutar plan",
    "plan.reopen@title": "Vuelve a borrador para editarlo; deja de ejecutarse",
    "plan.reopen": "Reabrir",
    "plan.cancel@title": "El plan entero deja de ejecutarse. Se puede reabrir después.",
    "plan.cancel": "Cancelar plan",
    "plan.changes": "Tienes cambios sin guardar en el plan.",
    "plan.discard": "Descartar cambios",
    "plan.save": "Guardar plan",
    "task.heading": "Nueva tarea",
    "task.title": "Título <span class=\"required\" aria-hidden=\"true\">*</span>",
    "task.prompt": "Instrucciones",
    "task.promptHelp": "Lo que recibirá el modelo. Vacío: se usa el título.",
    "task.destination": "Destino",
    "task.notice": "El plan volverá a borrador: tendrás que ejecutarlo de nuevo.",
    "task.cancel": "Cancelar",
    "task.add": "Añadir",
    "plan.empty": "Sin tareas. Añade una o pide al modelo que proponga un plan con <code>propose_plan</code>.",
    "plan.help": "En <strong>borrador</strong> el plan no se ejecuta. Al pulsar «Ejecutar plan», el plugin envía la primera tarea a la sesión en unos segundos. Cada tarea es un fichero <code>.md</code> editable a mano (el cuerpo es el prompt).",
    "session.heading": "Destino de la sesión",
    "session.destination": "Destino",
    "session.destinationHelp": "«Automático» usa las reglas. Un destino fijo manda sobre reglas y parejas en todas las delegaciones de esta conversación.",
    "session.note": "Nota (opcional)",
    "session.noteHelp": "Para recordar por qué fijaste este destino. No cambia nada.",
    "session.save": "Guardar destino",
    "detail.heading": "Coste y mensajes",
    "modal.model": "Modelo de la conversación <span class=\"required\" aria-hidden=\"true\">*</span>",
    "modal.modelFree@aria-label": "Modelo escrito a mano",
    "modal.modelFree@placeholder": "p. ej. refuseless/qwen4-35b-abliterated",
    "modal.modelHelp": "El modelo con el que corre la conversación principal. Cuando trabajes con él, se aplicará esta regla.",
    "modal.delegateTo": "Delegar en <span class=\"required\" aria-hidden=\"true\">*</span>",
    "modal.type": "Forma de delegar",
    "modal.destinationFree": "Destino escrito a mano",
    "modal.destinationInput@placeholder": "p. ej. executor-qwen4",
    "modal.example": "Ejemplo: <code id=\"r-destination-example\"></code>",
    "modal.context": "Contexto que recibe",
    "modal.contextBrief": "brief · resumen con preámbulo",
    "modal.contextFull": "full · el encargo tal cual",
    "modal.contextHelp": "<code>brief</code> recorta el encargo y añade un preámbulo para que el hijo no se niegue por falta de contexto; <code>full</code> pasa el texto tal cual (el hijo nunca ve el historial).",
    "modal.fallbackFree@aria-label": "Plan B escrito a mano",
    "modal.fallbackFree@placeholder": "p. ej. model:refuseless/deepseek-v4.1-flash-abliterated",
    "modal.fallbackHelp": "Opcional. Adónde va la tarea si el destino no está disponible (proveedor externo sin <code>delegate_task</code>) <strong>o si el destino rechaza la tarea</strong> por sus guardarraíles. Formato: <code>agent:X</code>, <code>model:proveedor/modelo</code> o <code>external:proveedor/modelo</code>. Si lo dejas vacío se usa el gemelo abliterado del destino (si existe); si no hay, el subagente de reserva de Ajustes.",
    "modal.noteHelp": "Para recordar por qué existe la regla. No cambia nada.",
    "modal.enabled": "Regla activa",
    "modal.enabledHelp": "Apágala para guardarla sin aplicarla; mientras tanto vale lo de por defecto.",
    "modal.preview": "Así quedará",
    "modal.save": "Guardar regla",
  };
  /* I18N_ES:end */

  function applyI18n(root) {
    if (LANG !== "es") return;
    Array.prototype.forEach.call(root.querySelectorAll("[data-i18n]"), function (el) {
      var key = el.getAttribute("data-i18n");
      (el.getAttribute("data-i18n-attr") || "").split(",").forEach(function (attr) {
        attr = attr.trim();
        if (attr && Object.prototype.hasOwnProperty.call(I18N_ES, key + "@" + attr)) {
          el.setAttribute(attr, I18N_ES[key + "@" + attr]);
        }
      });
      if (!Object.prototype.hasOwnProperty.call(I18N_ES, key)) return;
      var text = I18N_ES[key];
      // Static texts of this file (never data): markup is allowed (<strong>, <code>…).
      if (/[<&]/.test(text)) el.innerHTML = text;
      else el.textContent = text;
    });
  }

  // Before anything looks up elements or attaches listeners (translated content is re-created).
  applyI18n(document);

  // Labels that styles.css shows with ::before in the narrow layouts (card mode).
  [
    ["--label-conversation-model", L("Conversation model", "Modelo de la conversación")],
    ["--label-destination", L("Destination", "Destino")],
    ["--label-model", L("Model", "Modelo")],
    ["--label-label", L("Label", "Etiqueta")],
  ].forEach(function (pair) {
    document.documentElement.style.setProperty(pair[0], JSON.stringify(pair[1]));
  });

  // ---------------------------------------------------------------- state

  var TOKEN = new URLSearchParams(window.location.search).get("t") || "";
  var status = null;
  var toolsCatalog = null; // response of /api/tools (catalog dumped by the plugin)
  var originalSettings = null;
  var editingId = null;

  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- inside T3 Code
  //
  // t3/delegations-t3.js opens this page in an iframe of T3's right panel with
  // ?embed=1 and sends it its theme colors via postMessage. Only messages from the
  // parent frame and with the origin of the T3 desktop app (t3code://app) are accepted.

  var EMBEDDED = new URLSearchParams(window.location.search).get("embed") === "1" && window.parent !== window;
  // CSS variable of styles.css -> keys of the message that may carry it: the current name first,
  // then the legacy one (an older t3/delegations-t3.js may still be running inside T3).
  var THEME_VARIABLES = {
    "bg": ["background", "fondo"],
    "surface": ["surface", "superficie"],
    "surface-2": ["surface-2", "superficie-2"],
    "row-hover": ["row-hover", "fila-hover"],
    "border": ["border", "borde"],
    "text": ["text", "texto"],
    "text-soft": ["text-muted", "texto-suave"],
    "accent": ["accent", "acento"],
    "accent-text": ["accent-text", "acento-texto"],
    "f-sans": ["font-sans", "f-sans"],
  };
  var THEME_MESSAGES = ["delegations:theme", "delegaciones:tema"];

  function safeCssValue(v) {
    return typeof v === "string" && v.length > 0 && v.length <= 300 && !/[;{}<>]/.test(v);
  }

  /** First valid value among the message keys of a CSS variable (null if none). */
  function themeColor(colors, cssName) {
    var keys = THEME_VARIABLES[cssName] || [cssName];
    for (var i = 0; i < keys.length; i++) {
      if (safeCssValue(colors[keys[i]])) return colors[keys[i]];
    }
    return null;
  }

  function applyT3Theme(data) {
    var root = document.documentElement;
    root.setAttribute("data-theme", data.mode === "dark" || data.mode === "oscuro" ? "dark" : "light");
    var colors = data.colors && typeof data.colors === "object" ? data.colors : {};
    Object.keys(THEME_VARIABLES).forEach(function (cssName) {
      var value = themeColor(colors, cssName);
      if (value) root.style.setProperty("--" + cssName, value);
      else root.style.removeProperty("--" + cssName);
    });
    // Derived from the accent so buttons and chips follow T3's palette.
    var accent = themeColor(colors, "accent");
    if (accent) {
      var base = themeColor(colors, "text") || "currentColor";
      root.style.setProperty("--accent-hover", "color-mix(in srgb, " + accent + " 85%, " + base + ")");
      root.style.setProperty("--accent-soft", "color-mix(in srgb, " + accent + " 16%, transparent)");
      root.style.setProperty("--accent-soft-text", accent);
    }
  }

  if (EMBEDDED) {
    document.documentElement.classList.add("embedded");
    window.addEventListener("message", function (ev) {
      if (ev.source !== window.parent) return;
      if (!/^t3code(-dev)?:\/\/app$/.test(String(ev.origin))) return;
      var data = ev.data;
      if (!data || THEME_MESSAGES.indexOf(data.type) < 0) return;
      applyT3Theme(data);
    });
    // Notice without data: the parent replies with the theme (T3's origin is not an http URL).
    // Sent with the current and the legacy name, so an older injected script also answers.
    window.parent.postMessage({ type: "delegations:ready" }, "*");
    window.parent.postMessage({ type: "delegaciones:listo" }, "*");
  }

  // ---------------------------------------------------------------- network

  // CONNECTION drops (fetch rejects: server dead or restarting) are retried
  // a few times. HTTP errors (401, 422…) already carry `status` and are the
  // server's decision: they are not retried. Port and token are persistent, so if the plugin
  // relaunches the server within these seconds the same URL is valid again: a "Save settings"
  // recovers on its own, without reloading the page.
  var CONNECTION_RETRIES = 3;
  var RETRY_DELAY_MS = 700;

  function api(path, options) {
    var opt = options || {};
    var headers = { "X-Token": TOKEN };
    if (opt.body !== undefined) headers["Content-Type"] = "application/json";
    var body = opt.body !== undefined ? JSON.stringify(opt.body) : undefined;

    function attempt(retries) {
      return fetch(path, {
        method: opt.method || "GET",
        headers: headers,
        body: body,
        cache: "no-store",
      }).catch(function (e) {
        // We only get here if fetch REJECTED (no response): connection problem.
        if (retries <= 0) throw e;
        return new Promise(function (resolve) {
          window.setTimeout(function () { resolve(null); }, RETRY_DELAY_MS);
        }).then(function () {
          return attempt(retries - 1);
        });
      }).then(function (r) {
        var type = r.headers.get("content-type") || "";
        var promise = type.indexOf("application/json") >= 0 ? r.json() : r.text();
        return promise.then(function (data) {
          if (!r.ok) {
            var err = new Error((data && data.error) || "Error " + r.status);
            err.status = r.status;
            err.data = data;
            err.payload = data;
            throw err;
          }
          return data;
        });
      });
    }

    return attempt(CONNECTION_RETRIES);
  }

  /**
   * Translates an error into a sentence that says what to do, not just what failed.
   * Server texts are kept when they are already clear (422 with problems, etc.).
   */
  function explainError(e) {
    if (!e || e.status === undefined) {
      return L(
        "There is no connection with the local server and it does not answer after several " +
        "retries. It may have closed or hung: ask in the chat to “open the delegations " +
        "interface” so it is relaunched, or run “delegations” again. The URL with " +
        "?t=… does not change: port and token are persistent.",
        "No hay conexión con el servidor local y no responde tras reintentarlo varias " +
        "veces. Puede que se haya cerrado o bloqueado: pide en el chat «abre la interfaz de " +
        "delegaciones» para que la relance, o ejecuta «delegations» de nuevo. La URL con " +
        "?t=… no cambia: puerto y token son persistentes.");
    }
    if (e.status === 401) {
      return L(
        "The session has expired or the token is missing. Open again the address the " +
        "server prints (the one ending in ?t=…).",
        "La sesión ha caducado o falta el token. Abre de nuevo la dirección que imprime el " +
        "servidor (la que termina en ?t=…).");
    }
    if (e.status === 403) {
      return L(
        "The server rejected the request for security reasons. Open the interface from the " +
        "127.0.0.1 address the server prints, not from another tab or domain.",
        "El servidor ha rechazado la petición por seguridad. Abre la interfaz desde la " +
        "dirección 127.0.0.1 que imprime el servidor, no desde otra pestaña o dominio.");
    }
    if (e.status === 404) {
      return L(
        "That rule no longer exists (maybe the file was changed by hand). Press “Reload files”.",
        "Esa regla ya no existe (quizá se cambió el fichero a mano). Pulsa «Releer ficheros».");
    }
    if (e.status === 409) {
      return L(
        "There is already a rule for that model. Edit the existing one (Edit button in the table) " +
        "or delete it before creating another.",
        "Ya hay una regla para ese modelo. Edita la que existe (botón Editar en la tabla) " +
        "o bórrala antes de crear otra.");
    }
    if (e.status >= 500) {
      return L(
        "The server could not complete the operation (" + e.message + "). Check that " +
        "the files in the folder are not open in another program and try again.",
        "El servidor no ha podido completar la operación (" + e.message + "). Revisa que " +
        "los ficheros de la carpeta no estén abiertos en otro programa y vuelve a intentarlo.");
    }
    return e.message;
  }

  // ---------------------------------------------------------------- utilities

  function create(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /** Appends to `parentEl` a list of pieces: strings (text) or [tag, class, text]. */
  function compose(parentEl, chunks) {
    chunks.forEach(function (t) {
      if (typeof t === "string") parentEl.appendChild(document.createTextNode(t));
      else parentEl.appendChild(create(t[0], t[1], t[2]));
    });
    return parentEl;
  }

  function notify(type, title, list) {
    var box = create("div", "notice-box notice-box--" + type);
    box.appendChild(create("strong", null, title));
    if (list && list.length) {
      var ul = create("ul");
      list.forEach(function (t) { ul.appendChild(create("li", null, t)); });
      box.appendChild(ul);
    }
    $("messages").appendChild(box);
    if (type === "ok") {
      window.setTimeout(function () {
        if (box.parentNode) box.parentNode.removeChild(box);
      }, 4000);
    }
  }

  function clearMessages() { clear($("messages")); }

  /** Pluralization: count(n, "notice", "notices") -> "1 notice" / "2 notices". */
  function count(n, singular, plural_) {
    return n + " " + (n === 1 ? singular : plural_);
  }

  /** "1 informational notice" / "2 informational notices". */
  function countInfo(n) {
    return count(n, L("informational notice", "aviso informativo"), L("informational notices", "avisos informativos"));
  }

  /** "Imported 1 rule." / "Imported 2 rules." (imported rules message). */
  function importedPhrase(n) {
    return L(
      "Imported " + count(n, "rule", "rules") + ".",
      "Importada" + (n === 1 ? " " : "s ") + count(n, "regla", "reglas") + ".");
  }

  /** List of problems the server sent in the error body (or null if there are none). */
  function problemsOf(e) {
    var body = e && (e.payload || e.data);
    var list = body && body.problems;
    return Array.isArray(list) && list.length ? list : null;
  }

  function pill(text, pillState, hint) {
    var p = $("pill");
    p.textContent = text;
    if (pillState) p.setAttribute("data-state", pillState);
    else p.removeAttribute("data-state");
    if (hint) p.title = hint;
    else p.removeAttribute("title");
  }

  /** Pill according to problems/warnings (same logic on load and on check). */
  function pillByResult(problems, warnings) {
    if (problems.length) {
      pill(count(problems.length, L("problem", "problema"), L("problems", "problemas")), "error",
        L("Press “Check rules” to see what to fix.", "Pulsa «Comprobar reglas» para ver qué corregir."));
    } else if (warnings.length) {
      pill(count(warnings.length, L("notice", "aviso"), L("notices", "avisos")), "notice",
        L("They are informational: they block nothing. Press “Check rules” to read them.",
          "Son informativos: no impiden nada. Pulsa «Comprobar reglas» para leerlos."));
    } else {
      pill(L("All good", "Todo en orden"), "ok");
    }
  }

  function catalog() {
    return (status && status.catalog) || { models: [], agents: [] };
  }

  function currentSettings() {
    return (status && status.settings) || {};
  }

  function agentByName(itemName) {
    var n = String(itemName || "").toLowerCase();
    var list = catalog().agents || [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].name).toLowerCase() === n) return list[i];
    }
    return null;
  }

  // ---------------------------------------------------------------- plan B

  // Plan B prefixes: the English ones and the legacy Spanish ones (agente:, modelo:, externo:).
  var PLANB_PREFIXES = { agent: "agent", agente: "agent", model: "model", modelo: "model", external: "external", externo: "external" };
  var RE_PLANB_PREFIX = /^(agent|agente|model|modelo|external|externo):(.+)$/i;

  /** Normalizes a Plan B to agent:X | model:prov/model | external:prov/model. */
  function normalizePlanB(value) {
    var v = String(value || "").trim();
    if (!v) return "";
    var m = v.match(RE_PLANB_PREFIX);
    if (m) return PLANB_PREFIXES[m[1].toLowerCase()] + ":" + m[2].trim();
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) ? "agent:" + v : v;
  }

  /** Abliterated twin of a model, only if it is in the catalog. */
  function abliteratedTwin(model, models) {
    var full = String(model || "").trim();
    if (!full || /-abliterated/i.test(full)) return null;
    var slash = full.indexOf("/");
    var prov = slash >= 0 ? full.slice(0, slash) : "";
    var id = slash >= 0 ? full.slice(slash + 1) : full;
    if (!id) return null;
    var candidates = [];
    var fast = id.match(/^(.*)-fast$/i);
    if (fast) candidates.push(fast[1] + "-abliterated-fast");
    candidates.push(id + "-abliterated");
    var list = models || [];
    for (var i = 0; i < candidates.length; i++) {
      var fullCandidate = (prov ? prov + "/" : "") + candidates[i];
      for (var j = 0; j < list.length; j++) {
        if (String(list[j]).toLowerCase() === fullCandidate.toLowerCase()) return fullCandidate;
      }
    }
    return null;
  }

  /** Model involved in a target (`agent:X`, `model:...`, `external:...` or name). */
  function modelOfTarget(type, destination) {
    var d = normalizePlanB(destination);
    if (!d || d === "agent:auto") return null;
    if (d.indexOf("model:") === 0) return d.slice(6).trim() || null;
    if (d.indexOf("external:") === 0) return d.slice(9).trim() || null;
    if (d.indexOf("agent:") === 0) d = d.slice(6).trim();
    if (type === "agent" || d.indexOf("/") < 0) {
      var ag = agentByName(d);
      return ag && ag.model ? ag.model : null;
    }
    return d;
  }

  /** Effective Plan B: explicit (fallback) or the abliterated twin of the target. */
  function planBOf(type, destination, fallback) {
    var written = String(fallback || "").trim();
    if (written) return { value: normalizePlanB(written), origin: "explicit" };
    var model = modelOfTarget(type, destination);
    if (model) {
      var twin = abliteratedTwin(model, catalog().models || []);
      if (twin) return { value: "model:" + twin, origin: "auto" };
    }
    return { value: "", origin: "none" };
  }

  /** Cell of the "Plan B" column; the automatic one looks different ("auto" chip). */
  function planBCell(planB) {
    if (!planB || !planB.value) return notApplicableCell("mono col-fallback");
    var td = create("td", "mono col-fallback" + (planB.origin === "auto" ? " planb--auto" : ""));
    td.appendChild(document.createTextNode(planB.value));
    td.title = planB.origin === "auto"
      ? L("Automatic: it is the target's abliterated twin", "Automático: es el gemelo abliterado del destino")
      : L("The rule's Plan B", "Plan B de la regla");
    if (planB.origin === "auto") {
      var chip = create("span", "chip chip--auto", "auto");
      chip.title = L("Suggested automatically: the target's abliterated twin", "Sugerido automáticamente: gemelo abliterado del destino");
      td.appendChild(chip);
    }
    return td;
  }

  // Expandable details row (presentation only). In narrow windows styles.css hides the
  // secondary columns (ID, Context, Plan B and Note); this button shows an extra row
  // with that same data. At full width the button and the row are not visible (display:none).
  var DETAIL_FIELDS = [[1, "ID"], [5, L("Context", "Contexto")], [6, "Plan B"], [7, L("Note", "Nota")]];
  var detailCount = 0;

  function appendWithDetail(body, tr, actionsContainer, itemName) {
    var detailId = "row-detail-" + (++detailCount);
    var detailRow = create("tr", "row-detail");
    detailRow.id = detailId;
    detailRow.hidden = true;
    var td = create("td");
    td.colSpan = 9;
    var dl = create("dl", "row-detail__list");
    DETAIL_FIELDS.forEach(function (c) {
      var cell = tr.children[c[0]];
      if (!cell) return;
      var item = create("div", "row-detail__item");
      item.appendChild(create("dt", null, c[1]));
      var dd = create("dd");
      Array.prototype.forEach.call(cell.childNodes, function (n) { dd.appendChild(n.cloneNode(true)); });
      item.appendChild(dd);
      dl.appendChild(item);
    });
    td.appendChild(dl);
    detailRow.appendChild(td);

    var b = create("button", "btn row-expand", L("Details", "Detalles"));
    b.type = "button";
    b.setAttribute("aria-expanded", "false");
    b.setAttribute("aria-controls", detailId);
    b.setAttribute("aria-label", L("Details of " + itemName, "Detalles de " + itemName));
    b.addEventListener("click", function () {
      var willOpen = detailRow.hidden;
      detailRow.hidden = !willOpen;
      b.setAttribute("aria-expanded", willOpen ? "true" : "false");
      tr.classList.toggle("row--open", willOpen);
    });
    actionsContainer.insertBefore(b, actionsContainer.firstChild);

    body.appendChild(tr);
    body.appendChild(detailRow);
  }

  // ---------------------------------------------------------------- tabs

  var tabs = Array.prototype.slice.call(document.querySelectorAll(".tab"));
  // data-panel value -> id of its panel.
  var PANEL_IDS = {
    rules: "panel-rules",
    settings: "panel-settings",
    catalog: "panel-catalog",
    conversations: "panel-conversations",
    destinations: "panel-destinations",
    capabilities: "panel-capabilities",
  };

  /** Name of the active panel (the one of the tab with the "active" class). */
  function activePanelName() {
    var current = tabs.filter(function (p) { return p.classList.contains("active"); })[0];
    return current ? current.getAttribute("data-panel") : null;
  }

  // Roving tabindex: only the active tab enters the tab order.
  function activatePanel(itemName, shouldFocus) {
    // Leaving Settings with unsaved changes warns before they are lost (same as the plan).
    var leavingSettings = activePanelName() === "settings" && itemName !== "settings";
    if (leavingSettings && !canLeaveSettings(L("you switch tab", "cambias de pestaña"))) return;
    // Warning accepted: the local edit is discarded, same as when switching conversation.
    if (leavingSettings && originalSettings) renderSettings();
    tabs.forEach(function (p) {
      var active = p.getAttribute("data-panel") === itemName;
      p.classList.toggle("active", active);
      p.setAttribute("aria-selected", active ? "true" : "false");
      p.setAttribute("tabindex", active ? "0" : "-1");
      var panel = $(PANEL_IDS[p.getAttribute("data-panel")] || "panel-" + p.getAttribute("data-panel"));
      if (panel) panel.classList.toggle("active", active);
      if (active && shouldFocus) p.focus();
    });
    hideTip();
    // The Conversations tab is loaded and polled only while it is open.
    if (typeof convOnShow === "function") {
      if (itemName === "conversations") convOnShow();
      else convStop();
    }
  }

  tabs.forEach(function (p, i) {
    p.addEventListener("click", function () { activatePanel(p.getAttribute("data-panel")); });
    p.addEventListener("keydown", function (e) {
      var destination = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") destination = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") destination = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") destination = 0;
      else if (e.key === "End") destination = tabs.length - 1;
      else return;
      e.preventDefault();
      activatePanel(tabs[destination].getAttribute("data-panel"), true);
    });
  });

  // ---------------------------------------------------------------- pop-up helps

  // Each header "?" has aria-describedby pointing to a hidden <p> with the text (that is what
  // the screen reader announces). The visible bubble is a copy with position:fixed, so
  // the table's overflow does not clip it. It opens with mouse, focus or touch; Escape closes it.
  var bubble = $("bubble");
  var activeTip = null;

  function showTip(btn) {
    var source = $(btn.getAttribute("aria-describedby"));
    if (!source) return;
    activeTip = btn;
    bubble.textContent = source.textContent;
    bubble.hidden = false;
    var r = btn.getBoundingClientRect();
    var width = bubble.offsetWidth;
    var height = bubble.offsetHeight;
    var vw = document.documentElement.clientWidth;
    var vh = document.documentElement.clientHeight;
    var leftPos = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), vw - width - 8);
    var topPos = r.bottom + 8;
    if (topPos + height > vh - 8) topPos = Math.max(8, r.top - height - 8);
    bubble.style.left = Math.round(leftPos) + "px";
    bubble.style.top = Math.round(topPos) + "px";
  }

  function hideTip() {
    activeTip = null;
    if (bubble) bubble.hidden = true;
  }

  Array.prototype.forEach.call(document.querySelectorAll(".tip"), function (b) {
    b.addEventListener("mouseenter", function () { showTip(b); });
    b.addEventListener("mouseleave", function () { if (document.activeElement !== b) hideTip(); });
    b.addEventListener("focus", function () { showTip(b); });
    b.addEventListener("blur", hideTip);
    b.addEventListener("click", function () {
      if (activeTip === b && !bubble.hidden) hideTip();
      else showTip(b);
    });
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && activeTip) hideTip();
  });
  // On scroll (including the one caused by the focus itself) the bubble is repositioned, not closed.
  function repositionTip() { if (activeTip && !bubble.hidden) showTip(activeTip); }
  window.addEventListener("scroll", repositionTip, true);
  window.addEventListener("resize", repositionTip);

  // ---------------------------------------------------------------- render: rules

  function contextText(r) { return r.type === "external" ? (r.context || "brief") : null; }

  /** "Not applicable" cell: visible dash, clear text for the screen reader. */
  function notApplicableCell(className) {
    var td = create("td", className);
    var dash = create("span", null, "—");
    dash.setAttribute("aria-hidden", "true");
    td.appendChild(dash);
    td.appendChild(create("span", "hidden", L("not applicable", "no aplica")));
    return td;
  }

  function textCell(className, value) {
    if (!value) return notApplicableCell(className);
    var td = create("td", className, value);
    td.title = value;
    return td;
  }

  function renderRules() {
    var body = $("body-rules");
    clear(body);
    var rules = (status && status.rules) || [];

    $("count-rules").textContent = String(rules.length);
    $("rules-empty").hidden = rules.length > 0;

    rules.forEach(function (r) {
      var tr = create("tr");
      if (r.enabled === false) tr.className = "inactive";

      // status
      var tdStatus = create("td");
      var toggleInput = create("input", "switch");
      toggleInput.type = "checkbox";
      toggleInput.checked = r.enabled !== false;
      toggleInput.setAttribute("role", "switch");
      toggleInput.setAttribute("aria-label", L("Rule " + r.id + " active (" + (r.model || "") + ")",
        "Regla " + r.id + " activa (" + (r.model || "") + ")"));
      toggleInput.addEventListener("change", function () { toggle(r, toggleInput); });
      tdStatus.appendChild(toggleInput);
      tr.appendChild(tdStatus);

      tr.appendChild(create("td", "mono col-id", r.id || ""));
      tr.appendChild(textCell("mono cut", r.model || ""));
      tr.appendChild(textCell("mono cut", r.destination || ""));

      var tdType = create("td");
      var typeChip = create("span", "chip chip--" + (r.type || "other"), typeLabel(r.type));
      typeChip.title = L("internal type: ", "tipo interno: ") + (r.type || "");
      tdType.appendChild(typeChip);
      tr.appendChild(tdType);

      var ctx = contextText(r);
      tr.appendChild(ctx ? create("td", "col-context", ctx) : notApplicableCell("col-context"));
      var planB = planBOf(r.type, r.destination, r.fallback || r["respaldo"]);
      tr.appendChild(planBCell(planB));
      tr.appendChild(create("td", "note", r.note || ""));

      var tdActions = create("td");
      var container = create("div", "actions-row");
      var editButton = create("button", "btn", L("Edit", "Editar"));
      editButton.type = "button";
      editButton.setAttribute("aria-label", L("Edit rule ", "Editar regla ") + r.id);
      editButton.addEventListener("click", function () { openModal(r); });
      var deleteButton = create("button", "btn danger", L("Delete", "Borrar"));
      deleteButton.type = "button";
      deleteButton.setAttribute("aria-label", L("Delete rule ", "Borrar regla ") + r.id);
      deleteButton.addEventListener("click", function () { deleteRule(r); });
      container.appendChild(editButton);
      container.appendChild(deleteButton);
      tdActions.appendChild(container);
      tr.appendChild(tdActions);

      appendWithDetail(body, tr, container, L("rule ", "la regla ") + r.id);
    });

    renderDefaults();
  }

  /** Active user rule that wins over a default row (same comparison as the plugin). */
  function overridingRule(provider, modelId) {
    var rules = (status && status.rules) || [];
    var full = (provider ? provider + "/" : "") + modelId;
    full = full.toLowerCase();
    var bareModel = String(modelId).toLowerCase();
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i];
      if (r.enabled === false) continue;
      var m = String(r.model || "").toLowerCase();
      if (m === full || m === bareModel) return r;
    }
    return null;
  }

  /** Note of a default row; warns if the target subagent does not exist in agents/. */
  function agentNote(itemName, text) {
    if ((catalog().agents || []).length && !agentByName(itemName)) {
      return text + L(" Careful: agents/" + itemName + ".md does not exist; create it or there will be nowhere to delegate to.",
        " Ojo: no existe agents/" + itemName + ".md; créalo o no habrá a dónde delegar.");
    }
    return text;
  }

  /** "Goes to" cell of a default row; the title says which model the subagent works with. */
  function agentCell(itemName) {
    var td = textCell("mono cut", itemName);
    var ag = agentByName(itemName);
    if (ag && ag.model) td.title = L(itemName + " works with " + ag.model, itemName + " trabaja con " + ag.model);
    return td;
  }

  /** Rows dimmed with the implicit behavior: pairs and mark → fallback subagent. */
  function renderDefaults() {
    var body = $("body-default");
    clear(body);
    var a = currentSettings();
    var provider = String(a.provider || "").trim();
    var mark = String(a.mark || "").trim();
    var fallbackAgent = String(a.defaultSubagent || "executor").trim();
    var off = a.enabled === false;

    $("notice-off").hidden = !off;
    $("default-sub").textContent = off
      ? L("off right now · it is turned on in Settings", "apagado ahora mismo · se enciende en Ajustes")
      : L("what happens without rules" + (provider ? ", only with " + provider + " models" : "") +
          " · not edited here, it comes from Settings",
        "lo que pasa sin reglas" + (provider ? ", solo con modelos de " + provider : "") +
          " · no se edita aquí, sale de Ajustes");

    var rows = [];
    Object.keys(a.pairs || {}).forEach(function (modelId) {
      rows.push({
        model: (provider ? provider + "/" : "") + modelId,
        mono: true,
        destination: a.pairs[modelId],
        note: agentNote(a.pairs[modelId], L("Its pair.", "Su pareja.")),
        substitute: overridingRule(provider, modelId),
      });
    });
    if (mark) {
      rows.push({
        model: L("Any other " + (provider ? provider + " " : "") + "model with “" + mark + "” in its name",
          "Cualquier otro modelo " + (provider ? "de " + provider + " " : "") + "con «" + mark + "» en el nombre"),
        mono: false,
        destination: fallbackAgent,
        note: agentNote(fallbackAgent, L("Generic fallback, for those without a pair.", "Reserva genérica, para quien no tiene pareja.")),
        substitute: null,
      });
    }

    rows.forEach(function (f) {
      var tr = create("tr", "default" + (f.substitute ? " replaced" : "") + (off ? " off" : ""));

      var tdStatus = create("td");
      tdStatus.appendChild(create("span", "label-default", L("default", "por defecto")));
      tr.appendChild(tdStatus);

      tr.appendChild(notApplicableCell("col-id"));
      tr.appendChild(textCell(f.mono ? "mono cut" : "cut cut--text", f.model));
      tr.appendChild(agentCell(f.destination));

      var tdType = create("td");
      tdType.appendChild(create("span", "chip chip--agent", typeLabel("agent")));
      tr.appendChild(tdType);

      tr.appendChild(notApplicableCell("col-context"));
      tr.appendChild(planBCell(planBOf("agent", f.destination, "")));

      var tdNote = create("td", "note");
      if (f.substitute) {
        compose(tdNote, [["strong", null, L("Replaced by your rule " + f.substitute.id + ".", "Sustituida por tu regla " + f.substitute.id + ".")]]);
      }
      else tdNote.appendChild(document.createTextNode(f.note));
      tr.appendChild(tdNote);

      var tdActionsD = create("td");
      var containerD = create("div", "actions-row");
      tdActionsD.appendChild(containerD);
      tr.appendChild(tdActionsD);
      appendWithDetail(body, tr, containerD, L("the default row of " + f.model, "la fila por defecto de " + f.model));
    });

    if (!rows.length) {
      var tr = create("tr", "default");
      var td = create("td", "empty-cell",
        L("There is no default behavior: without a mark or pairs in Settings, only what your rules say is delegated.",
          "No hay comportamiento por defecto: sin marca ni parejas en Ajustes, solo se delega lo que digan tus reglas."));
      td.colSpan = 9;
      tr.appendChild(td);
      body.appendChild(tr);
    }
  }

  function toggle(rule, control) {
    api("/api/rule/" + encodeURIComponent(rule.id) + "/status", {
      method: "POST",
      body: { enabled: control.checked },
    })
      .then(function () {
        notify("ok", control.checked
          ? L("Rule " + rule.id + " enabled.", "Regla " + rule.id + " activada.")
          : L("Rule " + rule.id + " disabled: the default applies again.",
            "Regla " + rule.id + " desactivada: vuelve a valer lo de por defecto."));
        return reload(true);
      })
      .catch(function (e) {
        control.checked = !control.checked;
        notify("error", L("Could not change rule " + rule.id + ".", "No se pudo cambiar la regla " + rule.id + "."), [explainError(e)]);
      });
  }

  function deleteRule(rule) {
    var ok = window.confirm(L(
      "Delete rule " + rule.id + "?\n\n" +
      "Now: " + rule.model + " → " + rule.destination + " (" + typeLabel(rule.type) + ").\n" +
      "Afterwards, when you use " + rule.model + " the default behavior will apply again.",
      "¿Borrar la regla " + rule.id + "?\n\n" +
      "Ahora: " + rule.model + " → " + rule.destination + " (" + typeLabel(rule.type) + ").\n" +
      "Después, cuando uses " + rule.model + " volverá a aplicarse el comportamiento por defecto.",
    ));
    if (!ok) return;
    api("/api/rule/" + encodeURIComponent(rule.id), { method: "DELETE" })
      .then(function () {
        notify("ok", L("Rule " + rule.id + " deleted.", "Regla " + rule.id + " borrada."));
        return reload(true);
      })
      .catch(function (e) {
        notify("error", L("Could not delete rule " + rule.id + ".", "No se pudo borrar la regla " + rule.id + "."), [explainError(e)]);
      });
  }

  // ---------------------------------------------------------------- modal

  // Visible labels of the types. The internal ids (agent | model | external) do not change:
  // they are the ones delegations.json stores and the plugin understands.
  var TYPE_LABELS = {
    agent: L("Use a profile", "Usar un perfil"),
    model: L("Change only the model", "Cambiar solo el modelo"),
    external: L("Go to another provider", "Salir a otro proveedor"),
  };

  function typeLabel(type) {
    return TYPE_LABELS[type] || String(type || "");
  }

  // Help texts per type. The target changes format depending on the type, so the help
  // of the Type block and of the Target field come from here (a single source of truth).
  var TYPE_HELP = {
    agent: {
      type: L("Delegates to a ready-made agent: it brings its own model, its instructions and its " +
        "tools. You only write its name.",
        "Delega en un agente ya preparado: trae su propio modelo, sus instrucciones y sus " +
        "herramientas. Solo escribes su nombre."),
      destination: L("Agent name, without a slash.", "Nombre del agente, sin barra."),
      example: "executor-qwen4",
      note: "",
      phrase: L("using a profile (a ready-made agent, with its own model and tools)",
        "usando un perfil (un agente ya preparado, con su propio modelo y herramientas)"),
    },
    model: {
      type: L("Delegates as always, but you choose the model. Useful to send the work to " +
        "another model without creating a new profile.",
        "Delega igual que siempre, pero tú eliges el modelo. Útil para enviar el trabajo a " +
        "otro modelo sin crear un perfil nuevo."),
      destination: L("provider/model.", "proveedor/modelo."),
      example: "refuseless/deepseek-v4.1-flash-1017",
      note: "",
      phrase: L("changing only the model", "cambiando solo el modelo"),
    },
    external: {
      type: L("Goes out to another program (Claude, Gemini, Codex…) in a separate thread, without the context of " +
        "this conversation.",
        "Sale a otro programa (Claude, Gemini, Codex…) en un hilo aparte, sin el contexto de " +
        "esta conversación."),
      destination: L("providerInstanceId/model (in T3 Code).", "providerInstanceId/modelo (en T3 Code)."),
      example: "claudeAgent/claude-opus-5-5",
      note: L("leave just claudeAgent/ for the default model; the legacy aliases (opus, sonnet, haiku, fable) resolve to the manifest slug",
        "deja solo claudeAgent/ para el modelo por defecto; los alias legacy (opus, sonnet, haiku, fable) se resuelven al slug del manifiesto"),
      phrase: L("going to another provider (a separate thread that does not see the history)",
        "saliendo a otro proveedor (un hilo aparte que no ve el historial)"),
    },
  };

  function typeHelp(type) {
    return TYPE_HELP[type] || TYPE_HELP.agent;
  }

  // Pairs known by model name. If Settings has an exact pair, that one wins.
  var PAIRS_BY_NAME = [
    { fragment: "qwen4", agent: "executor-qwen4", name: "Qwen4" },
    { fragment: "kimi", agent: "executor-kimi", name: "Kimi" },
    { fragment: "deepseek", agent: "executor-deepseek", name: "DeepSeek" },
  ];

  /**
   * Subagent that corresponds to a model, with the reason. null if there is no model.
   * Order: exact pair from Settings → pair by name → fallback subagent.
   */
  function suggestedAgent(model) {
    var m = String(model || "").trim().toLowerCase();
    if (!m) return null;
    var a = currentSettings();
    var bareModel = m.indexOf("/") >= 0 ? m.slice(m.indexOf("/") + 1) : m;
    var pairs = a.pairs || {};
    var keys = Object.keys(pairs);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === bareModel) {
        return { value: pairs[keys[i]], why: L("it is this model's pair in Settings", "es la pareja de este modelo en Ajustes") };
      }
    }
    for (var j = 0; j < PAIRS_BY_NAME.length; j++) {
      var p = PAIRS_BY_NAME[j];
      if (m.indexOf(p.fragment) >= 0) {
        return { value: p.agent, why: L("it is " + p.name + "'s pair: the same model without abliterated",
          "es la pareja de " + p.name + ": el mismo modelo sin abliterated") };
      }
    }
    var fallbackAgent = a.defaultSubagent || "executor";
    if (m.indexOf("glm") >= 0) {
      return { value: fallbackAgent, why: L("GLM has no pair of its own; " + fallbackAgent + " is the generic fallback subagent",
        "GLM no tiene pareja propia; " + fallbackAgent + " es el subagente genérico de reserva") };
    }
    return { value: fallbackAgent, why: L("this model has no known pair; " + fallbackAgent + " is the generic fallback subagent",
      "este modelo no tiene pareja conocida; " + fallbackAgent + " es el subagente genérico de reserva") };
  }

  /** Suggestion for the Target field according to type and model, or null. */
  function targetSuggestion(type, model) {
    if (type === "external") {
      return { value: "claudeAgent/claude-opus-5-5", why: L("it is T3 Code's real slug; replace claudeAgent with the providerInstanceId you use",
        "es el slug real de T3 Code; cambia claudeAgent por el providerInstanceId que uses") };
    }
    var ag = suggestedAgent(model);
    if (!ag) return null;
    if (type === "agent") return ag;
    // model type: the model that pair works with, if the catalog knows it.
    var info = agentByName(ag.value);
    if (info && info.model) {
      return { value: info.model, why: L("it is the model " + ag.value + " uses, the suggested pair",
        "es el modelo que usa " + ag.value + ", la pareja sugerida") };
    }
    return null;
  }

  /** Suggestion for the Plan B field: the abliterated twin of the target, with its reason. */
  function planBSuggestion(type, destination, model) {
    if (destination) {
      var p = planBOf(type, destination, "");
      if (p.origin === "auto") return { value: p.value, why: L("it is the target's abliterated twin", "es el gemelo abliterado del destino") };
      return null;
    }
    if (model) {
      var g = abliteratedTwin(model, catalog().models || []);
      if (g) return { value: "model:" + g, why: L("it is that model's abliterated twin", "es el gemelo abliterado de ese modelo") };
    }
    return null;
  }

  /**
   * Renders a suggestion under a field: the value, the reason and a button to apply it.
   * If the field already has that value, it confirms it instead of proposing it.
   */
  function renderSuggestion(fieldId, boxId, sug, empty) {
    var box = $(boxId);
    clear(box);
    box.className = "suggestion";
    var current = $(fieldId).value.trim();
    if (!sug) {
      if (empty) compose(box, [empty]);
      return;
    }
    if (current === sug.value) {
      box.classList.add("suggestion--ok");
      compose(box, [L("Matches the suggestion: ", "Coincide con la sugerencia: "), sug.why, "."]);
      return;
    }
    compose(box, [L("Suggestion: ", "Sugerencia: "), ["code", null, sug.value], " — ", sug.why, ". "]);
    var b = create("button", "btn btn--link", L("Use ", "Usar ") + sug.value);
    b.type = "button";
    b.addEventListener("click", function () {
      $(fieldId).value = sug.value;
      var sel = $(fieldId + "-sel");
      if (sel) {
        sel.dataset.manual = "";
        syncDropdown(fieldId);
      }
      checkField(fieldId);
      updatePreview();
      ($(fieldId).hidden && sel ? sel : $(fieldId)).focus();
    });
    box.appendChild(b);
  }

  /** Non-blocking warning if the target agent does not exist in agents/. */
  function missingAgentNotice(itemName) {
    if (!itemName || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(itemName)) return "";
    if (!(catalog().agents || []).length || agentByName(itemName)) return "";
    return L("agents/" + itemName + ".md does not exist: create it, or the work will have nowhere to go.",
      "No existe agents/" + itemName + ".md: créalo, o el trabajo no tendrá a dónde ir.");
  }

  // ---------------------------------------------------------------- modal dropdowns
  // Model, "Delegate to" and Plan B are chosen with a <select>. The <input>s (r-model, r-destination,
  // r-fallback) remain the source of truth: validation, preview and saving read them.
  // "Delegate to" is a SINGLE one for the three forms: its value is "type|target" and on choosing
  // r-type and r-destination are filled in (the form is deduced; "Other…" opens manual mode).

  var OTHER = "__other__";

  // Readable names of T3 Code's providerInstanceId values.
  var PROVIDER_NAMES = {
    claudeagent: "Claude Code",
    codex: "Codex",
    antigravity: "Antigravity",
    gemini: "Gemini",
    cursor: "Cursor",
    opencode: "OpenCode",
  };

  function providerName(id) {
    var clean = String(id || "").trim();
    return PROVIDER_NAMES[clean.toLowerCase()] || clean;
  }

  /** Externals from the target catalog (T3 Code's), only those that have a provider. */
  function catalogExternals() {
    return (targetsState().catalog.external || []).filter(function (e) {
      return e && String(e.providerInstanceId || "").trim();
    });
  }

  /** Groups of "Delegate to": [{title, options:[{value:"type|target", label}]}]. */
  function targetGroups() {
    var cat = catalog();
    var groups = [];
    // Other providers first, one per provider: "Claude Code · Claude Opus 5.5".
    var byProvider = {};
    var order = [];
    catalogExternals().forEach(function (e) {
      var p = String(e.providerInstanceId).trim();
      if (!byProvider[p]) {
        byProvider[p] = [];
        order.push(p);
      }
      byProvider[p].push({
        value: "external|" + p + "/" + (e.model || ""),
        label: providerName(p) + " · " + (e.label || e.model || ""),
      });
    });
    order.forEach(function (p) {
      byProvider[p].push({ value: "external|" + p + "/", label: providerName(p) + L(" · its default model", " · su modelo por defecto") });
      groups.push({ title: providerName(p) + L(" (another provider, separate thread in T3)", " (otro proveedor, hilo aparte en T3)"), options: byProvider[p] });
    });
    groups.push({ title: L("OpenCode profiles (subagents)", "Perfiles de OpenCode (subagentes)"), options: (cat.agents || []).map(function (a) {
      return { value: "agent|" + a.name, label: a.model ? a.name + " · " + a.model : a.name };
    }) });
    groups.push({ title: L("Another model with the same agent", "Otro modelo con el mismo agente"), options: (cat.models || []).map(function (m) {
      return { value: "model|" + m, label: m };
    }) });
    return groups;
  }

  /** Only OpenCode (plugin) and Claude Code (hook) can block the work tools. */
  var ADVISORY = L(" (the rule is given to the model as an instruction; it cannot be enforced)",
    " (la regla se le da al modelo como instrucción; no se puede imponer)");

  /** Groups of the conversation's model: the abliterated ones first, then those of each T3 provider. */
  function modelGroups() {
    var origins = catalog().origins || [];
    var models = (catalog().models || []).slice();
    // OpenCode's own models are not in opencode.json.
    origins.forEach(function (o) {
      if (o.driver === "opencode" && models.indexOf(o.value) < 0) models.push(o.value);
    });
    var byProvider = [];
    origins.forEach(function (o) {
      if (o.driver === "opencode") return;
      var g = byProvider.filter(function (x) { return x.id === o.provider; })[0];
      if (!g) {
        g = { id: o.provider, title: providerName(o.provider) + (o.driver === "claudeAgent" ? "" : ADVISORY), options: [] };
        byProvider.push(g);
      }
      g.options.push({ value: o.value, label: providerName(o.provider) + " · " + o.label });
    });
    var abl = models.filter(function (m) { return /abliterated/i.test(m); });
    var rest = models.filter(function (m) { return !/abliterated/i.test(m); });
    function op(m) { return { value: m, label: m }; }
    return [
      { title: L("Abliterated (the ones that delegate)", "Abliterated (los que delegan)"), options: abl.map(op) },
      { title: L("Other OpenCode models", "Otros modelos de OpenCode"), options: rest.map(op) },
    ].concat(byProvider);
  }

  /** Plan B option groups: profiles, models and externals, already with their prefix. */
  function planBGroups() {
    var cat = catalog();
    return [
      { title: L("Profiles (agent:)", "Perfiles (agent:)"), options: (cat.agents || []).map(function (a) {
        return { value: "agent:" + a.name, label: a.model ? a.name + " · " + a.model : a.name };
      }) },
      { title: L("Models (model:)", "Modelos (model:)"), options: (cat.models || []).map(function (m) {
        return { value: "model:" + m, label: m };
      }) },
      { title: L("Other providers (external:)", "Otros proveedores (external:)"), options: catalogExternals().map(function (e) {
        var p = String(e.providerInstanceId).trim();
        return { value: "external:" + p + "/" + (e.model || ""), label: providerName(p) + " · " + (e.label || e.model || "") };
      }) },
    ];
  }

  function simpleOption(value, label) {
    var o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    return o;
  }

  /** Fills a dropdown: first (empty) option, catalog groups and "Other…" at the end. */
  function fillDropdown(sel, first, groups) {
    clear(sel);
    sel.appendChild(simpleOption("", first));
    var total = 0;
    groups.forEach(function (g) {
      if (!g.options.length) return;
      total += g.options.length;
      var destination = sel;
      if (g.title) {
        destination = document.createElement("optgroup");
        destination.label = g.title;
        sel.appendChild(destination);
      }
      g.options.forEach(function (o) { destination.appendChild(simpleOption(o.value, o.label)); });
    });
    sel.appendChild(simpleOption(OTHER, L("Other (type it by hand)…", "Otro (escribir a mano)…")));
    sel.dataset.empty = total ? "" : "1";
    return total;
  }

  /** Rebuilds the modal's dropdowns with the current catalog. */
  function fillRuleDropdowns() {
    if (!fillDropdown($("r-model-sel"), L("— Choose the model —", "— Elige el modelo —"), modelGroups())) {
      $("r-model-sel").options[0].textContent = L("— There are no models: use “Other” —",
        "— No hay modelos: usa «Otro» —");
    }
    if (!fillDropdown($("r-destination-sel"), L("— Choose where to delegate —", "— Elige adónde delegar —"), targetGroups())) {
      $("r-destination-sel").options[0].textContent = L("— The catalog is empty: use “Other” —", "— El catálogo está vacío: usa «Otro» —");
    }
    fillDropdown($("r-fallback-sel"), L("Automatic (abliterated twin or fallback subagent)",
      "Automático (gemelo abliterado o subagente de reserva)"), planBGroups());
    // The free Plan B field suggests the values already prefixed.
    var list = $("list-planb");
    clear(list);
    planBGroups().forEach(function (g) {
      g.options.forEach(function (o) { list.appendChild(simpleOption(o.value, o.label)); });
    });
  }

  /** Does the dropdown have this option (not counting the empty one or "Other")? */
  function dropdownHas(sel, value) {
    if (!value || value === OTHER) return false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === value) return true;
    }
    return false;
  }

  /** "Delegate to" value for the current form and target. */
  function targetKey() {
    return $("r-type").value + "|" + $("r-destination").value.trim();
  }

  /**
   * Syncs the dropdown with its field: the catalog option if it exists; otherwise (or if the
   * user chose "Other"), "Other…" and manual mode (for the target) or the visible free field.
   */
  function syncDropdown(fieldId) {
    var sel = $(fieldId + "-sel");
    var input = $(fieldId);
    var isTarget = fieldId === "r-destination";
    var v = input.value.trim();
    var wanted = isTarget ? targetKey() : fieldId === "r-fallback" && v ? normalizePlanB(v) : v;
    var manual = sel.dataset.manual === "1";
    var visible;
    if (!manual && !v && !(fieldId !== "r-fallback" && sel.dataset.empty === "1")) {
      sel.value = "";
      visible = false;
    } else if (!manual && dropdownHas(sel, wanted)) {
      sel.value = wanted;
      visible = false;
    } else {
      sel.value = OTHER;
      visible = true;
    }
    if (isTarget) $("r-destination-manual").hidden = !visible;
    else input.hidden = !visible;
  }

  /** Plan B that is set automatically when choosing another provider: the model's paired profile. */
  function externalAutoPlanB() {
    var ag = suggestedAgent($("r-model").value.trim());
    return ag ? "agent:" + ag.value : "";
  }

  /**
   * Fills in what is deduced from the target: with another provider (which has no abliterated twin) the
   * Plan B becomes the model's paired profile, if the user did not choose another. If afterwards it changes
   * to a profile or a model, that automatic Plan B is removed (there the abliterated twin applies).
   */
  function applyAutomatics() {
    var fb = $("r-fallback");
    var fbSel = $("r-fallback-sel");
    var placed = fb.dataset.auto || "";
    var untouched = !fb.value.trim() || (placed && fb.value.trim() === placed);
    if (!untouched || fbSel.dataset.manual === "1") {
      fb.dataset.auto = "";
      return;
    }
    var newValue = $("r-type").value === "external" ? externalAutoPlanB() : "";
    fb.value = newValue;
    fb.dataset.auto = newValue;
    syncDropdown("r-fallback");
  }

  /** The user chooses in a dropdown: copies the value to the field, or opens the free field. */
  function chooseFromDropdown(fieldId) {
    var sel = $(fieldId + "-sel");
    var input = $(fieldId);
    if (sel.value === OTHER) {
      sel.dataset.manual = "1";
      if (fieldId === "r-destination") $("r-destination-manual").hidden = false;
      else input.hidden = false;
      input.focus();
    } else {
      sel.dataset.manual = "";
      if (fieldId === "r-destination") {
        var cut = sel.value.indexOf("|");
        if (cut > 0) {
          // "agente|…" from an older page is read as "agent".
          $("r-type").value = sel.value.slice(0, cut) === "agente" ? "agent" : sel.value.slice(0, cut);
          input.value = sel.value.slice(cut + 1);
        } else {
          input.value = "";
        }
        $("r-destination-manual").hidden = true;
      } else {
        input.value = sel.value;
        input.hidden = true;
      }
      if (fieldId === "r-fallback") $("r-fallback").dataset.auto = "";
    }
    if (fieldId === "r-destination") {
      updateType();
      if (input.value.trim() || sel.value === OTHER) checkField("r-destination");
    } else {
      checkField(fieldId);
    }
    if (fieldId !== "r-fallback") applyAutomatics();
    updatePreview();
  }

  /** Readable text of the chosen target ("Claude Code · Claude Opus 5.5"), or the value as is. */
  function chosenTargetLabel() {
    var sel = $("r-destination-sel");
    var key = targetKey();
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === key) return sel.options[i].textContent;
    }
    return $("r-destination").value.trim();
  }

  /** Natural-language preview, up to date with every form change. */
  function updatePreview() {
    var model = $("r-model").value.trim();
    var type = $("r-type").value;
    var destination = $("r-destination").value.trim();
    var t = typeHelp(type);
    var view = $("r-view");
    clear(view);

    compose(view, [
      L("When you use ", "Cuando uses "),
      model ? ["strong", "mono", model] : ["em", null, L("(choose the conversation model)", "(elige el modelo de la conversación)")],
      L(", the work will go to ", ", el trabajo irá a "),
      destination ? ["strong", null, chosenTargetLabel()] : ["em", null, L("(choose the destination)", "(elige el destino)")],
      " ",
      ["strong", null, t.phrase],
      ".",
    ]);
    if (type === "external") {
      compose(view, [L(" It receives the request in ", " Recibe el encargo en modo "), ["strong", null, $("r-context").value],
        L(" mode.", ".")]);
    }
    var planB = $("r-fallback").value.trim()
      ? normalizePlanB($("r-fallback").value.trim())
      : planBOf(type, destination, "").value;
    if (planB) {
      compose(view, [
        L(" If ", " Si "),
        type === "external"
          ? L("that provider is not available", "ese proveedor no está disponible")
          : L("the target is not available or refuses the task", "el destino no está disponible o rechaza la tarea"),
        L(", it will go to ", ", irá a "),
        ["strong", "mono", planB],
        ".",
      ]);
    } else if (type === "external") {
      var fallbackAgent = currentSettings().defaultSubagent || "executor";
      compose(view, [
        L(" No plan B: if that provider is not available, it will go to the fallback subagent ",
          " Sin plan B: si ese proveedor no está disponible, irá al subagente de reserva "),
        ["strong", "mono", fallbackAgent],
        ".",
      ]);
    }
    if (!$("r-enabled").checked) {
      compose(view, [" ", ["strong", null, L("It is off:", "Está apagada:")],
        L(" it is saved, but meanwhile the default applies.", " se guarda, pero mientras tanto vale lo de por defecto.")]);
    }

    // Suggestions (target and plan B).
    // With a target already chosen from the list the suggestion is redundant: only with the field empty or manual.
    var chosenFromList = destination && $("r-destination-sel").value !== OTHER && $("r-destination-sel").value !== "";
    renderSuggestion("r-destination", "r-destination-suggestion", chosenFromList ? null : targetSuggestion(type, model),
      model ? "" : L("Choose the conversation model first and we will suggest a destination.",
        "Elige primero el modelo de la conversación y te sugeriremos un destino."));
    var notice = type === "external" ? "" : missingAgentNotice(type === "agent" ? destination : "");
    if (notice) $("r-destination-suggestion").appendChild(create("span", "suggestion__notice", notice));
    renderSuggestion("r-fallback", "r-fallback-suggestion", planBSuggestion(type, destination, model), "");
  }

  function markField(field, message) {
    var input = $(field);
    var err = $(field + "-error");
    if (err) err.textContent = message || "";
    var sel = $(field + "-sel");
    [input, sel].forEach(function (el) {
      if (!el) return;
      if (message) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
    });
  }

  /** Clears messages and aria-invalid without validating (when opening the modal). */
  function clearValidation() {
    markField("r-model", "");
    markField("r-destination", "");
    markField("r-fallback", "");
    $("errors-rule").textContent = "";
  }

  // Messages that say what to do. Used by validation while typing and by the submit one.
  var MSG = {
    modelMissing: L("Write the conversation model, e.g. refuseless/qwen4-35b-abliterated.",
      "Escribe el modelo de la conversación, p. ej. refuseless/qwen4-35b-abliterated."),
    modelSpaces: L("Remove the spaces from the model: it is written as provider/model.",
      "Quita los espacios del modelo: se escribe como proveedor/modelo."),
    destinationMissing: L("Choose the destination in the list (or “Other” to type it) or press “Use” in the suggestion.",
      "Elige el destino en la lista (o «Otro» para escribirlo) o pulsa «Usar» en la sugerencia."),
    destinationAgent: L("For “Use a profile” write only the subagent's name, without “/” (e.g. executor-qwen4). " +
      "If you want to force a model, change the way to “Change only the model”.",
      "Para «Usar un perfil» escribe solo el nombre del subagente, sin «/» (p. ej. executor-qwen4). " +
      "Si quieres forzar un modelo, cambia la forma a «Cambiar solo el modelo»."),
    destinationModel: L("For “Change only the model” write provider/model, e.g. refuseless/deepseek-v4.1-flash-fast.",
      "Para «Cambiar solo el modelo» escribe proveedor/modelo, p. ej. refuseless/deepseek-v4.1-flash-fast."),
    destinationExternal: L("For “Go to another provider” write providerInstanceId/model (e.g. claudeAgent/claude-opus-5-5) " +
      "or just claudeAgent/ for its default model. The legacy aliases resolve to the manifest slug.",
      "Para «Salir a otro proveedor» escribe providerInstanceId/modelo (p. ej. claudeAgent/claude-opus-5-5) " +
      "o solo claudeAgent/ para su modelo por defecto. Los alias legacy se resuelven al slug del manifiesto."),
    fallbackFormat: L("Plan B is written as agent:NAME, model:provider/model or " +
      "external:provider/model (the bare subagent name also works).",
      "El Plan B se escribe como agent:NOMBRE, model:proveedor/modelo o " +
      "external:proveedor/modelo (también vale el nombre del subagente a secas)."),
  };

  /** Is the text a valid Plan B? */
  function isValidPlanB(value) {
    var v = String(value || "").trim();
    if (!v) return true;
    if (RE_PLANB_PREFIX.test(v)) return true;
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);
  }

  /** Validates a single field and renders its message. Used while typing, not on open. */
  function checkField(field) {
    var model = $("r-model").value.trim();
    var type = $("r-type").value;
    var destination = $("r-destination").value.trim();
    var fallback = $("r-fallback").value.trim();
    var message = "";

    if (field === "r-model") {
      if (!model) message = MSG.modelMissing;
      else if (/\s/.test(model)) message = MSG.modelSpaces;
    } else if (field === "r-destination") {
      if (!destination) message = MSG.destinationMissing;
      else if (type === "agent" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(destination)) {
        message = MSG.destinationAgent;
      } else if (type === "model" && !/^[^/\s]+\/[^/\s]+$/.test(destination)) {
        message = MSG.destinationModel;
      } else if (type === "external" && !/^[^/\s]+\/[^/\s]*$/.test(destination)) {
        message = MSG.destinationExternal;
      }
    } else if (field === "r-fallback") {
      if (!isValidPlanB(fallback)) message = MSG.fallbackFormat;
    }
    markField(field, message);
  }

  function validateForm() {
    var type = $("r-type").value;
    var problems = [];

    ["r-model", "r-destination", "r-fallback"].forEach(function (c) {
      checkField(c);
      var err = $(c + "-error");
      if (err && err.textContent) problems.push(err.textContent);
    });
    return problems;
  }

  function openModal(rule) {
    editingId = rule ? rule.id : null;
    $("modal-title").textContent = rule ? L("Edit rule ", "Editar regla ") + rule.id : L("New rule", "Nueva regla");
    $("btn-save-rule").textContent = rule ? L("Save changes", "Guardar cambios") : L("Create rule", "Crear regla");
    $("r-id").value = rule ? rule.id : "";
    $("r-model").value = rule ? rule.model || "" : "";
    $("r-type").value = rule ? rule.type || "agent" : "agent";
    // The target is NOT preloaded: the suggestion (with its reason) appears under the field.
    $("r-destination").value = rule ? rule.destination || "" : "";
    $("r-context").value = rule && (rule.context === "full" || rule.context === "completo") ? "full" : "brief";
    $("r-fallback").value = rule ? normalizePlanB(rule.fallback || rule["respaldo"] || "") : "";
    $("r-note").value = rule && rule.note ? rule.note : "";
    $("r-enabled").checked = !rule || rule.enabled !== false;
    $("r-model-sel").dataset.manual = "";
    $("r-destination-sel").dataset.manual = "";
    $("r-fallback-sel").dataset.manual = "";
    $("r-fallback").dataset.auto = "";
    updateType();
    // Do not validate on open: empty fields must not be marked red before the
    // user types. When editing, existing values are shown without error.
    clearValidation();
    var dlg = $("modal-rule");
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    ($("r-model").hidden ? $("r-model-sel") : $("r-model")).focus();
  }

  function closeModal() {
    var dlg = $("modal-rule");
    if (typeof dlg.close === "function") dlg.close();
    else dlg.removeAttribute("open");
    editingId = null;
  }

  /** Fills in the help and the dropdowns according to the form. */
  function updateType() {
    var type = $("r-type").value;
    var t = typeHelp(type);
    $("row-external").style.display = type === "external" ? "" : "none";
    // Target help: format, example and (if there is one) note. The placeholder follows the example.
    $("r-destination-help-text").textContent = t.destination;
    $("r-destination-example").textContent = t.example;
    $("r-destination-note").textContent = t.note ? "(" + t.note + ")" : "";
    $("r-destination").placeholder = L("e.g. ", "p. ej. ") + t.example;
    // Target suggestions according to the type.
    var list = $("list-destinations");
    clear(list);
    var cat = catalog();
    var options = type === "agent" ? cat.agents.map(function (a) { return a.name; }) : cat.models;
    options.forEach(function (v) {
      var o = document.createElement("option");
      o.value = v;
      list.appendChild(o);
    });
    // Dropdowns (model, "Delegate to" and Plan B) with the current catalog.
    fillRuleDropdowns();
    syncDropdown("r-model");
    syncDropdown("r-destination");
    syncDropdown("r-fallback");
    // The form is deduced from the chosen target: it says which one it is and what it does.
    if (!$("r-destination").value.trim() && $("r-destination-sel").value !== OTHER) {
      $("r-type-help").textContent = L("Choose a provider (Claude Code, Codex…), a profile or a model: " +
        "the way to delegate is deduced from what you choose.",
        "Elige un proveedor (Claude Code, Codex…), un perfil o un modelo: " +
        "la forma de delegar se deduce de lo que elijas.");
    } else {
      $("r-type-help").textContent = typeLabel(type) + ": " + t.type;
    }
    // If there was already an error on the target, it is re-evaluated with the new type's format.
    if ($("r-destination").getAttribute("aria-invalid") === "true") checkField("r-destination");
    updatePreview();
  }

  function saveRule(ev) {
    ev.preventDefault();
    var problems = validateForm();
    if (problems.length) {
      showRuleErrors(problems);
      return;
    }
    var data = {
      model: $("r-model").value.trim(),
      type: $("r-type").value,
      destination: $("r-destination").value.trim(),
      enabled: $("r-enabled").checked,
    };
    // `note` and `fallback` are ALWAYS sent (even if empty): otherwise, when editing a
    // rule and clearing the text or the Plan B, the core's editRule kept the previous value.
    data.note = $("r-note").value.trim();
    var planB = $("r-fallback").value.trim();
    data.fallback = planB ? normalizePlanB(planB) : "";
    if (data.type === "external") {
      data.context = $("r-context").value;
    }

    var wasEdit = !!editingId;
    var request = wasEdit
      ? api("/api/rule/" + encodeURIComponent(editingId), { method: "PUT", body: data })
      : api("/api/rule", { method: "POST", body: data });

    request
      .then(function () {
        closeModal();
        var title = wasEdit ? L("Rule updated.", "Regla actualizada.") : L("Rule created.", "Regla creada.");
        notify("ok", data.enabled
          ? title + L(" It applies the next time " + data.model + " delegates.", " Se aplica la próxima vez que " + data.model + " delegue.")
          : title + L(" It is off: turn it on in the table when you want to use it.", " Está apagada: actívala en la tabla cuando quieras usarla."));
        return reload(true);
      })
      .catch(function (e) {
        showRuleErrors(problemsOf(e) || [explainError(e)]);
      });
  }

  function showRuleErrors(list) {
    var box = $("errors-rule");
    clear(box);
    if (!list.length) return;
    box.appendChild(create("strong", null, L("Not saved. Fix this and press Save again:", "No se ha guardado. Corrige esto y vuelve a pulsar Guardar:")));
    var ul = create("ul");
    list.forEach(function (t) { ul.appendChild(create("li", null, t)); });
    box.appendChild(ul);
  }

  // ---------------------------------------------------------------- render: settings

  function renderSettings() {
    var a = currentSettings();
    $("path-settings").textContent = (status && status.settingsFile) || "abliterated-optimizer.json";
    $("set-enabled").checked = a.enabled !== false;
    $("set-ask-destination").checked = a.askDestination === true;
    $("set-plan-always").checked = a.alwaysPlan === true;
    // On by default (same as the plugin): only an explicit `false` turns it off.
    $("set-plan-parallel").checked = a.parallelPlan !== false;
    $("set-plan-threads-t3").checked = a.planT3Threads !== false;
    $("set-fallback-refusal").value = refusalValue(a.refusalFallback);
    var cleanup = /^(\d+)([dh])$/.exec(a.cleanupAfter || "");
    $("set-cleanup-unit").value = cleanup ? cleanup[2] : "never";
    if (cleanup) $("set-cleanup-amount").value = cleanup[1];
    showCleanupAmount();
    $("set-mark").value = a.mark || "";
    $("set-subagent").value = a.defaultSubagent || "";
    $("set-provider").value = a.provider || "";
    renderPairs(a.pairs || {});
    renderChips("chips-respect", a.respectedAgents || [], "respectedAgents");
    renderTools(a.allowed || []);
    originalSettings = JSON.parse(JSON.stringify(a));
    renderUnsavedSettings();
  }

  /** The number is only needed with days or hours. */
  function showCleanupAmount() {
    $("set-cleanup-amount").hidden = $("set-cleanup-unit").value === "never";
  }

  /** Value of the "if the destination refuses" selector; the legacy "preguntar" is "ask". */
  function refusalValue(v) {
    if (v === "preguntar") return "ask";
    return v === "ask" || v === "off" ? v : "auto";
  }

  /** Normalizes the settings to compare them: applies the same defaults that the
   *  form renders and sorts the lists (the plugin merges by short name, the order
   *  of allowed/respectedAgents does not matter). */
  function normalizeForCompare(a) {
    return {
      enabled: a.enabled !== false,
      askDestination: a.askDestination === true,
      alwaysPlan: a.alwaysPlan === true,
      parallelPlan: a.parallelPlan !== false,
      planT3Threads: a.planT3Threads !== false,
      refusalFallback: refusalValue(a.refusalFallback),
      cleanupAfter: a.cleanupAfter || "never",
      provider: a.provider || "",
      mark: a.mark || "",
      defaultSubagent: a.defaultSubagent || "",
      pairs: a.pairs || {},
      respectedAgents: (a.respectedAgents || []).slice().sort(),
      allowed: (a.allowed || []).slice().sort(),
    };
  }

  /** Does the form differ from the loaded state in any key? The base is originalSettings,
   *  the copy of status.settings that renderSettings() fixed on load or save (comparing against
   *  the raw status.settings would give false "dirty" results because of the form's default values). */
  function settingsDirty() {
    if (!originalSettings) return false;
    return JSON.stringify(normalizeForCompare(originalSettings)) !==
      JSON.stringify(normalizeForCompare(readSettingsForm()));
  }

  /** Persistent unsaved-changes indicator: visible while the form differs. */
  function renderUnsavedSettings() {
    $("settings-without-save").hidden = !settingsDirty();
  }

  /** With unsaved Settings changes, asks permission before losing them. true = continue. */
  function canLeaveSettings(reason) {
    if (!settingsDirty()) return true;
    return window.confirm(L(
      "You have unsaved changes in Settings.\n\n" +
      "If " + reason + " now they will be lost. Save them first with “Save settings” " +
      "or cancel to keep editing.",
      "Tienes cambios sin guardar en Ajustes.\n\n" +
      "Si " + reason + " ahora se perderán. Guárdalos antes con «Guardar ajustes» " +
      "o cancela para seguir editando.",
    ));
  }

  function renderPairs(pairs) {
    var container = $("pairs");
    clear(container);
    var entries = Object.entries(pairs);
    if (!entries.length) {
      container.appendChild(create("p", "help",
        L("No pairs: every model with the mark will go to the fallback subagent. Add one to give a model its own subagent.",
          "Sin parejas: todo modelo con la marca irá al subagente de reserva. Añade una para darle a un modelo su propio subagente.")));
      return;
    }
    entries.forEach(function (pair) {
      container.appendChild(pairRow(pair[0], pair[1]));
    });
  }

  function pairRow(model, agent) {
    var row = create("div", "pair");
    var modelInput = document.createElement("input");
    modelInput.type = "text";
    modelInput.value = model || "";
    modelInput.placeholder = "qwen4-35b-abliterated";
    modelInput.setAttribute("list", "list-models");
    modelInput.setAttribute("aria-label", L("Abliterated model of the pair (without provider)", "Modelo abliterated de la pareja (sin proveedor)"));
    var agentInput = document.createElement("input");
    agentInput.type = "text";
    agentInput.value = agent || "";
    agentInput.placeholder = "executor-qwen4";
    agentInput.setAttribute("list", "list-agents");
    agentInput.setAttribute("aria-label", L("Subagent acting as the pair", "Subagente que hace de pareja"));
    var b = create("button", "btn danger", L("Remove", "Quitar"));
    b.type = "button";
    b.setAttribute("aria-label", model ? L("Remove pair ", "Quitar pareja ") + model : L("Remove new pair", "Quitar pareja nueva"));
    b.addEventListener("click", function () { row.parentNode.removeChild(row); });
    row.appendChild(modelInput);
    row.appendChild(agentInput);
    row.appendChild(b);
    return row;
  }

  function renderChips(id, values, field) {
    var container = $(id);
    clear(container);
    values.forEach(function (v) {
      var chip = create("span", "chip", v);
      var b = create("button", null, "×");
      b.type = "button";
      b.setAttribute("aria-label", L("Remove ", "Quitar ") + v);
      b.addEventListener("click", function () { removeChip(field, v); });
      chip.appendChild(b);
      container.appendChild(chip);
    });
  }

  /**
   * Values of a chip container. CONTRACT (see styles.css): the first child node of
   * .chip is the value's text; the button's "×" comes after.
   */
  function chipsOf(id) {
    return Array.prototype.map.call(document.querySelectorAll("#" + id + " .chip"), function (c) {
      // The chip's text includes the button's "×": the first text node is taken.
      return (c.firstChild && c.firstChild.nodeValue ? c.firstChild.nodeValue : c.textContent).trim();
    });
  }

  function removeChip(field, value) {
    if (field === "allowed") {
      // The allowed chips hold ONLY the manual entries (those not in the
      // catalog): that chip is removed without touching the checkboxes, which never live in a chip.
      var remaining = chipsOf("chips-allowed").filter(function (v) { return v !== value; });
      renderChips("chips-allowed", remaining, "allowed");
      return;
    }
    var a = readSettingsForm();
    a[field] = (a[field] || []).filter(function (v) { return v !== value; });
    renderChips("chips-respect", a.respectedAgents, "respectedAgents");
  }

  // ---------------------------------------------------------------- settings: tools catalog

  /** Fallback internal tools (if the server does not send `internalTools`): always checked.
   *  Must match INTERNAL_ALLOWED of the plugin/core (v3: plan + management from the chat). */
  var INTERNAL_TOOLS_FALLBACK = [
    "propose_plan",
    "mark_task",
    "cancel_plan",
    "open_ui",
    "list_rules",
    "list_destinations",
    "get_plan",
    "list_capabilities",
    "set_rule_enabled",
    "set_destination",
  ];

  /** Short name of a tool: same logic as the plugin and the core (mcp__x__read -> read). */
  function shortOf(itemName) {
    var t = String(itemName || "");
    var i = t.lastIndexOf("__");
    if (i >= 0) return t.slice(i + 2).toLowerCase();
    var j = t.lastIndexOf(":");
    if (j >= 0) return t.slice(j + 1).toLowerCase();
    return t.toLowerCase();
  }

  /** Reads /api/tools (catalog the plugin dumps into tools-catalog.json). Never throws. */
  function loadTools() {
    return api("/api/tools")
      .then(function (r) { toolsCatalog = r || null; })
      .catch(function () { toolsCatalog = null; });
  }

  /** true if there is a usable catalog (it exists and has at least one tool). */
  function hasToolsCatalog() {
    return !!(toolsCatalog && toolsCatalog.exists && (toolsCatalog.tools || []).length);
  }

  /** Tools the plugin always merges into `allowed` (they are checked and disabled). */
  function getInternalTools() {
    var v = toolsCatalog && Array.isArray(toolsCatalog.internalTools)
      ? toolsCatalog.internalTools
      : INTERNAL_TOOLS_FALLBACK;
    return v.map(String);
  }

  /** Map short -> true with the catalog's short names: separates checks from manual chips. */
  function catalogShorts() {
    var set = {};
    ((toolsCatalog && toolsCatalog.tools) || []).forEach(function (t) {
      set[String(t.short)] = true;
    });
    return set;
  }

  /**
   * Renders the compact allowed section: only the plugin's internal tools (checked and
   * disabled; the plugin always merges them into `allowed`) and the manual chips for the
   * allowed values that are not in the catalog. The long (host/MCP) catalog is no longer
   * listed: to manage it, edit abliterated-optimizer.json. Without a catalog (or empty) it falls back to
   * the usual manual mode: all values as chips and a notice that explains why.
   */
  function renderTools(allowed) {
    var box = $("tools-box");
    var notice = $("tools-notice");
    var vals = allowed || [];

    if (!hasToolsCatalog()) {
      box.hidden = true;
      notice.hidden = false;
      notice.textContent = (toolsCatalog && toolsCatalog.notice) ||
        L("Could not read the tools catalog; add by hand the ones you want to allow with the input below.",
          "No se pudo leer el catálogo de tools; añade a mano las que quieras permitir con la entrada de abajo.");
      renderChips("chips-allowed", vals, "allowed");
      return;
    }

    notice.hidden = true;
    box.hidden = false;

    // Only the internal ones, fixed: checked and disabled (no host/MCP groups).
    var internalTools = getInternalTools();
    var list = $("list-tools");
    clear(list);
    internalTools.forEach(function (short) { list.appendChild(internalToolRow(short)); });

    // Manual chips: only the values that are NOT in the catalog (and not internal, which
    // are always active). On save they are merged with the internal ones and with what was already saved
    // from the catalog (readSettingsForm).
    var shorts = catalogShorts();
    var manualEntries = vals.filter(function (p) {
      var v = String(p);
      return !shorts[v] && internalTools.indexOf(v) < 0;
    });
    renderChips("chips-allowed", manualEntries, "allowed");
  }

  /**
   * Fixed row of a plugin internal tool: checked and disabled checkbox (the plugin
   * always merges it into `allowed`, it cannot be removed).
   */
  function internalToolRow(short) {
    var row = create("label", "tools__row");
    row.setAttribute("data-short", String(short));
    var cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "tools__check";
    cb.checked = true;
    cb.disabled = true;
    cb.title = L("Plugin internal tool: always allowed (it cannot be removed)", "Tool interna del plugin: siempre permitida (no se puede quitar)");
    row.appendChild(cb);
    row.appendChild(create("span", "tools__name", String(short)));
    return row;
  }

  /** Short names of the tools checked with a checkbox (the internal ones; empty if there is no catalog). */
  function checkedTools() {
    return Array.prototype.map.call(
      document.querySelectorAll('#list-tools input[type="checkbox"]:checked'),
      function (c) { return c.getAttribute("data-short"); },
    ).filter(Boolean);
  }

  function readSettingsForm() {
    var pairs = {};
    var rows = document.querySelectorAll("#pairs .pair");
    for (var i = 0; i < rows.length; i++) {
      var inputs = rows[i].querySelectorAll("input");
      var m = inputs[0].value.trim();
      var a = inputs[1].value.trim();
      if (m && a) pairs[m] = a;
    }
    // allowed = checked internals ∪ manual chips ∪ what was already saved from the catalog.
    // The panel no longer renders the catalog (host/MCP): what was saved is kept
    // as is on save (it is not deleted from here; the JSON is edited by hand). Without a catalog, the
    // chips already carry all the values and the union reduces to the old behavior.
    // The plugin normalizes by short name and merges the internal ones, so the order does not matter.
    var allowed = checkedTools();
    chipsOf("chips-allowed").forEach(function (v) {
      if (allowed.indexOf(v) < 0) allowed.push(v);
    });
    if (originalSettings && hasToolsCatalog()) {
      var shorts = catalogShorts();
      (originalSettings.allowed || []).forEach(function (v) {
        var s = String(v);
        if (shorts[s] && allowed.indexOf(s) < 0) allowed.push(s);
      });
    }
    return {
      enabled: $("set-enabled").checked,
      askDestination: $("set-ask-destination").checked,
      alwaysPlan: $("set-plan-always").checked,
      parallelPlan: $("set-plan-parallel").checked,
      planT3Threads: $("set-plan-threads-t3").checked,
      refusalFallback: $("set-fallback-refusal").value,
      cleanupAfter: $("set-cleanup-unit").value === "never"
        ? "never"
        : $("set-cleanup-amount").value.trim() + $("set-cleanup-unit").value,
      provider: $("set-provider").value.trim(),
      mark: $("set-mark").value.trim(),
      defaultSubagent: $("set-subagent").value.trim(),
      pairs: pairs,
      respectedAgents: chipsOf("chips-respect"),
      allowed: allowed,
    };
  }

  // Only one Settings write at a time: if a switch is pressed while the previous
  // PUT is still in flight, it is ignored (the switches stay disabled until it
  // finishes) to avoid chaining writes that overwrite each other.
  var savingSettings = false;
  // Switch -> key in the settings file. Switches are saved ALONE and send only
  // their field (see saveSingleSetting).
  var SWITCH_KEYS = {
    "set-enabled": "enabled",
    "set-ask-destination": "askDestination",
    "set-plan-always": "alwaysPlan",
    "set-plan-parallel": "parallelPlan",
    "set-plan-threads-t3": "planT3Threads",
  };
  var SETTINGS_SWITCHES = Object.keys(SWITCH_KEYS);

  function lockSettingsSwitches(lock) {
    SETTINGS_SWITCHES.forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = !!lock;
    });
  }

  /** Value that renderSettings renders for a switch key (with its default values). */
  function switchValue(a, key) {
    if (key === "enabled") return a.enabled !== false;
    if (key === "parallelPlan") return a.parallelPlan !== false;
    return a[key] === true;
  }

  /**
   * Saves ONE Settings switch sending ONLY that field. The PUT accepts partial keys
   * (lib/delegations-core.mjs merges with the file), so a tab with a stale form
   * can no longer revert what was saved in another window: before, the ENTIRE form was resent and,
   * e.g., `alwaysPlan` went back to that tab's old value.
   * The form is not re-rendered (unsaved texts/pairs would be lost): only the switch and
   * the comparison base are updated.
   */
  function saveSingleSetting(id) {
    var key = SWITCH_KEYS[id];
    var el = $(id);
    if (!key || !el || savingSettings) return;
    var data = {};
    data[key] = el.checked === true;
    savingSettings = true;
    lockSettingsSwitches(true);
    api("/api/settings", { method: "PUT", body: data })
      .then(function (r) {
        if (status) status.settings = r.settings;
        if (r && r.settings) originalSettings = JSON.parse(JSON.stringify(r.settings));
        notify("ok", L("Settings saved. The plugin will use them on the next delegation.",
          "Ajustes guardados. El plugin los usará en la próxima delegación."));
        return reload(true);
      })
      .catch(function (e) {
        // Back to what is in the file: what looks on is what is applied.
        el.checked = switchValue(originalSettings || currentSettings(), key);
        notify("error", L("The switch was not saved. Fix this and try again:",
          "No se ha guardado el interruptor. Corrige esto y vuelve a intentarlo:"),
          problemsOf(e) || [explainError(e)]);
      })
      .then(function () {
        savingSettings = false;
        lockSettingsSwitches(false);
        renderUnsavedSettings();
      });
  }

  function saveSettings(ev) {
    if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
    if (savingSettings) return;
    savingSettings = true;
    lockSettingsSwitches(true);
    var data = readSettingsForm();
    api("/api/settings", { method: "PUT", body: data })
      .then(function (r) {
        notify("ok", L("Settings saved. The plugin will use them on the next delegation.",
          "Ajustes guardados. El plugin los usará en la próxima delegación."));
        if (status) status.settings = r.settings;
        renderSettings();
        return reload(true);
      })
      .catch(function (e) {
        notify("error", L("The settings were not saved. Fix this and press “Save settings” again:",
          "No se han guardado los ajustes. Corrige esto y vuelve a pulsar «Guardar ajustes»:"),
          problemsOf(e) || [explainError(e)]);
      })
      .then(function () {
        savingSettings = false;
        lockSettingsSwitches(false);
      });
  }

  // ---------------------------------------------------------------- catalog

  function renderCatalog() {
    var cat = catalog();

    var modelsContainer = $("cat-models");
    if (modelsContainer) {
      clear(modelsContainer);
      cat.models.forEach(function (m) {
        var li = create("li");
        li.appendChild(create("span", null, m));
        modelsContainer.appendChild(li);
      });
      $("count-models").textContent = String(cat.models.length);
    }

    var agentsContainer = $("cat-agents");
    if (agentsContainer) {
      clear(agentsContainer);
      cat.agents.forEach(function (a) {
        var li = create("li");
        li.appendChild(document.createTextNode(a.name));
        li.appendChild(create("span", null, a.model || a.mode || ""));
        agentsContainer.appendChild(li);
      });
      $("count-agents").textContent = String(cat.agents.length);
    }

    // datalists
    var modelsDatalist = $("list-models");
    if (modelsDatalist) {
      clear(modelsDatalist);
      cat.models.forEach(function (m) {
        var o = document.createElement("option");
        o.value = m;
        modelsDatalist.appendChild(o);
      });
    }
    var agentsDatalist = $("list-agents");
    if (agentsDatalist) {
      clear(agentsDatalist);
      cat.agents.forEach(function (a) {
        var o = document.createElement("option");
        o.value = a.name;
        if (a.model) o.label = a.model;
        agentsDatalist.appendChild(o);
      });
    }
    updateType();
  }

  // ---------------------------------------------------------------- targets

  /** Target catalog as the server sends it ({exists, file, catalog, error}). */
  function targetsState() {
    var d = status && status.destinations;
    if (!d || typeof d !== "object") return { exists: false, file: "", error: null, catalog: { local: [], external: [] } };
    return {
      exists: d.exists === true,
      file: d.file || "",
      error: d.error || null,
      catalog: d.catalog || { local: [], external: [] },
    };
  }

  /** Origin chip: "manual" (yours) or "T3" (read from T3 Code). */
  function originChip(manual) {
    return create("span", "chip" + (manual ? " chip--manual" : ""), manual ? "manual" : "T3");
  }

  function renderTargets() {
    var body = $("body-destinations");
    if (!body) return;
    clear(body);

    var d = targetsState();
    var local = d.catalog.local || [];
    var external = d.catalog.external || [];
    var total = local.length + external.length;

    $("count-destinations").textContent = String(total);
    $("destinations-empty").hidden = total > 0;
    $("path-destinations").textContent = d.file || "destinations.json";

    var notice = $("notice-destinations");
    if (d.error) {
      notice.hidden = false;
      notice.textContent = L("The catalog cannot be read: " + d.error + " Meanwhile the rules decide.",
        "No se puede leer el catálogo: " + d.error + " Mientras tanto mandan las reglas.");
    } else if (!d.exists) {
      notice.hidden = false;
      notice.textContent = L("There is no catalog yet (destinations.json). Press “Refresh from T3” to generate it; " +
        "until then the selector is not offered and the rules decide.",
        "Todavía no hay catálogo (destinations.json). Pulsa «Refrescar desde T3» para generarlo; " +
        "hasta entonces el selector no se ofrece y mandan las reglas.");
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }

    var updatedAt = (status && status.destinations && status.destinations.catalog && status.destinations.catalog.updatedAt) || "";
    $("destinations-updated").textContent = updatedAt
      ? L("Updated: " + updatedAt + " · read from T3 Code and agents/; your “manual” entries are not deleted.",
        "Actualizado: " + updatedAt + " · se lee de T3 Code y de agents/; tus entradas «manual» no se borran.")
      : "";

    var n = 0;
    function row(destination, model, label, manual) {
      n++;
      var tr = create("tr");
      tr.appendChild(create("td", "mono", String(n)));
      tr.appendChild(textCell("mono cut", destination));
      tr.appendChild(model ? textCell("mono cut", model) : notApplicableCell("mono"));
      tr.appendChild(label ? create("td", "note", label) : notApplicableCell("note"));
      var tdOrigin = create("td");
      tdOrigin.appendChild(originChip(manual));
      tr.appendChild(tdOrigin);
      body.appendChild(tr);
    }

    local.forEach(function (l) {
      row(l.agent, l.model || "", l.label || "", l.manual === true);
    });
    external.forEach(function (e) {
      row(e.providerInstanceId, e.model || "", e.label || "", e.manual === true);
    });
  }

  // ---------------------------------------------------------------- capabilities

  // Response of /api/capabilities (null = not loaded yet). Read-only: the map is written by
  // the plugin (first launch), refresh-models.mjs (API, 6 h task) and the "Refresh" button
  // (local sources). Nothing is edited here.
  var capabilities = null;

  /** Requests /api/capabilities. Never throws: a failure is stored as {ok:false, error}. */
  function loadCapabilities() {
    return api("/api/capabilities")
      .then(function (r) { capabilities = r || null; })
      .catch(function (e) { capabilities = { ok: false, error: explainError(e) }; });
  }

  /** "yes" / "no" / "no data" for boolean capabilities (undefined = unknown). */
  function yesNoText(v) {
    return v === true ? L("yes", "sí") : v === false ? "no" : L("no data", "sin datos");
  }

  /**
   * Readable price. Supports the map's two formats: the Refuseless API one
   * (input_per_m, snake_case) and the models.dev catalog one (inputPerM, camelCase).
   */
  function capabilityPrice(p) {
    if (!p || typeof p !== "object") return L("no data", "sin datos");
    function n(v) {
      if (v === null || v === undefined || v === "" || !Number.isFinite(Number(v))) return null;
      return Number(v);
    }
    function pick() {
      for (var i = 0; i < arguments.length; i++) {
        var x = n(arguments[i]);
        if (x !== null) return x;
      }
      return null;
    }
    var priceIn = pick(p.inputPerM, p.input_per_m, p.input);
    var priceOut = pick(p.outputPerM, p.output_per_m, p.output);
    var cache = pick(p.cachedInputPerM, p.cached_input_per_m, p.cache && p.cache.read);
    var currency = typeof p.currency === "string" && p.currency ? p.currency : "USD";
    var parts = [];
    if (priceIn !== null) parts.push(L("input ", "entrada ") + priceIn + "/" + currency + L(" per M", " por M"));
    if (priceOut !== null) parts.push(L("output ", "salida ") + priceOut + "/" + currency + L(" per M", " por M"));
    if (cache !== null) parts.push("cache " + cache + "/" + currency + L(" per M", " por M"));
    return parts.length ? parts.join(" · ") : L("no data", "sin datos");
  }

  // Capability sources: the English values and the legacy Spanish ones of older maps.
  var LEGACY_SOURCES = { catalogo: "catalog", manifiesto: "manifest" };

  /** Canonical source value (catalogo -> catalog, manifiesto -> manifest). */
  function sourceOf(source) {
    var s = String(source || "");
    return Object.prototype.hasOwnProperty.call(LEGACY_SOURCES, s) ? LEGACY_SOURCES[s] : s;
  }

  /** Source chip: api (accent), catalog (notice: it is inferred), manifest, fallback. */
  function sourceChip(source) {
    var value = sourceOf(source);
    var className = value === "api" ? "chip--agent"
      : value === "catalog" ? "chip--manual"
      : value === "manifest" ? "chip--model"
      : "chip--auto";
    return create("span", "chip " + className, value || "?");
  }

  function renderCapabilities() {
    var body = $("body-capabilities");
    if (!body) return;
    clear(body);

    var c = capabilities || {};
    var models = Array.isArray(c.models) ? c.models : [];

    $("count-capabilities").textContent = String(models.length);
    $("capabilities-empty").hidden = models.length > 0 || !!c.error;

    var notice = $("notice-capabilities");
    if (c.error) {
      notice.hidden = false;
      notice.textContent = c.corrupt
        ? L("capabilities.json is corrupt and is not overwritten: " + c.error +
          " Fix it or delete it and press “Refresh” to rebuild it.",
          "capabilities.json está corrupto y no se pisa: " + c.error +
          " Corrígelo o bórralo y pulsa «Refrescar» para reconstruirlo.")
        : L("The capabilities cannot be read: ", "No se pueden leer las capacidades: ") + c.error;
    } else if (!c.exists) {
      notice.hidden = false;
      notice.textContent = L("There are no capabilities yet (capabilities.json). Press “Refresh” to " +
        "rebuild them from the local sources (catalog, T3 manifest and fallback); the refresh " +
        "with the Refuseless API is done by the 6 h task (refresh-models.mjs).",
        "Todavía no hay capacidades (capabilities.json). Pulsa «Refrescar» para " +
        "reconstruirlas con las fuentes locales (catálogo, manifiesto de T3 y fallback); el refresco " +
        "con la API de Refuseless lo hace la tarea de 6 h (refresh-models.mjs).");
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }

    $("capabilities-updated").textContent = c.updatedAt
      ? L("Updated: " + c.updatedAt + " · source of each row in the “Source” column; " +
        "what comes from the catalog is inferred (models.dev, not confirmed by the API).",
        "Actualizado: " + c.updatedAt + " · fuente de cada fila en la columna «Fuente»; " +
        "lo del catálogo está inferido (models.dev, sin confirmar por la API).")
      : "";

    models.forEach(function (m) {
      var tr = create("tr");
      tr.appendChild(textCell("mono cut", m.id || m.model || ""));
      tr.appendChild(create("td", null, yesNoText(m.vision)));

      var reasonText = yesNoText(m.reasoning);
      if (m.reasoning === true && Array.isArray(m.efforts) && m.efforts.length) {
        reasonText += " (" + m.efforts.join("/") + ")";
      }
      tr.appendChild(create("td", null, reasonText));
      tr.appendChild(create("td", null, yesNoText(m.tools)));
      tr.appendChild(textCell("note", capabilityPrice(m.pricing)));

      var tdSource = create("td");
      tdSource.appendChild(sourceChip(m.source));
      tr.appendChild(tdSource);
      tr.appendChild(create("td", null, m.inferred === true ? L("yes", "sí") : "no"));
      body.appendChild(tr);
    });
  }

  // ---------------------------------------------------------------- conversations

  // State of the "Conversations" tab. Loaded when opened and refreshed on its own every 5 s
  // only while visible (no websockets: they are two read-only queries).
  var conv = {
    projects: [],
    list: [],
    selection: null, // threadId of the open conversation
    tree: null,
    node: null, // selected node within the tree
    detail: null, // { session, context, plan } of the selected node
    options: null, // target catalog (once)
    plan: [], // editable copy of the node's plan
    planStatus: "draft", // draft | confirmed | running | finished | cancelled
    planPath: "", // folder of the plan's .md files
    planNotice: "", // plan notice (e.g. if session.prompt failed)
    planEdited: false, // there are unsaved local edits: polling must not overwrite them
    showClosed: false, // show conversations with a finished/cancelled plan (hidden by default)
    step: "list", // list | actions | action
    action: null, // plan | destination | detail (step 3)
    timer: null,
    loading: false,
  };

  var ACTION_TITLES = { plan: L("Task plan", "Plan de tareas"), destination: L("Destination", "Destino"), detail: L("Cost and messages", "Coste y mensajes") };
  // Element of each step-3 action.
  var CONV_STEP_IDS = { plan: "conv-step-plan", destination: "conv-step-destination", detail: "conv-step-detail" };

  /** Shows a step (1 list, 2 what to do, 3 the chosen action) and adjusts the steps bar. */
  function convGo(step, action) {
    if (step === "action" && !action) action = conv.action;
    if (step === "action" && !action) step = "actions";
    if (step !== "list" && !conv.selection) step = "list";
    conv.step = step;
    if (step === "action") conv.action = action;
    if (step !== "action" || action !== "plan") closeNewTask();

    $("conv-step-list").hidden = step !== "list";
    $("conv-step-actions").hidden = step !== "actions";
    ["plan", "destination", "detail"].forEach(function (a) {
      $(CONV_STEP_IDS[a]).hidden = !(step === "action" && conv.action === a);
    });

    $("conv-go-actions").disabled = !conv.selection;
    $("conv-go-action").disabled = !conv.selection || !conv.action;
    $("conv-step3-text").textContent = ACTION_TITLES[conv.action] || L("Action", "Acción");
    [["list", "conv-go-list"], ["actions", "conv-go-actions"], ["action", "conv-go-action"]].forEach(function (p) {
      if (p[0] === step) $(p[1]).setAttribute("aria-current", "step");
      else $(p[1]).removeAttribute("aria-current");
    });

    var nav = document.querySelector(".steps");
    if (nav && nav.getBoundingClientRect().top < 0) nav.scrollIntoView({ block: "start" });
  }

  /** With unsaved plan edits, asks permission before losing them. true = continue. */
  function canDiscardPlan(reason) {
    if (!conv.planEdited) return true;
    return window.confirm(L(
      "You have unsaved changes in the task plan.\n\n" +
      "If " + reason + " now they will be lost. Save them first with “Save plan” " +
      "or cancel to keep editing.",
      "Tienes cambios sin guardar en el plan de tareas.\n\n" +
      "Si " + reason + " ahora se perderán. Guárdalos antes con «Guardar plan» " +
      "o cancela para seguir editando.",
    ));
  }

  function canRunPlan() {
    var status = conv.planStatus || "draft";
    return !!(conv.node && conv.node.sessionId) && conv.plan.length > 0 && status !== "confirmed" && status !== "running";
  }

  // Step 2 cards. They are created once and polling only updates their text (does not steal focus).
  var CONV_ACTIONS = [
    { id: "plan", title: L("Task plan", "Plan de tareas"), go: function () { convGo("action", "plan"); } },
    { id: "add", title: L("Add a task", "Añadir una tarea"), go: function () { convGo("action", "plan"); openNewTask(); } },
    { id: "run", title: L("Run the plan", "Ejecutar el plan"), go: function () { runPlan(true); } },
    { id: "destination", title: L("Session destination", "Destino de la sesión"), go: function () { convGo("action", "destination"); } },
    { id: "detail", title: L("Cost and messages", "Coste y mensajes"), go: function () { convGo("action", "detail"); } },
  ];

  function createActionCards() {
    var container = $("conv-actions");
    CONV_ACTIONS.forEach(function (a) {
      var b = create("button", "action-card");
      b.type = "button";
      b.id = "conv-action-" + a.id;
      b.setAttribute("role", "listitem");
      var texts = create("span", "action-card__texts");
      texts.appendChild(create("span", "action-card__title", a.title));
      texts.appendChild(create("span", "action-card__desc"));
      b.appendChild(texts);
      b.appendChild(create("span", "action-card__arrow", "›"));
      b.addEventListener("click", a.go);
      container.appendChild(b);
    });
  }

  function targetLabel(id) {
    if (!id || id === "auto") return L("Automatic (according to the rules)", "Automático (según las reglas)");
    var o = (conv.options || []).filter(function (x) { return x.id === id; })[0];
    return o ? o.label : id;
  }

  function renderActions() {
    var hasSession = !!(conv.node && conv.node.sessionId);
    var detailRow = conv.detail || {};
    var session = detailRow.session || null;
    var ctx = detailRow.context || {};
    var status = conv.planStatus || "draft";
    var pending = conv.plan.filter(function (t) { return t.status !== "done" && t.status !== "cancelled"; }).length;
    var description = {
      plan: conv.plan.length
        ? count(conv.plan.length, L("task", "tarea"), L("tasks", "tareas")) + " · " + (PLAN_LABELS[status] || status) +
          (conv.planEdited ? L(" · unsaved", " · sin guardar") : "")
        : L("No plan yet", "Sin plan todavía"),
      add: status === "draft" || !conv.plan.length
        ? L("At the end of the plan", "Al final del plan")
        : L("At the end of the plan (it goes back to draft)", "Al final del plan (vuelve a borrador)"),
      run: !conv.plan.length
        ? L("Add some task first", "Primero añade alguna tarea")
        : status === "confirmed" || status === "running"
          ? L("Already running", "Ya está en marcha")
          : count(pending, L("pending task", "tarea pendiente"), L("pending tasks", "tareas pendientes")) +
            L(" · the plugin starts within a few seconds", " · el plugin empieza en unos segundos"),
      destination: targetLabel(ctx.destination),
      detail: session
        ? Number(session.cost || 0).toFixed(4) + " USD · " + count(((session.messages) || []).length, L("message", "mensaje"), L("messages", "mensajes"))
        : L("No session data", "Sin datos de sesión"),
    };
    CONV_ACTIONS.forEach(function (a) {
      var b = $("conv-action-" + a.id);
      b.querySelector(".action-card__desc").textContent = description[a.id];
      b.disabled = a.id === "detail" ? false : a.id === "run" ? !canRunPlan() : !hasSession;
    });
    $("conv-without-session").hidden = !conv.node || hasSession;
  }

  // Task states: [value, visible label].
  var TASK_STATES = [
    ["pending", L("pending", "pendiente")],
    ["running", L("running", "en curso")],
    ["done", L("done", "hecha")],
    ["error", "error"],
    ["cancelled", L("cancelled", "cancelada")],
  ];
  // Legacy task states (older .md files) -> current value, so the selector shows them.
  var LEGACY_TASK_STATES = { pendiente: "pending", en_curso: "running", hecha: "done", cancelada: "cancelled" };

  /** Short, readable id of a session: `ses_abc123def` -> `abc123def` (max 10). */
  /**
   * Readable id of a T3 subagent: child threads (`thread:delegated-task:…%3A<uuid>`)
   * are cut to the first 8 characters of their final uuid; the rest (`task_3`, `launching`…)
   * is shown as is.
   */
  function shortT3Id(id) {
    var s = String(id || "");
    var m = s.match(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    return m && s.indexOf("thread:") === 0 ? m[1] : s;
  }

  function shortSession(sessionId) {
    var s = String(sessionId || "").replace(/^ses_/, "");
    return s.length > 10 ? s.slice(0, 10) : s;
  }

  function shortDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var today = new Date();
    var sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    var hh = String(d.getHours());
    var mm = String(d.getMinutes());
    if (hh.length < 2) hh = "0" + hh;
    if (mm.length < 2) mm = "0" + mm;
    return sameDay ? hh + ":" + mm : d.getDate() + "/" + (d.getMonth() + 1) + " " + hh + ":" + mm;
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString(L("en-US", "es-ES"));
  }

  function duration(ms) {
    var s = Math.round(Number(ms || 0) / 1000);
    if (s < 60) return s + " s";
    var m = Math.round(s / 60);
    if (m < 60) return m + " min";
    var h = Math.floor(m / 60);
    return h + " h " + (m % 60) + " min";
  }

  /** All the selector's options: catalog + the current value if it is not there (e.g. model:). */
  function targetOptions(current) {
    var list = (conv.options || []).map(function (o) { return { value: o.id, label: o.label }; });
    if (current && !list.some(function (o) { return o.value === current; })) {
      list.unshift({ value: current, label: current });
    }
    return list;
  }

  function fillSelect(sel, list, current) {
    clear(sel);
    list.forEach(function (o) {
      var op = document.createElement("option");
      op.value = o.value;
      op.textContent = o.label;
      if (o.value === current) op.selected = true;
      sel.appendChild(op);
    });
  }

  function findNode(node, threadId) {
    if (!node) return null;
    if (node.threadId === threadId) return node;
    for (var i = 0; i < (node.children || []).length; i++) {
      var r = findNode(node.children[i], threadId);
      if (r) return r;
    }
    return null;
  }

  function countNodes(node) {
    if (!node) return 0;
    return 1 + (node.children || []).reduce(function (n, h) { return n + countNodes(h); }, 0);
  }

  function convLoadTargets() {
    if (conv.options) return Promise.resolve();
    return api("/api/destinations")
      .then(function (r) { conv.options = r.options || []; })
      .catch(function () { conv.options = []; });
  }

  function renderConvProjects() {
    var sel = $("conv-project");
    var current = sel.value;
    clear(sel);
    var all = document.createElement("option");
    all.value = "";
    all.textContent = L("All projects", "Todos los proyectos");
    sel.appendChild(all);
    conv.projects.forEach(function (p) {
      var op = document.createElement("option");
      op.value = p.id;
      op.textContent = p.title + (p.conversations ? " (" + p.conversations + ")" : "");
      sel.appendChild(op);
    });
    if (current) sel.value = current;
  }

  /** Sorts the listing: plans pending confirmation (draft) on top, then the
   *  open ones and finally the closed ones (finished/cancelled); within each group, the
   *  most recent conversations first. Does not mutate the original list. */
  function sortConversations(list) {
    function group(c) {
      if (!c) return 0;
      if (c.planPending) return 0;
      return c.planClosed ? 2 : 1;
    }
    return (list || []).slice().sort(function (a, b) {
      var ga = group(a);
      var gb = group(b);
      if (ga !== gb) return ga - gb;
      var fa = Date.parse((a && a.updatedAt) || "") || 0;
      var fb = Date.parse((b && b.updatedAt) || "") || 0;
      return fb - fa;
    });
  }

  function renderConvList() {
    var container = $("conv-list");
    clear(container);
    // Finished/cancelled plans stay hidden unless "Show…" is checked.
    var visibleOnes = sortConversations(conv.list).filter(function (c) {
      return conv.showClosed || !(c && c.planClosed);
    });
    var hiddenOnes = conv.list.length - visibleOnes.length;
    $("conv-list-empty").hidden = visibleOnes.length > 0;
    if (visibleOnes.length === 0) {
      $("conv-list-empty").textContent = hiddenOnes > 0
        ? L("There are only conversations with a finished or cancelled plan. Check “Show finished or cancelled plans” to see them.",
          "Solo hay conversaciones con plan terminado o cancelado. Marca «Mostrar planes terminados o cancelados» para verlas.")
        : L("There are no conversations to show. Open one in T3 Code and press “Refresh”.",
          "No hay conversaciones que mostrar. Abre una en T3 Code y pulsa «Actualizar».");
    }
    $("conv-account").textContent = visibleOnes.length
      ? count(visibleOnes.length, L("conversation", "conversación"), L("conversations", "conversaciones")) +
        (hiddenOnes > 0
          ? " · " + L(hiddenOnes + " with a finished/cancelled plan hidden",
            hiddenOnes + " con plan terminado/cancelado oculta" + (hiddenOnes === 1 ? "" : "s"))
          : "")
      : "";

    visibleOnes.forEach(function (c) {
      var li = create("li", "conv__item" + (conv.selection === c.threadId ? " conv__item--sel" : ""));
      var b = create("button", "conv__btn");
      b.type = "button";
      b.setAttribute("aria-pressed", conv.selection === c.threadId ? "true" : "false");

      var header = create("span", "conv__item-header");
      header.appendChild(create("span", "conv__item-title", c.title || L("(untitled)", "(sin título)")));
      if (c.status === "active") {
        var dotEl = create("span", "conv__dot");
        dotEl.setAttribute("aria-label", L("active", "activa"));
        dotEl.title = L("Active (not archived)", "Activa (sin archivar)");
        header.appendChild(dotEl);
      }
      // Plan state next to the chat: drafts pending confirmation are flagged more
      // strongly (besides going on top of the list). PLAN_LABELS is further down but it is
      // hoisted: by render time it already exists.
      if (c.planStatus) {
        var planChip = create("span", "pill conv__item-plan",
          c.planPending ? L("Plan awaiting confirmation", "Plan por confirmar") : (PLAN_LABELS[c.planStatus] || c.planStatus));
        planChip.setAttribute("data-state",
          c.planStatus === "cancelled" ? "error" : c.planStatus === "draft" ? "notice" : "ok");
        planChip.title = "Plan: " + (PLAN_LABELS[c.planStatus] || c.planStatus) +
          (c.planPending ? L(" — awaiting confirmation", " — pendiente de confirmar") : "");
        header.appendChild(planChip);
      }
      b.appendChild(header);

      var footerEl = [];
      if (c.model) footerEl.push(c.model);
      footerEl.push(shortDate(c.updatedAt));
      if (c.children) footerEl.push(count(c.children, L("branch", "rama"), L("branches", "ramas")));
      b.appendChild(create("span", "conv__item-footer", footerEl.join(" · ")));

      b.addEventListener("click", function () {
        convSelect(c.threadId).then(function (changed) { if (changed) convGo("actions"); });
      });
      li.appendChild(b);
      container.appendChild(li);
    });
  }

  /** Branch selector: the main conversation and its subagents, on a single line. */
  function renderConvTree() {
    var sel = $("conv-branch");
    $("conv-branches").hidden = countNodes(conv.tree) < 2;
    // Open or focused, polling does not rebuild it (it would close the dropped-down list).
    if (document.activeElement === sel) return;
    clear(sel);
    if (!conv.tree) return;
    (function paint(n, level) {
      var op = document.createElement("option");
      op.value = n.threadId;
      var parts = [n.title || L("(untitled)", "(sin título)")];
      if (n.model) parts.push(n.model);
      if (n.status && n.status !== "active") parts.push(n.status);
      op.textContent = (level ? "\u00a0\u00a0".repeat(level - 1) + "└ " : "") + parts.join(" · ");
      if (conv.node && conv.node.threadId === n.threadId) op.selected = true;
      sel.appendChild(op);
      (n.children || []).forEach(function (h) { paint(h, level + 1); });
    })(conv.tree, 0);
  }

  var PLAN_LABELS = {
    draft: L("Draft", "Borrador"),
    confirmed: L("Confirmed", "Confirmado"),
    running: L("Running", "Ejecutando"),
    finished: L("Finished", "Terminado"),
    cancelled: L("Cancelled", "Cancelado"),
  };
  // Legacy plan states (older plan.json files) are shown with the label of their current value.
  PLAN_LABELS.borrador = PLAN_LABELS.draft;
  PLAN_LABELS.confirmado = PLAN_LABELS.confirmed;
  PLAN_LABELS.ejecutando = PLAN_LABELS.running;
  PLAN_LABELS.terminado = PLAN_LABELS.finished;
  PLAN_LABELS.cancelado = PLAN_LABELS.cancelled;

  /** Marks the plan as hand-edited: polling will not overwrite it until it is saved.
   *  Repaints the header so the "unsaved" indicator shows up right away. */
  function markPlanEdited() { conv.planEdited = true; renderPlanHeader(); }

  /** Plan header: state, .md path, notice and buttons. Does not touch the rows. */
  function renderPlanHeader() {
    $("conv-plan-empty").hidden = conv.plan.length > 0;

    var status = conv.planStatus || "draft";
    var chip = $("conv-plan-status");
    chip.textContent = PLAN_LABELS[status] || status;
    chip.setAttribute("data-state", status === "cancelled" ? "error" : status === "draft" ? "notice" : "ok");
    $("conv-plan-path").textContent = conv.planPath ? L("Plan files: ", "Ficheros del plan: ") + conv.planPath : "";

    var notice = $("conv-plan-notice");
    if (conv.planNotice) {
      notice.hidden = false;
      notice.textContent = conv.planNotice;
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }

    // Persistent unsaved-changes indicator: visible while conv.planEdited
    // is true; it disappears on save or discard (switching conversation).
    $("conv-plan-without-save").hidden = !conv.planEdited;
    $("conv-changes-bar").hidden = !conv.planEdited;

    var hasSession = !!(conv.node && conv.node.sessionId);
    $("conv-confirm-plan").disabled = !canRunPlan();
    // Only shown when they apply: an empty or draft plan is neither reopened nor cancelled.
    $("conv-cancel-plan").hidden = !conv.plan.length || status === "cancelled";
    $("conv-reopen-plan").hidden = status === "draft";
    $("conv-cancel-plan").disabled = !hasSession;
    $("conv-reopen-plan").disabled = !hasSession;
    $("conv-add-task").disabled = !hasSession || !$("conv-new-task").hidden;
    renderActions();
  }

  function renderPlan() {
    var container = $("conv-plan");
    clear(container);
    renderPlanHeader();

    conv.plan.forEach(function (t, i) {
      var box = create("div", "plan-row");
      var header = create("div", "plan-row__header");
      header.appendChild(create("span", "plan-row__num", String(i + 1)));
      if (t.id) header.appendChild(create("span", "chip plan-row__id", t.id));

      var title = document.createElement("input");
      title.type = "text";
      title.className = "plan-row__title";
      title.value = t.title || "";
      title.placeholder = L("Task title", "Título de la tarea");
      title.setAttribute("aria-label", L("Title of task ", "Título de la tarea ") + (i + 1));
      title.addEventListener("input", function () { markPlanEdited(); t.title = title.value; });
      header.appendChild(title);

      var actions = create("div", "plan-row__actions");
      actions.appendChild(planButton("↑", L("Move task " + (i + 1) + " up", "Subir tarea " + (i + 1)), function () { moveTask(i, -1); }));
      actions.appendChild(planButton("↓", L("Move task " + (i + 1) + " down", "Bajar tarea " + (i + 1)), function () { moveTask(i, 1); }));
      actions.appendChild(planButton("×", L("Remove task ", "Quitar tarea ") + (i + 1), function () {
        markPlanEdited();
        conv.plan.splice(i, 1);
        renderPlan();
      }));
      header.appendChild(actions);
      box.appendChild(header);

      var prompt = document.createElement("textarea");
      prompt.className = "plan-row__prompt";
      prompt.rows = 3;
      prompt.value = t.prompt || t.task || "";
      prompt.placeholder = L("Full instructions of the task (it is the body of the .md)", "Instrucciones completas de la tarea (es el cuerpo del .md)");
      prompt.setAttribute("aria-label", L("Prompt of task ", "Prompt de la tarea ") + (i + 1));
      prompt.addEventListener("input", function () { markPlanEdited(); t.prompt = prompt.value; });
      box.appendChild(prompt);

      var line = create("div", "plan-row__options");

      var destination = document.createElement("select");
      destination.className = "plan-row__destination";
      destination.setAttribute("aria-label", L("Destination of task ", "Destino de la tarea ") + (i + 1));
      fillSelect(destination, targetOptions(t.destination), t.destination);
      destination.addEventListener("change", function () { markPlanEdited(); t.destination = destination.value; });
      line.appendChild(destination);

      // Task's Plan B: empty = automatic (the target's abliterated twin).
      var fallback = document.createElement("select");
      fallback.className = "plan-row__fallback";
      fallback.setAttribute("aria-label", L("Plan B of task ", "Plan B de la tarea ") + (i + 1));
      fallback.title = L("Where to retry if the destination refuses the task. Empty = automatic (abliterated twin).",
        "Adónde reintentar si el destino rechaza la tarea. Vacío = automático (gemelo abliterado).");
      var planBList = [{ value: "", label: L("Plan B: automatic", "Plan B: automático") }].concat(targetOptions(t.fallback || ""));
      fillSelect(fallback, planBList, t.fallback || "");
      fallback.addEventListener("change", function () { markPlanEdited(); t.fallback = fallback.value; });
      line.appendChild(fallback);

      var taskState = document.createElement("select");
      taskState.className = "plan-row__status";
      taskState.setAttribute("aria-label", L("Status of task ", "Estado de la tarea ") + (i + 1));
      fillSelect(taskState, TASK_STATES.map(function (e) { return { value: e[0], label: e[1] }; }), t.status);
      taskState.addEventListener("change", function () { markPlanEdited(); t.status = taskState.value; });
      line.appendChild(taskState);

      box.appendChild(line);

      // Parallel path: who is executing the task right now. Without this the plan looks "stalled"
      // (t1 running, t2 pending) and the parent orchestrator tends to delegate the same thing by hand.
      if (t.childSession) {
        // "t3:<taskId>": T3 subagent (Subagents panel); "t3:launching" (legacy "t3:lanzando"): still starting.
        var fromT3 = String(t.childSession).indexOf("t3:") === 0;
        var t3Id = fromT3 ? shortT3Id(String(t.childSession).slice(3)) : "";
        var launching = t3Id === "launching" || t3Id === "lanzando";
        var childSession = create(
          "p",
          "help plan-row__child",
          fromT3
            ? (launching
              ? L("Launching as a T3 subagent…", "Lanzándose como subagente de T3…")
              : (t.status === "running"
                ? L("Running in the T3 subagent ", "Ejecutando en el subagente de T3 ")
                : L("Run by the T3 subagent ", "Ejecutada por el subagente de T3 ")) + t3Id)
            : t.status === "running"
              ? L("Running in child session ", "Ejecutando por sesión hija ") + shortSession(t.childSession)
              : L("Run by the child session ", "Ejecutada por la sesión hija ") + shortSession(t.childSession),
        );
        childSession.title = fromT3
          ? L("T3 subagent " + t3Id + " (launched by the plan watchdog; see it in the Subagents panel). " +
            "Do not delegate this task by hand: the work is already in progress.",
            "Subagente de T3 " + t3Id + " (lanzado por el vigía del plan; míralo en el panel Subagents). " +
            "No delegues esta tarea a mano: el trabajo ya está en marcha.")
          : L("Child session " + t.childSession + " (launched by the plan watchdog). " +
            "Do not delegate this task by hand: the work is already in progress.",
            "Sesión hija " + t.childSession + " (lanzada por el vigía del plan). " +
            "No delegues esta tarea a mano: el trabajo ya está en marcha.");
        box.appendChild(childSession);
      }

      if (t.file) {
        var path = create("p", "help plan-row__path", t.file);
        path.title = L("File of this task (hand-editable)", "Fichero de esta tarea (editable a mano)");
        box.appendChild(path);
      }

      container.appendChild(box);
    });
  }

  function planButton(text, label, action) {
    var b = create("button", "btn btn--icon", text);
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.title = label;
    b.addEventListener("click", action);
    return b;
  }

  function moveTask(i, delta) {
    var j = i + delta;
    if (j < 0 || j >= conv.plan.length) return;
    markPlanEdited();
    var tmp = conv.plan[i];
    conv.plan[i] = conv.plan[j];
    conv.plan[j] = tmp;
    renderPlan();
  }

  function renderConvNode() {
    var node = conv.node;
    if (!node) return;
    var detailRow = conv.detail || {};
    var session = detailRow.session || null;
    var ctx = detailRow.context || { destination: "auto", note: "", plan: [] };

    var meta = $("conv-node-meta");
    clear(meta);
    meta.appendChild(create("p", "conv__node-title", node.title || L("(untitled)", "(sin título)")));
    var pieces = [];
    if (node.model) pieces.push(node.model);
    if (node.status) pieces.push(L("status: ", "estado: ") + node.status);
    if (session) {
      pieces.push(L("cost: ", "coste: ") + Number(session.cost || 0).toFixed(4) + " USD");
      pieces.push("tokens: " + formatNumber(session.tokens.total) + " (" + formatNumber(session.tokens.input) +
        L(" input · ", " entrada · ") + formatNumber(session.tokens.output) + L(" output)", " salida)"));
      if (session.durationMs !== null && session.durationMs !== undefined) pieces.push(L("duration: ", "duración: ") + duration(session.durationMs));
    }
    if (node.sessionId) pieces.push(L("session: ", "sesión: ") + node.sessionId);
    meta.appendChild(create("p", "help", pieces.join(" · ")));

    var hasSession = !!node.sessionId;
    var sel = $("conv-destination");
    fillSelect(sel, targetOptions(ctx.destination), ctx.destination);
    sel.disabled = !hasSession;
    $("conv-note").value = ctx.note || "";
    $("conv-note").disabled = !hasSession;
    $("conv-save-destination").disabled = !hasSession;
    $("conv-save-plan").disabled = !hasSession;

    applyPlan(detailRow.plan);
    renderActions();

    var msgs = $("conv-messages");
    clear(msgs);
    var list = (session && session.messages) || [];
    if (!list.length) {
      msgs.appendChild(create("p", "help", hasSession
        ? L("No saved messages for this session.", "Sin mensajes guardados para esta sesión.")
        : L("This node has no associated OpenCode session: there are no messages or cost to show.",
          "Este nodo no tiene sesión de OpenCode asociada: no hay mensajes ni coste que enseñar.")));
      return;
    }
    list.forEach(function (m) {
      var box = create("div", "message message--" + (m.role === "user" ? "user" : "model"));
      box.appendChild(create("span", "message__role", m.role === "user" ? L("you", "tú") : L("model", "modelo")));
      var txt = create("p", "message__text", m.text || "");
      if (m.date) txt.title = shortDate(m.date);
      box.appendChild(txt);
      msgs.appendChild(box);
    });
  }

  /** Copies the server's plan into the editable state and repaints the section. */
  function applyPlan(plan) {
    if (plan && conv.detail) conv.detail.plan = plan; // last saved version (for "Discard")
    var p = plan || { exists: false, status: "draft", folder: "", tasks: [], planError: "" };
    conv.planStatus = p.status || "draft";
    conv.planPath = p.folder || "";
    conv.planNotice = p.planError || "";
    // With unsaved local edits, polling does not overwrite them: it keeps the editable copy
    // (and its DOM nodes, with focus where it is) and only refreshes the header.
    if (conv.planEdited) {
      renderPlanHeader();
      return;
    }
    conv.plan = (p.tasks || []).map(function (t) {
      return {
        id: t.id,
        title: t.title || "",
        prompt: t.prompt || t.task || "",
        destination: t.destination || "auto",
        fallback: t.fallback || "",
        status: LEGACY_TASK_STATES[t.status] || t.status || "pending",
        file: t.file || "",
        // Parallel path: the watchdog launched this task in its own child session. It is rendered so
        // it is visible that work is in progress and the same thing is not delegated by hand.
        childSession: t.childSession || "",
        viaChild: t.viaChild === true,
      };
    });
    renderPlan();
  }

  /**
   * Selects a tree node and loads its detail. `pre` allows reusing the response
   * of /api/conversations/:threadId for the root node (one request fewer).
   */
  function convSelectedNode(node, pre) {
    conv.node = node;
    renderConvTree();
    if (!node.sessionId) {
      conv.detail = null;
      renderConvNode();
      return Promise.resolve();
    }
    if (pre) {
      conv.detail = pre;
      renderConvNode();
      return Promise.resolve();
    }
    return api("/api/session/" + encodeURIComponent(node.sessionId))
      .then(function (r) {
        conv.detail = { session: r.session || null, context: r.context || null, plan: r.plan || null };
        renderConvNode();
      })
      .catch(function (e) {
        conv.detail = null;
        renderConvNode();
        notify("error", L("Could not read the session detail.", "No se pudo leer el detalle de la sesión."), [explainError(e)]);
      });
  }

  function convSelect(threadId) {
    // With unsaved local edits, switching conversation loses them: a warning is shown
    // first (same mechanism as when deleting a rule). Re-selecting the already
    // selected conversation loses nothing: applyPlan does not overwrite edits in progress.
    if (threadId !== conv.selection && !canDiscardPlan(L("you switch conversation", "cambias de conversación"))) return Promise.resolve(false);
    if (threadId !== conv.selection) {
      conv.planEdited = false; // when switching conversation the previous local edit is discarded
      conv.action = null;
      closeNewTask();
    }
    conv.selection = threadId;
    renderConvList();
    return api("/api/conversations/" + encodeURIComponent(threadId))
      .then(function (r) {
        conv.tree = r.tree || null;
        $("conv-title").textContent = (r.tree && r.tree.title) || L("(untitled)", "(sin título)");
        var footerEl = [];
        if (r.tree && r.tree.model) footerEl.push(r.tree.model);
        if (r.tree && r.tree.provider) footerEl.push(r.tree.provider);
        if (r.tree) footerEl.push(count(countNodes(r.tree), L("node", "nodo"), L("nodes", "nodos")));
        $("conv-meta").textContent = footerEl.join(" · ");
        if (r.tree) {
          convSelectedNode(r.tree, { session: r.session || null, context: r.context || null, plan: r.plan || null });
        } else {
          renderConvTree();
        }
        return true;
      })
      .catch(function (e) {
        notify("error", L("Could not open the conversation.", "No se pudo abrir la conversación."), [explainError(e)]);
        return false;
      });
  }

  function convLoadList(quiet) {
    var project = $("conv-project").value;
    var path = "/api/conversations?limit=80" + (project ? "&project=" + encodeURIComponent(project) : "");
    return api(path)
      .then(function (r) {
        conv.projects = r.projects || [];
        conv.list = r.conversations || [];
        renderConvProjects();
        renderConvList();
        var notice = $("conv-notice");
        if (r.error) {
          notice.hidden = false;
          notice.textContent = r.error;
        } else {
          notice.hidden = true;
          notice.textContent = "";
        }
      })
      .catch(function (e) {
        if (!quiet) notify("error", L("Could not load the conversations.", "No se pudieron cargar las conversaciones."), [explainError(e)]);
      });
  }

  /** Reloads everything keeping the selection. `quiet` avoids notices during polling. */
  function convRefresh(quiet) {
    if (conv.loading) return Promise.resolve();
    conv.loading = true;
    return convLoadTargets()
      .then(function () { return convLoadList(quiet); })
      .then(function () {
        if (!conv.selection) return null;
        return api("/api/conversations/" + encodeURIComponent(conv.selection)).then(function (r) {
          conv.tree = r.tree || null;
          if (!conv.tree) return;
          var id = conv.node && conv.node.threadId;
          var found = id ? findNode(conv.tree, id) : null;
          if (found) {
            var pre = found.threadId === conv.tree.threadId
              ? { session: r.session || null, context: r.context || null, plan: r.plan || null }
              : null;
            convSelectedNode(found, pre);
          } else {
            convSelectedNode(conv.tree, { session: r.session || null, context: r.context || null, plan: r.plan || null });
          }
        });
      })
      .catch(function (e) {
        if (!quiet) notify("error", L("Could not refresh the conversations.", "No se pudieron actualizar las conversaciones."), [explainError(e)]);
      })
      .then(function () { conv.loading = false; });
  }

  function saveSession() {
    if (!conv.node || !conv.node.sessionId) return;
    var body = {
      destination: $("conv-destination").value,
      note: $("conv-note").value.trim(),
    };
    api("/api/session/" + encodeURIComponent(conv.node.sessionId), { method: "PUT", body: body })
      .then(function (r) {
        notify("ok", L("Saved. It will apply to the next delegation of this conversation.", "Guardado. Se aplicará en la siguiente delegación de esta conversación."));
        conv.detail = { session: (conv.detail && conv.detail.session) || null, context: r.context || null, plan: r.plan || null };
        renderConvNode();
      })
      .catch(function (e) {
        notify("error", L("Could not save.", "No se pudo guardar."), problemsOf(e) || [explainError(e)]);
      });
  }

  /** Saves the whole plan (title, prompt, target and Plan B of each task). Promise: saved? */
  function savePlan(quiet) {
    if (!conv.node || !conv.node.sessionId) return Promise.resolve(false);
    var tasks = conv.plan
      .filter(function (t) { return String(t.title || t.prompt || "").trim(); })
      .map(function (t) {
        var item = { title: t.title, prompt: t.prompt || t.title, destination: t.destination, status: t.status };
        if (t.id) item.id = t.id;
        if (t.fallback) item.fallback = t.fallback;
        return item;
      });
    return api("/api/session/" + encodeURIComponent(conv.node.sessionId) + "/plan", { method: "PUT", body: { tasks: tasks } })
      .then(function (r) {
        if (!quiet) notify("ok", L("Plan saved. Each task is a hand-editable .md file.", "Plan guardado. Cada tarea es un .md editable a mano."));
        conv.planEdited = false; // already saved: the server is the source of truth again
        applyPlan(r.plan);
        return true;
      })
      .catch(function (e) {
        notify("error", L("Could not save the plan.", "No se pudo guardar el plan."), problemsOf(e) || [explainError(e)]);
        return false;
      });
  }

  /** Goes back to the last saved version of the plan. */
  function discardPlan() {
    conv.planEdited = false;
    applyPlan(conv.detail && conv.detail.plan);
    notify("ok", L("Changes discarded: the plan is back to how it was saved.", "Cambios descartados: el plan vuelve a como estaba guardado."));
  }

  /** "Run plan": first saves pending edits and then confirms it. */
  function runPlan(ask) {
    if (!canRunPlan()) return;
    var tasksText = count(conv.plan.length, L("task", "tarea"), L("tasks", "tareas"));
    if (ask && !window.confirm(L(
      "Run the plan of “" + ($("conv-title").textContent || "this conversation") + "”?\n\n" +
      tasksText + ". The plugin will send the first one to the session within a few seconds.",
      "¿Ejecutar el plan de «" + ($("conv-title").textContent || "esta conversación") + "»?\n\n" +
      tasksText + ". El plugin enviará la primera a la sesión en unos segundos.",
    ))) return;
    var before = conv.planEdited ? savePlan(true) : Promise.resolve(true);
    before.then(function (ok) { if (ok) changePlanStateUI("confirm"); });
  }

  // ---- "New task" form: it can be cancelled without leaving a trace in the plan.

  function openNewTask() {
    if (!conv.node || !conv.node.sessionId) return;
    var form = $("conv-new-task");
    form.reset();
    fillSelect($("conv-nt-destination"), targetOptions("auto"), "auto");
    $("conv-nt-notice").hidden = (conv.planStatus || "draft") === "draft" || !conv.plan.length;
    form.hidden = false;
    $("conv-add-task").disabled = true;
    $("conv-nt-title").focus();
  }

  function closeNewTask() {
    var form = $("conv-new-task");
    if (!form || form.hidden) return;
    form.hidden = true;
    form.reset();
    $("conv-add-task").disabled = !(conv.node && conv.node.sessionId);
  }

  /** With no pending edits it is saved immediately (POST); with them, it joins the local edit. */
  function addTaskUI() {
    var title = $("conv-nt-title").value.trim();
    if (!title) {
      $("conv-nt-title").focus();
      return;
    }
    var task = { title: title, prompt: $("conv-nt-prompt").value.trim(), destination: $("conv-nt-destination").value || "auto" };
    if (conv.planEdited) {
      conv.plan.push({ id: "", title: task.title, prompt: task.prompt, destination: task.destination, fallback: "", status: "pending", file: "" });
      closeNewTask();
      markPlanEdited();
      renderPlan();
      return;
    }
    var btn = $("conv-nt-add");
    btn.disabled = true;
    api("/api/session/" + encodeURIComponent(conv.node.sessionId) + "/plan", { method: "POST", body: task })
      .then(function (r) {
        closeNewTask();
        applyPlan(r.plan);
        notify("ok", L("Task added and saved.", "Tarea añadida y guardada."), (r.plan && r.plan.status === "draft" && conv.plan.length > 1)
          ? [L("Press “Run plan” when you want it to start.", "Pulsa «Ejecutar plan» cuando quieras que empiece.")]
          : []);
      })
      .catch(function (e) {
        notify("error", L("Could not add the task.", "No se pudo añadir la tarea."), problemsOf(e) || [explainError(e)]);
      })
      .then(function () { btn.disabled = false; });
  }

  /** Confirms / cancels / reopens the plan and refreshes its state. */
  function changePlanStateUI(action) {
    if (!conv.node || !conv.node.sessionId) return;
    var path = "/api/session/" + encodeURIComponent(conv.node.sessionId) + "/plan/" + action;
    api(path, { method: "PUT", body: {} })
      .then(function (r) {
        conv.planEdited = false; // explicit action: reloads the plan from the server
        applyPlan(r.plan);
        if (action === "confirm") {
          notify("ok", L("Plan confirmed. The plugin starts the session on its own within a few seconds.",
            "Plan confirmado. El plugin arranca la sesión solo en unos segundos."), [
            L("No need to type anything: as soon as the plugin detects it, it will send the first task.",
              "No hace falta escribir nada: en cuanto el plugin lo detecte, enviará la primera tarea."),
          ]);
        } else if (action === "cancel") {
          notify("ok", L("Plan cancelled: it will not run.", "Plan cancelado: no se ejecutará."));
        } else {
          notify("ok", L("Plan reopened as a draft: edit it and confirm it again.", "Plan reabierto en borrador: edítalo y vuelve a confirmarlo."));
        }
      })
      .catch(function (e) {
        notify("error", L("Could not change the plan status.", "No se pudo cambiar el estado del plan."), problemsOf(e) || [explainError(e)]);
      });
  }

  /** Soft polling: only with the tab open and the window visible. */
  function convSchedule() {
    convStop();
    conv.timer = window.setInterval(function () {
      if (document.visibilityState !== "visible") return;
      var panel = $("panel-conversations");
      if (!panel || !panel.classList.contains("active")) return;
      convRefresh(true);
    }, 5000);
  }

  function convStop() {
    if (conv.timer) {
      window.clearInterval(conv.timer);
      conv.timer = null;
    }
  }

  function convOnShow() {
    if (!conv.options || !conv.list.length) convRefresh(true);
    convSchedule();
  }

  // ---------------------------------------------------------------- global state

  function renderState() {
    if (!status) return;
    $("path").textContent = status.dir || "";
    $("path").title = L("Configuration folder: ", "Carpeta de configuración: ") + (status.dir || "");
    renderRules();
    // With Settings being edited, a state reload does not overwrite the form (same as the
    // plan being edited): only the "unsaved" indicator is refreshed.
    if (settingsDirty()) renderUnsavedSettings();
    else renderSettings();
    renderCatalog();
    renderTargets();
    renderCapabilities();

    pillByResult(status.problems || [], status.warnings || []);
    if (status.settingsError) {
      notify("error", L("The settings cannot be read, so the plugin is disabled.", "No se pueden leer los ajustes, así que el plugin está desactivado."), [
        status.settingsError,
        L("Fix the file's JSON by hand or save the settings from the “Plugin settings” tab to rewrite it.",
          "Corrige el JSON del fichero a mano o guarda los ajustes desde la pestaña «Ajustes del plugin» para reescribirlo."),
      ]);
    }
  }

  // ---------------------------------------------------------------- native T3 panel
  // Warns when T3 Code updates and the compiled Delegations panel is left on the
  // previous version. Rebuilding ALWAYS goes through a confirm(); while it compiles, the state is polled.

  var t3Native = { timer: null };

  function loadT3Native() {
    return api("/api/t3-native")
      .then(function (e) { renderT3Native(e); })
      .catch(function () { $("t3-native").hidden = true; });
  }

  function renderT3Native(e) {
    var box = $("t3-native");
    var btn = $("btn-t3-rebuild");
    var log = $("t3-native-log");
    var job = e.job || null;
    var running = job && job.status === "running";
    // The last job only counts if it is later than the installed build.
    var recent = job && job.end && (!e.builtAt || job.end >= e.builtAt);
    var failure = !running && recent && job.status === "error";
    var finished = !running && job && job.status === "ok" && job.end &&
      Date.now() - Date.parse(job.end) < 10 * 60 * 1000;

    window.clearTimeout(t3Native.timer);
    if (running) t3Native.timer = window.setTimeout(loadT3Native, 4000);

    // `retired`: T3 went back to its own interface with an outdated panel; it is offered as well.
    if ((!e.active && !e.retired && !running && !failure) || (!e.exists && !running && !failure) || (!running && !failure && !finished && !e.needsRebuild)) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.className = "notice-box notice-t3 notice-box--" + (failure ? "error" : finished && !e.needsRebuild ? "ok" : "notice");
    btn.disabled = !!running || !e.canRebuild;
    btn.hidden = !!finished && !e.needsRebuild;
    btn.textContent = failure ? L("Retry the rebuild…", "Reintentar la reconstrucción…") : L("Rebuild the panel…", "Reconstruir el panel…");

    var text;
    if (running) {
      var runningVersion = job.t3Version || e.t3Version || "?";
      text = L("Rebuilding the panel for T3 Code v" + runningVersion +
        "… It takes one or two minutes; when it finishes, T3 reloads the window on its own.",
        "Reconstruyendo el panel para T3 Code v" + runningVersion +
        "… Tarda uno o dos minutos; al terminar, T3 recarga la ventana sola.");
    } else if (failure) {
      var cause = job.hint || job.error || L("unknown error", "error desconocido");
      text = L("Could not rebuild: " + cause +
        " The previous panel is still installed. If T3 fails with it: Ctrl+K → Custom frontend → Restore bundled frontend.",
        "No se pudo reconstruir: " + cause +
        " El panel anterior sigue instalado. Si T3 falla con él: Ctrl+K → Custom frontend → Restore bundled frontend.");
    } else if (finished && !e.needsRebuild) {
      text = L("Panel rebuilt for T3 Code v", "Panel reconstruido para T3 Code v") + (job.t3Version || e.t3Version) + ".";
    } else {
      text = e.reason + (e.canRebuild ? "" :
        L(" I cannot find the t3-orchestrator-optimizer package to rebuild it: install it again.",
          " No encuentro el paquete t3-orchestrator-optimizer para reconstruirlo: vuelve a instalarlo."));
    }
    $("t3-native-reason").textContent = text;
    log.hidden = !(running || failure) || !e.log;
    log.textContent = (e.log || "").split("\n").slice(running ? -6 : -12).join("\n");
  }

  function rebuildT3Native() {
    var ok = window.confirm(L(
      "Rebuild the T3 Code Delegations panel?\n\n" +
      "The code of your T3 version is downloaded, the panel is added to it and it is compiled (one or two minutes). " +
      "When it finishes it is copied to the folder T3 uses and T3 reloads the window.\n\n" +
      "If something fails, the current panel stays as it is.",
      "¿Reconstruir el panel Delegaciones de T3 Code?\n\n" +
      "Se descarga el código de tu versión de T3, se le añade el panel y se compila (uno o dos minutos). " +
      "Al terminar se copia a la carpeta que usa T3 y T3 recarga la ventana.\n\n" +
      "Si algo falla, el panel actual se queda como está."));
    if (!ok) return;
    $("btn-t3-rebuild").disabled = true;
    api("/api/t3-native/rebuild", { method: "POST", body: { confirm: true } })
      .then(function () { return loadT3Native(); })
      .catch(function (e) {
        notify("error", L("Could not start the rebuild.", "No se pudo empezar la reconstrucción."), problemsOf(e) || [explainError(e)]);
        return loadT3Native();
      });
  }

  // ---------------------------------------------------------------- Refuseless key

  var setupOffered = false;

  function loadKey() {
    return api("/api/refuseless-key").then(function (r) {
      $("key-status").textContent = r.stored
        ? L("There is a key saved. Type another one to replace it.", "Hay una clave guardada. Escribe otra para cambiarla.")
        : L("There is no key saved yet.", "Todavía no hay ninguna clave guardada.");
      if (!r.stored && !setupOffered) openSetup();
    }).catch(function () { $("key-status").textContent = ""; });
  }

  /** Checks and saves the key of `input`. The promise fails if it was not saved. */
  function sendKey(input, btn) {
    btn.disabled = true;
    return api("/api/refuseless-key", { method: "POST", body: { key: input.value.trim() } })
      .then(function (r) {
        input.value = "";
        notify("ok", r.verified
          ? L("Key checked and saved (" + r.models + " models).", "Clave comprobada y guardada (" + r.models + " modelos).")
          : L("Key saved, but Refuseless could not be reached to check it.", "Clave guardada, pero no se pudo contactar con Refuseless para comprobarla."),
          r.restart ? [] : [L("Close T3 Code completely and open it again so that it uses it.", "Cierra T3 Code del todo y vuelve a abrirlo para que la use.")]);
        // After the caller has closed the setup, which would stay behind the question.
        if (r.restart) window.setTimeout(offerRestart, 300);
      })
      .finally(function () { btn.disabled = false; });
  }

  /** T3 Code only sees the new key once restarted. */
  function offerRestart() {
    if (!window.confirm(L(
      "Restart T3 Code now to apply the changes?\n\nThreads that are working will be interrupted.",
      "¿Reiniciar T3 Code ahora para aplicar los cambios?\n\nLos hilos que estén trabajando se interrumpirán."))) {
      notify("ok", L("The key will be used the next time you open T3 Code.", "La clave se usará la próxima vez que abras T3 Code."));
      return;
    }
    api("/api/t3-restart", { method: "POST", body: { confirm: true } })
      .then(function () { notify("ok", L("Restarting T3 Code…", "Reiniciando T3 Code…")); })
      .catch(function (e) { notify("error", L("Could not restart T3 Code.", "No se pudo reiniciar T3 Code."), [explainError(e)]); });
  }

  function saveKey(event) {
    event.preventDefault();
    var input = $("new-key");
    if (!input.value.trim()) { input.focus(); return; }
    $("key-status").textContent = L("Checking the key…", "Comprobando la clave…");
    sendKey(input, $("btn-save-key"))
      .catch(function (e) {
        notify("error", L("The key was not saved.", "No se ha guardado la clave."), [explainError(e)]);
      })
      .then(loadKey);
  }

  // Initial setup: provider and then its key. It shows on each visit until there is a key.
  function setupStep(key) {
    $("setup-step-provider").hidden = key;
    $("setup-step-key").hidden = !key;
    $("btn-setup-back").hidden = !key;
    $("btn-setup-next").textContent = key ? L("Check and save", "Comprobar y guardar") : L("Continue", "Continuar");
    $("setup-status").textContent = "";
    $(key ? "setup-key" : "setup-provider").focus();
  }

  function openSetup() {
    var dlg = $("modal-setup");
    if (typeof dlg.showModal !== "function") return;
    setupOffered = true;
    dlg.showModal();
    setupStep(false);
  }

  function submitSetup(event) {
    event.preventDefault();
    if ($("setup-step-key").hidden) { setupStep(true); return; }
    var input = $("setup-key");
    if (!input.value.trim()) { input.focus(); return; }
    $("setup-status").textContent = "";
    sendKey(input, $("btn-setup-next"))
      .then(function () { $("modal-setup").close(); return loadKey(); })
      .catch(function (e) { $("setup-status").textContent = explainError(e); input.focus(); });
  }

  function reload(quiet) {
    // The tools catalog is read in parallel: renderState() -> renderSettings() -> renderTools()
    // already has it available. loadTools() never rejects (without a catalog: manual mode).
    // loadCapabilities() does not either: without a map, the Capabilities tab warns and offers "Refresh".
    return Promise.all([api("/api/state"), loadTools(), loadCapabilities()])
      .then(function (results) {
        status = results[0];
        renderState();
        loadT3Native();
        loadKey();
        if (!quiet) notify("ok", L("Files reloaded.", "Ficheros releídos."));
      })
      .catch(function (e) {
        pill(L("No connection", "Sin conexión"), "error", L("Could not read the server state.", "No se pudo leer el estado del servidor."));
        notify("error", L("Could not load the state.", "No se pudo cargar el estado."), [explainError(e)]);
      });
  }

  // ---------------------------------------------------------------- toolbar actions

  $("btn-validate").addEventListener("click", function () {
    clearMessages();
    api("/api/validate")
      .then(function (r) {
        var problems = r.problems || [];
        var warnings = r.warnings || [];
        if (problems.length) {
          notify("error", count(problems.length, L("problem", "problema"), L("problems", "problemas")) +
            L(" to fix (edit the rule with the Edit button or the file by hand):",
              " que corregir (edita la regla con el botón Editar o el fichero a mano):"), problems);
        } else {
          notify("ok", L("All correct: the rules can be applied.", "Todo correcto: las reglas se pueden aplicar."));
        }
        if (warnings.length) {
          notify("notice", countInfo(warnings.length) + L(" (they block nothing):", " (no impiden nada):"), warnings);
        }
        pillByResult(problems, warnings);
      })
      .catch(function (e) { notify("error", L("Could not check.", "No se pudo comprobar."), [explainError(e)]); });
  });

  $("btn-reload").addEventListener("click", function () { clearMessages(); reload(false); });

  $("btn-export").addEventListener("click", function () {
    var a = document.createElement("a");
    a.href = "/api/export?t=" + encodeURIComponent(TOKEN);
    a.download = "delegations.json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  });

  $("btn-import").addEventListener("click", function () { $("file-import").click(); });

  var MSG_IMPORT_CONFLICTS = L(
    "Nothing was imported: these rules clash with the ones you already have. Delete or edit them and import again.",
    "No se importó nada: estas reglas chocan con las que ya tienes. Bórralas o edítalas y vuelve a importar.",
  );

  $("file-import").addEventListener("change", function (ev) {
    var file = ev.target.files && ev.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      api("/api/import", { method: "POST", body: { content: String(reader.result), name: file.name } })
        .then(function (r) {
          var detail = (r.conflicts || []).slice(0, 20);
          if (r.ok) notify("ok", importedPhrase(r.added.length), detail);
          else notify("notice", MSG_IMPORT_CONFLICTS, detail);
          return reload(true);
        })
        .catch(function (e) {
          // The server sends 409 with {ok:false, conflicts:[...]}. api() throws an enriched
          // Error (e.payload/e.data), so the detail can be rendered here.
          var body = e.payload || e.data || {};
          var conflicts = (body.conflicts || []).slice(0, 20);
          if (conflicts.length) {
            notify("notice", MSG_IMPORT_CONFLICTS, conflicts);
          } else if (e.status === 400) {
            notify("error", L("That file cannot be imported.", "Ese fichero no se puede importar."), [
              e.message,
              L("Choose a .json created with “Export” (format { \"version\": 1, \"rules\": [...] }).",
                "Elige un .json creado con «Exportar» (formato { \"version\": 1, \"rules\": [...] })."),
            ]);
          } else {
            notify("error", L("Could not import.", "No se pudo importar."), [explainError(e)]);
          }
          return reload(true);
        });
    };
    reader.onerror = function () {
      notify("error", L("Could not read the file.", "No se pudo leer el fichero."),
        [L("Check that it exists and that you have permission to open it.", "Comprueba que existe y que tienes permiso para abrirlo.")]);
    };
    reader.readAsText(file);
    ev.target.value = "";
  });

  $("btn-folder").addEventListener("click", function () {
    api("/api/open-folder", { method: "POST" }).catch(function (e) {
      notify("error", L("Could not open the folder.", "No se pudo abrir la carpeta."), [
        explainError(e),
        L("The path is under the title: you can copy it and open it by hand.", "La ruta está bajo el título: puedes copiarla y abrirla a mano."),
      ]);
    });
  });

  $("btn-new").addEventListener("click", function () { openModal(null); });
  $("btn-t3-rebuild").addEventListener("click", rebuildT3Native);
  $("form-key").addEventListener("submit", saveKey);
  $("form-setup").addEventListener("submit", submitSetup);
  $("btn-setup-back").addEventListener("click", function () { setupStep(false); });
  $("btn-setup-later").addEventListener("click", function () { $("modal-setup").close(); });
  $("modal-setup").addEventListener("close", function () { $("setup-key").value = ""; });
  $("btn-go-settings").addEventListener("click", function () { activatePanel("settings", true); });
  $("btn-refresh-destinations").addEventListener("click", function () {
    clearMessages();
    api("/api/destinations/refresh", { method: "POST" })
      .then(function (r) {
        notify(
          "ok",
          L("Catalog updated: ", "Catálogo actualizado: ") +
            count(r.local.length, L("local destination", "destino local"), L("local destinations", "destinos locales")) + L(" and ", " y ") +
            count(r.external.length, L("external", "externo"), L("external", "externos")) + ".",
          r.warnings || [],
        );
        return reload(true);
      })
      .catch(function (e) {
        notify("error", L("Could not refresh the destination catalog.", "No se pudo refrescar el catálogo de destinos."), problemsOf(e) || [explainError(e)]);
      });
  });
  $("btn-refresh-capabilities").addEventListener("click", function () {
    clearMessages();
    var b = $("btn-refresh-capabilities");
    b.disabled = true;
    api("/api/capabilities/refresh", { method: "POST" })
      .then(function (r) {
        capabilities = r;
        renderCapabilities();
        notify(
          "ok",
          L("Capabilities rebuilt from the local sources: ", "Capacidades reconstruidas con las fuentes locales: ") +
            count((r.models || []).length, L("model", "modelo"), L("models", "modelos")) + ".",
          [
            r.changed
              ? L("Wrote ", "Escrito ") + (r.file || "capabilities.json") + (r.backup ? L(" (backup ", " (copia ") + r.backup + ")" : "") + "."
              : L("No changes: the map was already up to date.", "Sin cambios: el mapa ya estaba al día."),
            L("What the API brought was kept; the refresh with the Refuseless API is done by the 6 h task (refresh-models.mjs).",
              "Se conservó lo que trajo la API; el refresco con la API de Refuseless lo hace la tarea de 6 h (refresh-models.mjs)."),
          ],
        );
      })
      .catch(function (e) {
        notify("error", L("Could not refresh the capabilities.", "No se pudieron refrescar las capacidades."), problemsOf(e) || [explainError(e)]);
      })
      .then(function () { b.disabled = false; });
  });
  $("btn-cancel-rule").addEventListener("click", closeModal);
  $("form-rule").addEventListener("submit", saveRule);
  $("set-cleanup-unit").addEventListener("change", showCleanupAmount);
  $("r-type").addEventListener("change", updateType);
  ["r-model", "r-destination", "r-fallback"].forEach(function (id) {
    $(id).addEventListener("input", function () { checkField(id); updatePreview(); });
  });
  ["r-model", "r-destination", "r-fallback"].forEach(function (id) {
    $(id + "-sel").addEventListener("change", function () { chooseFromDropdown(id); });
  });
  // Model typed by hand or form changed in manual mode: recompute the automatic Plan B.
  $("r-model").addEventListener("input", applyAutomatics);
  $("r-type").addEventListener("change", function () { applyAutomatics(); updatePreview(); });
  ["r-context", "r-enabled"].forEach(function (id) {
    $(id).addEventListener("change", updatePreview);
  });

  $("form-settings").addEventListener("submit", saveSettings);
  // The Settings switches are saved on their own when changed: that way what looks on or
  // off is exactly what the plugin will apply, without depending on pressing "Save settings"
  // (which is still needed for the text fields, the pairs and the chip lists).
  SETTINGS_SWITCHES.forEach(function (id) {
    var el = $(id);
    // Only the switch's field (never the whole form: it would overwrite another window's settings).
    if (el) el.addEventListener("change", function () { saveSingleSetting(id); });
  });
  // The "unsaved" indicator is repainted on every keystroke, change or form button
  // (chips and pairs change with clicks, not with input/change events).
  ["input", "change", "click"].forEach(function (ev) {
    $("form-settings").addEventListener(ev, renderUnsavedSettings);
  });
  // When closing the page (or the T3 panel that embeds it) with dirty Settings, a warning is shown before
  // they are lost. Browsers ignore window.confirm() inside beforeunload and show
  // their own confirmation box when there is preventDefault/returnValue: that is the warning
  // for this exit; if the user stays, the page does not close.
  window.addEventListener("beforeunload", function (e) {
    if (!settingsDirty()) return;
    e.preventDefault();
    e.returnValue = "";
  });
  $("btn-discard").addEventListener("click", function () {
    if (originalSettings) {
      renderSettings();
      notify("ok", L("Unsaved changes undone.", "Cambios sin guardar deshechos."));
    }
  });
  $("btn-pair").addEventListener("click", function () {
    var container = $("pairs");
    var empty = container.querySelector(".help");
    if (empty) clear(container);
    var row = pairRow("", "");
    container.appendChild(row);
    row.querySelector("input").focus();
  });
  $("btn-add-respect").addEventListener("click", function () {
    var v = $("new-respect").value.trim();
    if (!v) return;
    var a = readSettingsForm();
    if (a.respectedAgents.indexOf(v) < 0) a.respectedAgents.push(v);
    renderChips("chips-respect", a.respectedAgents, "respectedAgents");
    $("new-respect").value = "";
  });
  $("btn-add-allowed").addEventListener("click", function () {
    var v = $("new-allowed").value.trim();
    if (!v) return;
    // Manual entry (chip), merged on save with the internal ones and what was already saved.
    var manualEntries = chipsOf("chips-allowed");
    if (manualEntries.indexOf(v) < 0) {
      renderChips("chips-allowed", manualEntries.concat([v]), "allowed");
    }
    if (hasToolsCatalog() && catalogShorts()[shortOf(v)]) {
      // Catalog tool: it is no longer checked in the panel; it is saved in `allowed` and the
      // plugin honors it, but it is not listed again (it is managed in the JSON).
      notify("ok", L("“" + v + "” is in the tools catalog: it is saved as allowed and the plugin " +
        "honors it, but it is no longer listed in the panel. To see or remove all of them, edit the JSON.",
        "«" + v + "» es del catálogo de tools: se guarda en permitidas y el plugin la " +
        "honra, pero ya no se lista en el panel. Para ver o quitar todas, edita el JSON."));
    }
    $("new-allowed").value = "";
  });
  ["new-respect", "new-allowed"].forEach(function (id) {
    $(id).addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        $(id === "new-respect" ? "btn-add-respect" : "btn-add-allowed").click();
      }
    });
  });

  // Closing the modal with Escape is already done by <dialog>; the state is cleaned up on close.
  $("modal-rule").addEventListener("close", function () { editingId = null; });

  // ---------------------------------------------------------------- conversations (actions)

  $("btn-conv-refresh").addEventListener("click", function () { convRefresh(false); });
  $("conv-show-closed").addEventListener("change", function () {
    conv.showClosed = this.checked;
    renderConvList();
  });
  $("conv-project").addEventListener("change", function () {
    if (!canDiscardPlan(L("you switch project", "cambias de proyecto"))) {
      this.value = conv.project || "";
      return;
    }
    conv.project = this.value;
    conv.planEdited = false;
    conv.selection = null;
    conv.tree = null;
    conv.node = null;
    conv.action = null;
    convGo("list");
    convLoadList(false);
  });
  $("conv-branch").addEventListener("change", function () {
    var n = findNode(conv.tree, this.value);
    if (!n || (conv.node && conv.node.threadId === n.threadId)) return;
    if (!canDiscardPlan(L("you switch branch", "cambias de rama"))) {
      this.value = conv.node ? conv.node.threadId : "";
      return;
    }
    conv.planEdited = false;
    closeNewTask();
    convSelectedNode(n);
  });
  $("conv-go-list").addEventListener("click", function () { convGo("list"); });
  $("conv-go-actions").addEventListener("click", function () { convGo("actions"); });
  $("conv-go-action").addEventListener("click", function () { convGo("action"); });
  createActionCards();
  convGo("list");
  $("conv-save-destination").addEventListener("click", saveSession);
  $("conv-save-plan").addEventListener("click", function () { savePlan(false); });
  $("conv-discard-plan").addEventListener("click", discardPlan);
  $("conv-confirm-plan").addEventListener("click", function () { runPlan(false); });
  $("conv-cancel-plan").addEventListener("click", function () { changePlanStateUI("cancel"); });
  $("conv-reopen-plan").addEventListener("click", function () { changePlanStateUI("reopen"); });
  $("conv-add-task").addEventListener("click", openNewTask);
  $("conv-nt-cancel").addEventListener("click", closeNewTask);
  $("conv-new-task").addEventListener("submit", function (ev) {
    ev.preventDefault();
    addTaskUI();
  });
  $("conv-new-task").addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeNewTask();
      $("conv-add-task").focus();
    }
  });
  // Polling stops when the browser tab is hidden and resumes when it comes back.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") convOnShow();
  });

  // ---------------------------------------------------------------- startup

  updateType();
  if (!TOKEN) {
    pill(L("No token", "Sin token"), "error");
    notify("error", L("The token is missing from the URL.", "Falta el token en la URL."), [
      L("Open the address the server prints when it starts (the one ending in ?t=…).",
        "Abre la dirección que imprime el servidor al arrancar (la que termina en ?t=…)."),
    ]);
  } else {
    reload(true);
  }
})();
