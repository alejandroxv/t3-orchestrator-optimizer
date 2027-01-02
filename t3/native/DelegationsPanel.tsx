// DelegationsPanel.tsx — «Delegaciones» as a NATIVE surface of T3 Code (no iframe).
//
// Reads and writes the delegation plugin's configuration directly, with the T3 server's own
// RPC API (the same one the rest of the interface uses):
//
//   * Reading:  projects.readFile with "~/..." paths (the server expands them to its home).
//               Does not require the folder to be registered as a project.
//   * Writing: projects.writeFile ONLY accepts relative paths inside the root of a registered
//               workspace (the server validates with KnownWorkspaces.assertContains
//               and rejects "../" and absolute paths). That is why the panel:
//         1. discovers the config folder with filesystem.browse ("~/.config/" ->
//            entry "opencode" -> absolute fullPath),
//         2. offers to register it as a T3 project (projects.mutate "project.create", the
//            same flow as «add folder») when it is not one yet, and
//         3. writes delegations.json / abliterated-optimizer.json / delegations-ui.json with
//            cwd = that folder and relativePath = the file name.
//
// Files it manages (OpenCode config folder, ~/.config/opencode):
//   delegations.json          rules: listed and enabled/disabled (enabled)
//   abliterated-optimizer.json   settings: edited and saved
//   destinations.json              destinations catalog: read-only
//   tools-catalog.json         catalog of tools dumped by the plugin: read-only (allowed)
//   plans/<ses>/plan.json     task plans: listed, reviewed (title, instructions,
//                              destination and status of each task read from the .md), edited (add,
//                              edit and remove tasks, change destination) and confirmed/cancelled
//                              (updates plan.json, the .md files and the session-context.json index)
//   delegations-ui.json       legacy web interface state (port + token): read and
//                              token regeneration
//
// A corrupt JSON is never overwritten: the section shows the error and its writes are
// disabled until the file is fixed by hand.
//
// i18n: the panel does NOT use GT's hashed i18n (T component or msg/m) for its texts. It has
// its own es/en map (TEXTS_ES/TEXTS_EN) and picks the language from T3's active locale
// (useLocale from gt-react, fed by I18nProvider with the «language» setting). So the
// panel shows in Spanish whenever T3 is in Spanish, without depending on the catalog's hash
// keys matching; any other locale falls back to English.
//
// Organization: tabs (Rules / Settings / Destinations / Plans / Web interface / Enable
// writing) like the plugin's web interface, showing only the active section (less scrolling).
import { useAtomValue } from "@effect/atom-react";
import {
  executeAtomQuery,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { findProjectByPath } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  PencilIcon,
  PlusIcon,
  RotateCwIcon,
  Trash2Icon,
  Waypoints,
  XIcon,
} from "lucide-react";
import { useLocale } from "gt-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { useProjects, useServerConfigs, useVisibleThreadShells } from "../../state/entities";
import { APP_VERSION } from "../../branding";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { newProjectId } from "../../lib/utils";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { readEnvironment, useEnvironment } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { primaryServerProvidersAtom } from "../../state/server";
import { readProjects } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";

// ------------------------------------------------------------------ own i18n (es/en)

type PanelLanguage = "es" | "en";

/** Panel texts in Spanish. Stable key; English (TEXTS_EN) is the fallback. */
const TEXTS_ES: Record<string, string> = {
  delegations: "Delegaciones",
  serverNotConnected: "El servidor T3 de este equipo no está conectado.",
  retry: "Reintentar",

  sections: "Secciones",
  tabRules: "Reglas",
  tabSettings: "Ajustes",
  tabCatalog: "Catálogo",
  tabDestinations: "Destinos",
  tabCapabilities: "Capacidades",
  tabConversations: "Conversaciones",
  tabPlans: "Planes",
  tabWeb: "Interfaz web",
  tabT3: "Panel de T3",
  tabWriting: "Habilitar escritura",

  readOnly: "solo lectura",
  readingAndWriting: "Leyendo y escribiendo",
  readOnlyUntilEnabled: "Solo lectura hasta habilitar la carpeta de configuración para escritura",
  refresh: "Actualizar",
  configFolderNotFound: "No se pudo ubicar la carpeta de configuración, así que no se puede escribir nada.",
  saved: "guardado.",
  writeOnlyInProjects: "T3 solo escribe dentro de carpetas registradas como proyectos. Usa Habilitar escritura.",
  configIsT3Project: "La carpeta de configuración ya es un proyecto de T3.",

  rulesDesc: "Reglas de delegación para agentes y modelos.",
  noRules: "Aún no hay reglas. Añádelas con la CLI de delegaciones en OpenCode.",
  toggleRule: "Activar o desactivar esta regla",

  settingsDesc: "Ajustes del plugin, guardados en abliterated-optimizer.json.",
  delegationEnabled: "Delegación activada",
  askDestination: "Pedir un destino por conversación",
  planBeforeExecuting: "Planificar antes de ejecutar",
  planParallel: "Ejecutar las tareas del plan en paralelo",
  planT3Threads: "Ejecutar el plan con subagentes de T3",
  autoUi: "Arrancar la interfaz web automáticamente",
  openUi: "Abrir un navegador al arrancar la interfaz web",
  stopWithOpenCode: "Apagar la interfaz web con OpenCode",
  planBRejection: "Plan B ante rechazo",
  providerAndBrand: "Proveedor y marca",
  provider: "Proveedor",
  brand: "Marca",
  fallbackSubagent: "Subagente de reserva",
  pairsTitle: "Parejas: modelo abliterated → su subagente",
  pairsDesc: "Cada modelo abliterated delega en su pareja «normal». Una regla para el mismo modelo tiene prioridad.",
  noPairs: "Sin parejas: todo modelo con la marca irá al subagente de reserva.",
  pairModel: "Modelo abliterated de la pareja",
  pairAgent: "Subagente que hace de pareja",
  removePair: "Quitar pareja",
  addPair: "Añadir pareja",
  untouchedAgents: "Agentes que no se tocan",
  untouchedAgentsDesc: "Si la sesión pide expresamente uno de estos agentes, se respeta en lugar de redirigirlo.",
  none: "Ninguno",
  remove: "Quitar",
  protectedAgent: "Agente que no se toca",
  add: "Añadir",
  allowedTools: "Herramientas que el modelo puede usar él mismo",
  allowedToolsDesc: "Whitelist por nombre corto: permitir read permite también todas las mcp__x__read. El resto se bloquea para obligar a delegar.",
  pluginToolsFixed: "Las tools del plugin siempre están permitidas y no se pueden quitar.",
  noToolsCatalog: "Aún no hay catálogo de tools. Lo escribe el plugin en la primera sesión de OpenCode; añade valores a mano con la entrada de abajo.",
  allowedTool: "Herramienta permitida",
  unsavedChanges: "Cambios sin guardar",
  saveSettings: "Guardar ajustes",

  destinationsDesc: "Catálogo que ofrece el selector por conversación.",
  noDestinations: "Aún no hay catálogo de destinos. Refrescarlo con la CLI de delegaciones.",
  updatedAt: "Actualizado",
  localAgents: "Agentes locales",
  externalProviders: "Proveedores externos",

  plansDesc: "Planes de tareas propuestos desde sesiones de OpenCode. Revisa sus tareas, edítalas (título, instrucciones, destino), añade o quita tareas, y confirma o cancela el plan (el plugin lee el cambio en el siguiente ciclo).",
  plansNeedConfig: "Los planes necesitan la ruta de la carpeta de configuración, y no se pudo obtener.",
  noPlans: "Aún no hay planes.",
  noOpenPlans: "No hay planes abiertos: los terminados y cancelados están ocultos.",
  showClosedPlans: "Mostrar planes terminados y cancelados",
  showClosedConversations: "Mostrar conversaciones con plan terminado o cancelado",
  confirmPlan: "Confirmar plan",
  cancelPlan: "Cancelar plan",
  reopenPlan: "Reabrir plan",
  planConfirmedOk: "Plan confirmado: el plugin arrancará la sesión en unos segundos.",
  planCancelledOk: "Plan cancelado: no se ejecutará.",
  planReopenedOk: "Plan reabierto en borrador: edítalo y vuelve a confirmarlo.",
  conversationDestination: "Destino de la conversación",
  destinationSavedOk: "Destino de la conversación guardado.",
  planDestination: "Destino del plan",
  planDestinationHelp:
    "Solo para las tareas «auto» de este plan mientras se ejecuta. Al terminar (o sin plan) mandan el destino de la conversación y las reglas.",
  planDestinationSavedOk: "Destino del plan guardado: solo se aplica mientras el plan está en marcha.",
  invalidDestination: "Destino inválido.",
  planB: "Plan B",
  planBAutomatic: "Plan B: automático",
  planMissing: "El plan ya no existe (se borró o movió su carpeta).",
  planUnreadable: "El plan.json no se pudo leer; no se tocó nada.",
  plansRequireWriting: "Para confirmar, cancelar o editar un plan hace falta habilitar la escritura (pestaña «Habilitar escritura»).",
  showDetails: "Ver detalle",
  hideDetails: "Ocultar detalle",
  editTasks: "Editar tareas",
  savePlan: "Guardar plan",
  discard: "Descartar",
  addTask: "Añadir tarea",
  removeTask: "Eliminar tarea",
  newTag: "nueva",
  taskTitle: "Título",
  taskInstructions: "Instrucciones",
  taskDestination: "Destino",
  noTasks: "Este plan no tiene tareas.",
  planReturnsToDraft: "Al guardar, el plan vuelve a borrador para que lo revises y lo confirmes.",
  planSavedOk: "Plan guardado: vuelve a borrador para que puedas revisarlo y confirmarlo.",
  planOrphans: "Tareas quitadas: sus .md quedan huérfanos en disco (la RPC de T3 no permite borrar ficheros):",
  planOrphansNotice: "Plan guardado: vuelve a borrador. Sus .md quitados quedan huérfanos en disco (la RPC de T3 no permite borrar ficheros):",
  planEmpty: "El plan necesita al menos una tarea con título o instrucciones.",
  planRunning: "El plan se está ejecutando; espera a que termine antes de editarlo.",
  planStatusDraft: "Borrador · pendiente de confirmar",
  planStatusConfirmed: "Confirmado",
  planStatusRunning: "Ejecutando",
  planStatusFinished: "Terminado",
  planStatusCancelled: "Cancelado",
  planRunningInChild: "Ejecutando en la sesión hija",
  planRunByChild: "Ejecutada en la sesión hija",
  planRunningInT3: "Ejecutando en el subagente de T3",
  planRunByT3: "Ejecutada por el subagente de T3",
  planStartingT3: "Lanzándose como subagente de T3…",
  taskTitlePlaceholder: "Título de la tarea",
  taskInstructionsPlaceholder: "Instrucciones completas de la tarea",

  webDesc: "Interfaz web de Delegaciones (solo en este equipo): puerto, token y URL, guardados en delegations-ui.json.",
  webFileMissing: "El fichero aún no existe. Lo crean el plugin de delegación o la interfaz web.",
  port: "Puerto",
  token: "Token",
  showToken: "Mostrar el token",
  hideToken: "Ocultar el token",
  regenerateToken: "Regenerar el token",
  tokenRegeneratedNotice: "Token regenerado. La interfaz web en marcha se reinicia sola con el token nuevo en unos segundos; las pestañas abiertas con la URL anterior dejan de funcionar.",
  fullUrl: "URL completa",
  copyUrl: "Copiar la URL",
  openUrl: "Abrir en el navegador",
  urlCopied: "URL copiada al portapapeles.",
  copyFailed: "No se pudo copiar: muestra el token y cópiala a mano.",
  openFailed: "No se pudo abrir el navegador: copia la URL y ábrela a mano.",
  changePort: "Cambiar",
  savePort: "Guardar",
  invalidPort: "El puerto debe ser un número entero entre 1024 y 65535.",
  portSaved: "Puerto guardado. La interfaz web en marcha se reinicia sola en el {port} en unos segundos (si estuviera ocupado, usa el siguiente libre y lo anota aquí).",
  uiStatus: "Estado",
  uiChecking: "Comprobando…",
  uiRunning: "En marcha",
  uiNotResponding: "No responde: está cerrada (arranca sola al abrir un hilo de T3 con el MCP «delegations») o T3 no deja comprobarlo.",
  checkAgain: "Comprobar de nuevo",

  t3Desc: "Este panel va compilado dentro de T3 Code para una versión concreta de T3. Cuando T3 se actualiza hay que reconstruirlo; siempre con tu confirmación.",
  t3VersionRunning: "T3 Code en ejecución",
  t3VersionPanel: "Panel compilado para",
  t3Built: "Compilado",
  t3UpToDate: "El panel está al día con esta versión de T3.",
  t3Outdated: "T3 Code se actualizó a v{new} y el panel está compilado para v{old}: conviene reconstruirlo.",
  t3PanelUpdate: "Hay una versión nueva del panel Delegaciones (paquete actualizado) sin instalar en T3.",
  t3NoFingerprint: "No consta para qué versión de T3 se compiló el panel; reconstruirlo lo deja anotado.",
  t3PackageMissing: "No se encuentra el paquete t3-orchestrator-optimizer (t3/native/build.mjs): vuelve a ejecutar el instalador.",
  t3Rebuild: "Reconstruir el panel…",
  t3ConfirmText: "Se descargará el código de T3 Code v{version} (solo la primera vez), se compilará con el panel dentro y se instalará. Tarda uno o dos minutos y, al terminar, T3 recarga la ventana. ¿Seguir?",
  t3YesRebuild: "Sí, reconstruir",
  setupTitle: "Configuración inicial",
  setupDesc: "Elige el proveedor de OpenCode y pon su clave para empezar a delegar.",
  setupProvider: "1. Proveedor de OpenCode",
  setupProviderHelp: "De momento es el único para el que está preparado Delegaciones.",
  setupKey: "2. Clave de la API de {provider}",
  setupWrite: "Antes hay que dar permiso a T3 para escribir en la carpeta de configuración.",
  setupNext: "Continuar",
  setupBack: "Atrás",
  setupLater: "Ahora no",
  keyTitle: "Clave de Refuseless",
  keyHelp: "Se comprueba con Refuseless antes de guardarla en este ordenador, y no se vuelve a mostrar. Tus claves están en tu cuenta de Refuseless.",
  keyStored: "Hay una clave guardada. Escribe otra para cambiarla.",
  keyMissing: "Todavía no hay ninguna clave guardada.",
  keySave: "Comprobar y guardar",
  keyChecking: "Comprobando la clave…",
  keySaved: "Clave comprobada y guardada ({models} modelos).",
  keySavedUnverified: "Clave guardada, pero no se pudo contactar con Refuseless para comprobarla.",
  keyReopen: "Cierra T3 Code del todo y vuelve a abrirlo para que la use.",
  restartAsk: "¿Reiniciar T3 Code ahora para aplicar los cambios? Los hilos que estén trabajando se interrumpirán.",
  restartYes: "Reiniciar ahora",
  restartLater: "Más tarde",
  restartRunning: "Reiniciando T3 Code…",
  restartFailed: "T3 Code no se ha reiniciado. Ciérralo del todo y vuelve a abrirlo para aplicar los cambios.",
  keyFailed: "No se ha guardado la clave: {error}",
  keyNoInterface: "No se ha guardado la clave: la interfaz web de Delegaciones, que es quien la guarda, no responde. Cierra T3 Code, vuelve a abrirlo, entra en un hilo y prueba otra vez.",
  t3Sending: "Petición enviada; esperando a que la interfaz web de Delegaciones la recoja…",
  t3NoInterface: "La interfaz web de Delegaciones aún no ha recogido la petición (sigue esperando 10 minutos). Arranca sola al abrir un hilo de T3 con el MCP «delegations», o ábrela con «node delegations-ui.mjs».",
  t3RequestFailed: "La petición no se pudo atender: {error}",
  t3Rebuilding: "Reconstruyendo el panel para T3 Code v{version}…",
  t3Ok: "Panel reconstruido para T3 Code v{version}. Si T3 no ha recargado la ventana, recárgala (Ctrl+R).",
  t3Failed: "La reconstrucción falló: {error}",
  t3WhatToDo: "Qué hacer:",
  t3BuildLog: "Registro de la compilación",
  t3RequiresWriting: "Para pedir la reconstrucción desde aquí, habilita la escritura (pestaña «Habilitar escritura»). También puedes hacerlo desde la interfaz web.",
  t3Restore: "Si T3 fallase con el panel: Ctrl+K → Custom frontend → Restore bundled frontend.",
  t3Open: "Ver",

  writingDesc: "T3 solo escribe dentro de carpetas registradas como proyectos. Registra la carpeta de configuración de OpenCode para poder guardar reglas y ajustes.",
  enableWriting: "Habilitar escritura",
  registerAsProject: "Registrar como proyecto",
  enableWritingForRule: "¿Habilitar escritura? Para guardar reglas, T3 necesita que la carpeta de configuración sea uno de sus proyectos; aparecerá en la barra lateral. Solo se hace una vez.",
  enableAndContinue: "Habilitar y continuar",
  cancel: "Cancelar",
  writingEnabled: "La escritura está habilitada: la carpeta de configuración es un proyecto de T3 y este panel la lee y la escribe.",

  noRulesList: "El fichero no tiene una lista de reglas.",
  notJsonObject: "El fichero no contiene un objeto JSON.",
  noToolsList: "El fichero no tiene una lista de tools.",

  // --- Rules (create/edit/delete and full table, like the web)
  newRule: "Nueva regla",
  editRule: "Editar regla",
  saveRule: "Guardar regla",
  createRule: "Crear regla",
  saveChanges: "Guardar cambios",
  deleteRule: "Borrar regla",
  confirmDeleteRule: "¿Seguro? Pulsa otra vez para borrar",
  conversationModel: "Modelo de la conversación",
  conversationModelPlaceholder: "refuseless/qwen4-35b-abliterated",
  originAdvisory: "En este proveedor la regla se le da al modelo como instrucción: no se puede imponer.",
  type: "Tipo",
  useProfile: "Usar un perfil",
  changeModelOnly: "Cambiar solo el modelo",
  goToProvider: "Salir a otro proveedor",
  destination: "Destino",
  destinationPlaceholder: "executor-qwen4",
  context: "Contexto",
  brief: "brief",
  full: "full",
  note: "Nota",
  notePlaceholder: "Para recordar por qué existe la regla",
  planBPlaceholder: "agent:executor o model:proveedor/modelo",
  enabled: "Activa",
  typeAgentHelp: "Delega en un agente ya preparado: trae su propio modelo, sus instrucciones y sus herramientas. Solo escribes su nombre.",
  typeModelHelp: "Delega igual que siempre, pero tú eliges el modelo. Útil para enviar el trabajo a otro modelo sin crear un perfil nuevo.",
  typeExternalHelp: "Sale a otro programa (Claude, Gemini, Codex…) en un hilo aparte, sin el contexto de esta conversación.",
  destinationAgentHelp: "Nombre del agente, sin barra.",
  destinationModelHelp: "proveedor/modelo.",
  destinationExternalHelp: "providerInstanceId/modelo (en T3 Code).",
  example: "Ejemplo",
  suggestion: "Sugerencia",
  useSuggestion: "Usar",
  agentFileMissing: "No existe agents/{agent}.md: créalo, o el trabajo no tendrá a dónde ir.",
  preview: "Vista previa",
  whenYouUse: "Cuando uses",
  pickModelHint: "(elige el modelo de la conversación)",
  workWillGoTo: "el trabajo irá a",
  pickDestinationHint: "(elige el destino)",
  receivesTaskInMode: "Recibe el encargo en modo",
  ifUnavailable: "Si el destino no está disponible o rechaza la tarea, irá a",
  ifProviderUnavailable: "Si ese proveedor no está disponible, irá a",
  noPlanBFallback: "Sin plan B: si ese proveedor no está disponible, irá al subagente de reserva",
  ruleIsOff: "Está apagada: se guarda, pero mientras tanto vale lo de por defecto.",
  fixAndSaveAgain: "No se ha guardado. Corrige esto y vuelve a pulsar Guardar:",
  settingsSaveInProgress: "Hay un guardado de Ajustes en curso: espera a que termine y vuelve a pulsar el interruptor.",
  settingsUnreadable: "No se pueden leer los ajustes (abliterated-optimizer.json): arréglalo arriba antes de cambiarlos.",
  ruleCreated: "Regla creada.",
  ruleUpdated: "Regla actualizada.",
  ruleOffNotice: "Está apagada: actívala en la tabla cuando quieras usarla.",
  ruleDeleted: "Regla borrada.",
  appliesNextDelegation: "Se aplica la próxima vez que ese modelo delegue.",
  problemModelMissing: "Escribe el modelo de la conversación, p. ej. refuseless/qwen4-35b-abliterated.",
  problemModelSpaces: "Quita los espacios del modelo: se escribe como proveedor/modelo.",
  problemDestinationMissing: "Escribe el destino o pulsa «Usar» en la sugerencia.",
  problemDestinationAgent: "Para «Usar un perfil» escribe solo el nombre del subagente, sin «/» (p. ej. executor-qwen4).",
  problemDestinationModel: "Para «Cambiar solo el modelo» escribe proveedor/modelo, p. ej. refuseless/deepseek-v4.1-flash-fast.",
  problemDestinationExternal: "Para «Salir a otro proveedor» escribe providerInstanceId/modelo (p. ej. claudeAgent/).",
  problemPlanB: "El Plan B se escribe como agent:NOMBRE, model:proveedor/modelo o external:proveedor/modelo (también vale el nombre del subagente a secas).",
  duplicateRule: "Ya existe una regla para ese modelo y tipo.",
  defaultLabel: "por defecto",
  defaultSubtitle: "lo que pasa sin reglas · no se edita aquí, sale de Ajustes",
  offRightNow: "apagado ahora mismo · se enciende en Ajustes",
  onlyWithModelsFrom: "solo con modelos de",
  notEditedHere: "no se edita aquí, sale de Ajustes",
  changeInSettings: "Cambiar en Ajustes",
  itsPair: "Su pareja.",
  genericFallback: "Reserva genérica, para quien no tiene pareja.",
  anyOtherModel: "Cualquier otro modelo",
  inItsName: "en el nombre",
  replacedByYourRule: "Sustituida por tu regla",
  noDefaultBehavior: "No hay comportamiento por defecto: sin marca ni parejas en Ajustes, solo se delega lo que digan tus reglas.",
  agentFileMissingWarning: "Ojo: no existe agents/{agent}.md; créalo o no habrá a dónde delegar.",
  worksWith: "trabaja con",
  columnEnabled: "Activa",
  columnModel: "Modelo de la conversación",
  columnDestination: "Destino",
  columnType: "Cómo",
  columnContext: "Contexto",
  columnPlanB: "Plan B",
  columnNote: "Nota",
  columnActions: "Acciones",
  checkRules: "Comprobar reglas",
  allGood: "Todo correcto: las reglas se pueden aplicar.",
  rulesProblems: "problemas que corregir",
  rulesNotices: "avisos informativos (no impiden nada)",
  importButton: "Importar",
  exportButton: "Exportar",
  exported: "delegations.json exportado.",
  imported: "reglas importadas",
  nothingImported: "No se importó nada: estas reglas chocan con las que ya tienes.",
  invalidFile: "Ese fichero no se puede importar: elige un .json con { \"version\": 1, \"rules\": [...] }.",
  planBAuto: "Automático: es el gemelo abliterado del destino",
  planBRule: "Plan B de la regla",
  abliteratedTwinOf: "es el gemelo abliterado del destino",
  isPairInSettings: "es la pareja de este modelo en Ajustes",
  isKnownPair: "es la pareja de este modelo (el mismo sin abliterated)",
  isFallback: "es el subagente genérico de reserva",
  isT3Slug: "es el slug real de T3 Code; cambia claudeAgent por el providerInstanceId que uses",

  // --- Settings (help texts, options and discarding changes)
  settingsIntro: "Definen el comportamiento por defecto, el que se aplica cuando no hay ninguna regla. Se guardan en abliterated-optimizer.json y el plugin los relee solo, sin reiniciar OpenCode. Los interruptores se guardan solos al cambiarlos; los textos, parejas y listas, con «Guardar ajustes».",
  enabledHelp: "Apagada, el plugin no delega nada ni bloquea herramientas: ni reglas ni comportamiento por defecto.",
  planningHelp: "Antes de trabajar o delegar, el orquestador tiene que proponer un plan de tareas. Con esto apagado, se delega directamente según las reglas.",
  planParallelHelp: "Encendido, el vigía lanza a la vez las tareas del plan que no se pisan, cada una en su propio subagente. Apagado, todo el plan se ejecuta en serie.",
  planT3ThreadsHelp: "Cada tarea del plan se lanza como un subagente de T3: aparece en el panel Subagents y puede ir a cualquier proveedor. Apagado, se usan sesiones hijas de OpenCode.",
  askDestinationHelp: "Pregunta a qué destino delegar en el primer turno de cada conversación, con la lista de la pestaña Destinos. Con esto apagado, mandan siempre las reglas.",
  fallbackAuto: "Automático: reintentar con el gemelo abliterado",
  fallbackAsk: "Preguntar antes de reintentar",
  cleanup: "Borrar lo completado",
  cleanupNever: "No borrar nunca",
  cleanupDays: "Pasados unos días",
  cleanupHours: "Pasadas unas horas",
  cleanupAmount: "Número de días u horas",
  cleanupHelp: "Borra las subtareas de OpenCode que acabaron bien y los planes terminados o cancelados cuando llevan ese tiempo sin actividad. Nunca borra tus conversaciones principales, ni lo que falló, se interrumpió o sigue en marcha. No se puede deshacer.",
  cleanupInvalid: 'cleanupAfter debe ser "never" o un número entero de días u horas, como "30d" o "12h"',
  fallbackOff: "No hacer nada",
  fallbackHelp: "Cuando un subagente responde «no puedo…» en vez de trabajar, el plugin puede reenviar la misma tarea a un modelo abliterado. Automático usa el gemelo abliterado del destino o el Plan B de la regla; Preguntar pide confirmación; No hacer nada deja el rechazo como está.",
  brandHelp: "Texto que delata a un modelo abliterated en su nombre. Si lo lleva y no tiene pareja, delega en el subagente de reserva.",
  subagentHelp: "El genérico, para modelos con la marca pero sin pareja. Normalmente executor.",
  providerHelp: "Las parejas y la marca solo miran modelos de este proveedor. Tus reglas valen para cualquiera.",
  pairsHelp: "Cada modelo abliterated delega en su pareja «normal» (p. ej. qwen4-35b-abliterated → executor-qwen4). Escribe el modelo sin proveedor. Una regla para el mismo modelo tiene prioridad.",
  respectHelp: "Si la sesión pide expresamente uno de estos agentes (p. ej. reviewer), se respeta en lugar de redirigirlo al destino de la regla.",
  toolsHelp: "El resto se bloquea para obligarle a delegar. Es una whitelist por nombre corto: permitir read permite también todas las mcp__x__read. Las tools del plugin siempre están activas y no se pueden quitar. ¿Falta alguna? Escríbela abajo y se guarda como entrada manual.",
  discardChanges: "Deshacer cambios sin guardar",
  changesDiscarded: "Cambios sin guardar deshechos.",

  // --- Catalog
  catalogDesc: "Solo lectura. Los modelos salen de opencode.json y los agentes de la carpeta agents/; son las sugerencias que ves al escribir una regla. Junto a cada agente, el modelo con el que trabaja.",
  models: "Modelos",
  agents: "Agentes (subagentes)",
  noModels: "No hay modelos en opencode.json.",
  noAgents: "No hay agentes en agents/.",

  // --- Destinations
  refreshFromT3: "Refrescar desde T3",
  destinationsHelp: "La lista que el plugin ofrece cuando el ajuste «Preguntar destino al empezar» está encendido. Los locales son subagentes de OpenCode (salen de agents/); los externos, los proveedores que T3 Code tiene instalados y activados.",
  destinationsMissing: "Todavía no hay catálogo (destinations.json). Pulsa «Refrescar desde T3» para generarlo; hasta entonces el selector no se ofrece y mandan las reglas.",
  destinationsErrorPrefix: "No se puede leer el catálogo:",
  destinationsUpdatedText: "se lee de T3 Code y de agents/; tus entradas «manual» no se borran.",
  model: "Modelo",
  label: "Etiqueta",
  origin: "Origen",
  manual: "manual",
  originT3: "T3",
  refreshing: "Refrescando…",
  destinationsRefreshed: "Catálogo de destinos actualizado.",
  destinationsRefreshFailed: "No se pudo refrescar el catálogo de destinos.",
  destinationsCorruptKept: "destinations.json está corrupto y no se pisa: corrígelo o bórralo para regenerarlo.",

  // --- Capabilities
  capabilitiesDesc: "Solo lectura. Qué sabe cada modelo: si acepta imágenes (visión), si razona, si usa tools, su precio y de dónde sale cada dato (fuente: api, catálogo, manifiesto o fallback). Lo que resuelve el catálogo models.dev se marca inferido. Se guarda en capabilities.json.",
  noCapabilities: "Todavía no hay capacidades (capabilities.json). Pulsa «Refrescar» para reconstruirlas con las fuentes locales (catálogo, manifiesto de T3 y fallback); el refresco con la API de Refuseless lo hace la tarea de 6 h (refresh-models.mjs).",
  capabilitiesCorrupt: "capabilities.json está corrupto y no se pisa:",
  capabilitiesErrorPrefix: "No se pueden leer las capacidades:",
  capabilitiesUpdatedText: "fuente de cada fila en la columna «Fuente»; lo del catálogo está inferido (models.dev, sin confirmar por la API).",
  columnVision: "Visión",
  columnReasoning: "Razonamiento",
  columnTools: "Tools",
  columnPrice: "Precio",
  columnSource: "Fuente",
  columnInferred: "Inferido",
  yes: "sí",
  no: "no",
  noData: "sin datos",
  input: "entrada",
  output: "salida",
  cache: "cache",
  perM: "por M",
  refreshButton: "Refrescar",
  capabilitiesRefreshed: "Capacidades reconstruidas con las fuentes locales.",
  capabilitiesRefreshFailed: "No se pudieron refrescar las capacidades.",
  capabilitiesRequireWriting: "Para refrescar capacidades hace falta habilitar la escritura.",

  // --- Conversations
  conversationsDesc: "Elige una conversación y luego qué hacer con ella: su plan de tareas, a qué destino delega o cuánto lleva gastado. El plugin aplica los cambios desde la siguiente delegación, sin reiniciar OpenCode.",
  project: "Proyecto",
  allProjects: "Todos los proyectos",
  noConversations: "No hay conversaciones que mostrar. Abre una en T3 Code y pulsa Actualizar.",
  conversation: "Conversación",
  branch: "Rama",
  branchHelp: "La conversación principal o uno de sus subagentes.",
  branchNoSession: "Esta rama no tiene sesión de OpenCode: no se le puede fijar destino ni escribir un plan.",
  whatToDo: "Qué hacer",
  taskPlan: "Plan de tareas",
  sessionDestination: "Destino de la sesión",
  sessionDestinationHelp: "«Automático» usa las reglas. Un destino fijo manda sobre reglas y parejas en todas las delegaciones de esta conversación.",
  noteOptional: "Nota (opcional)",
  sessionNoteHelp: "Para recordar por qué fijaste este destino. No cambia nada.",
  saveDestination: "Guardar destino",
  sessionSaved: "Guardado. Se aplicará en la siguiente delegación de esta conversación.",
  sessionSaveFailed: "No se pudo guardar.",
  costAndMessages: "Coste y mensajes",
  noPlanYet: "Sin plan todavía",
  planPending: "Plan por confirmar",
  goToPlans: "Ir a Planes",
  noMessages: "Sin mensajes guardados para esta sesión.",
  noOpenCodeSession: "Este nodo no tiene sesión de OpenCode asociada: no hay mensajes ni coste que enseñar.",
  noSessionData: "Sin datos de sesión",
  costUnavailable: "El coste y los mensajes se leen de la base de OpenCode; no están disponibles en el panel nativo.",
  openInPlans: "Abrir en Planes",
  refreshConversations: "Actualizar",

  // --- Dropdowns with the catalog (rules, pairs, fallback subagent, protected)
  chooseAgent: "Elegir agente…",
  chooseDestination: "Elegir destino del catálogo",
  t3UpdatedBanner:
    "T3 Code se actualizó a v{new} y este panel es de la v{old}. Se recompila solo al abrir un hilo (tarda unos minutos) y la ventana se recarga al terminar. Si no empieza, hazlo desde la pestaña «Panel de T3».",
  delegateTo: "Delegar en",
  chooseDelegateTo: "— Elige adónde delegar —",
  delegateToHelp: "Elige un proveedor (Claude Code, Codex…), un perfil o un modelo: la forma de delegar se deduce de lo que elijas.",
  otherTypeIt: "Otro (escribir a mano)…",
  profileOption: "Perfil",
  modelOption: "Otro modelo, mismo agente",
  defaultModel: "su modelo por defecto",
  chooseConversationModel: "— Elige el modelo —",
  chooseModel: "Elegir el modelo de la conversación",
  manualDestination: "Destino escrito a mano",

  // --- Messages built in code (validation, import, untitled threads)
  untitled: "(sin título)",
  ruleLabel: "regla {id}",
  ruleNumberLabel: "regla #{n}",
  notAnObject: "no es un objeto",
  settingsMustBeObject: "los ajustes deben ser un objeto",
  mustBeBoolean: "{key} debe ser true/false",
  mustBePositiveMs: "{key} debe ser un número positivo de milisegundos",
  mustBeNonNegativeInteger: "{key} debe ser un entero >= 0",
  refusalFallbackInvalid: 'refusalFallback debe ser "auto", "ask" u "off"',
  mustBeList: "{key} debe ser una lista",
  containsEmptyValue: "{key} contiene un valor vacío o no textual",
  mustBeNonEmptyText: "{key} debe ser texto no vacío",
  mustBeModelAgentObject: "{key} debe ser un objeto modelo → agente",
  invalidAgentName: '{key}["{model}"] no es un nombre de agente válido',
  destinationEmpty: "destino vacío (usa auto)",
  destinationInvalid: 'destino inválido "{value}"',
  destinationMissingRest: 'destino inválido "{value}": falta lo que va después de "{type}:"',
};

/** Same keys in English: it is the fallback of TEXTS_ES and of the language selector. */
const TEXTS_EN: Record<string, string> = {
  delegations: "Delegations",
  serverNotConnected: "The T3 server for this computer is not connected.",
  retry: "Try again",

  sections: "Sections",
  tabRules: "Rules",
  tabSettings: "Settings",
  tabCatalog: "Catalog",
  tabDestinations: "Destinations",
  tabCapabilities: "Capabilities",
  tabConversations: "Conversations",
  tabPlans: "Plans",
  tabWeb: "Web interface",
  tabT3: "T3 panel",
  tabWriting: "Enable writing",

  readOnly: "read-only",
  readingAndWriting: "Reading and writing",
  readOnlyUntilEnabled: "Read-only until the config folder is enabled for writing",
  refresh: "Refresh",
  configFolderNotFound: "The config folder could not be located, so nothing can be written.",
  saved: "saved.",
  writeOnlyInProjects: "T3 only writes inside folders registered as projects. Use Enable writing.",
  configIsT3Project: "The config folder is now a T3 project.",

  rulesDesc: "Delegation rules for agents and models.",
  noRules: "No rules yet. Add them with the delegations CLI in OpenCode.",
  toggleRule: "Enable or disable this rule",

  settingsDesc: "Plugin settings, saved to abliterated-optimizer.json.",
  delegationEnabled: "Delegation enabled",
  askDestination: "Ask for a destination per conversation",
  planBeforeExecuting: "Plan before executing",
  planParallel: "Run plan tasks in parallel",
  planT3Threads: "Run the plan with T3 subagents",
  autoUi: "Start the web UI automatically",
  openUi: "Open a browser when the web UI starts",
  stopWithOpenCode: "Stop the web UI with OpenCode",
  planBRejection: "Rejection fallback",
  providerAndBrand: "Provider and brand",
  provider: "Provider",
  brand: "Brand",
  fallbackSubagent: "Fallback subagent",
  pairsTitle: "Pairs: abliterated model to its subagent",
  pairsDesc: "Each abliterated model delegates to its normal subagent. A rule for the same model wins.",
  noPairs: "No pairs: every model with the brand goes to the fallback subagent.",
  pairModel: "Abliterated model of the pair",
  pairAgent: "Subagent that takes the pair",
  removePair: "Remove pair",
  addPair: "Add pair",
  untouchedAgents: "Agents that are not touched",
  untouchedAgentsDesc: "If a session explicitly asks for one of these agents, it is respected instead of being redirected.",
  none: "None",
  remove: "Remove",
  protectedAgent: "Agent to protect",
  add: "Add",
  allowedTools: "Tools the model may use itself",
  allowedToolsDesc: "A whitelist by short name: allowing read also allows every mcp__x__read. The rest is blocked to force delegation.",
  pluginToolsFixed: "Plugin tools are always allowed and cannot be removed.",
  noToolsCatalog: "No tools catalog yet. The plugin writes it on the first OpenCode session; add values manually with the input below.",
  allowedTool: "Allowed tool",
  unsavedChanges: "Unsaved changes",
  saveSettings: "Save settings",

  destinationsDesc: "Catalog offered by the per-conversation selector.",
  noDestinations: "No destinations catalog yet. Refresh it with the delegations CLI.",
  updatedAt: "Updated",
  localAgents: "Local agents",
  externalProviders: "External providers",

  plansDesc: "Task plans proposed from OpenCode sessions. Review their tasks, edit them (title, instructions, destination), add or remove tasks, and confirm or cancel the plan (the plugin picks the change up on its next cycle).",
  plansNeedConfig: "Plans need the config folder path, which could not be located.",
  noPlans: "No plans yet.",
  noOpenPlans: "No open plans: finished and cancelled plans are hidden.",
  showClosedPlans: "Show finished and cancelled plans",
  showClosedConversations: "Show conversations with a finished or cancelled plan",
  confirmPlan: "Confirm plan",
  cancelPlan: "Cancel plan",
  reopenPlan: "Reopen plan",
  planConfirmedOk: "Plan confirmed: the plugin will start the session within a few seconds.",
  planCancelledOk: "Plan cancelled: it will not run.",
  planReopenedOk: "Plan reopened as draft: edit it and confirm it again.",
  conversationDestination: "Conversation destination",
  destinationSavedOk: "Conversation destination saved.",
  planDestination: "Plan destination",
  planDestinationHelp:
    "Only for this plan's “auto” tasks while it runs. Once it ends (or with no plan) the conversation destination and the rules apply.",
  planDestinationSavedOk: "Plan destination saved: it only applies while the plan is running.",
  invalidDestination: "Invalid destination.",
  planB: "Fallback",
  planBAutomatic: "Fallback: automatic",
  planMissing: "The plan no longer exists (its folder was deleted or moved).",
  planUnreadable: "plan.json could not be read; nothing was changed.",
  plansRequireWriting: "Confirming, cancelling or editing a plan requires enabling writing (the “Enable writing” tab).",
  showDetails: "Show details",
  hideDetails: "Hide details",
  editTasks: "Edit tasks",
  savePlan: "Save plan",
  discard: "Discard",
  addTask: "Add task",
  removeTask: "Remove task",
  newTag: "new",
  taskTitle: "Title",
  taskInstructions: "Instructions",
  taskDestination: "Destination",
  noTasks: "This plan has no tasks.",
  planReturnsToDraft: "Saving returns the plan to draft so you can review and confirm it.",
  planSavedOk: "Plan saved: back to draft so you can review and confirm it.",
  planOrphans: "Removed tasks: their .md files remain on disk as orphans (the T3 RPC cannot delete files):",
  planOrphansNotice: "Plan saved: back to draft. Its removed .md files remain as orphans on disk (the T3 RPC cannot delete files):",
  planEmpty: "The plan needs at least one task with a title or instructions.",
  planRunning: "The plan is running; wait for it to finish before editing it.",
  planStatusDraft: "Draft · awaiting confirmation",
  planStatusConfirmed: "Confirmed",
  planStatusRunning: "Running",
  planStatusFinished: "Finished",
  planStatusCancelled: "Cancelled",
  planRunningInChild: "Running in the child session",
  planRunByChild: "Run by the child session",
  planRunningInT3: "Running in T3 subagent",
  planRunByT3: "Run by T3 subagent",
  planStartingT3: "Starting as a T3 subagent…",
  taskTitlePlaceholder: "Task title",
  taskInstructionsPlaceholder: "Full task instructions",

  webDesc: "Delegations web interface (this computer only): port, token and URL, kept in delegations-ui.json.",
  webFileMissing: "The file does not exist yet. It is created by the delegation plugin or the web UI.",
  port: "Port",
  token: "Token",
  showToken: "Show token",
  hideToken: "Hide token",
  regenerateToken: "Regenerate token",
  tokenRegeneratedNotice: "Token regenerated. The running web interface restarts with the new token in a few seconds; tabs opened with the old URL stop working.",
  fullUrl: "Full URL",
  copyUrl: "Copy URL",
  openUrl: "Open in browser",
  urlCopied: "URL copied to the clipboard.",
  copyFailed: "Could not copy: show the token and copy it by hand.",
  openFailed: "Could not open the browser: copy the URL and open it by hand.",
  changePort: "Change",
  savePort: "Save",
  invalidPort: "The port must be a whole number between 1024 and 65535.",
  portSaved: "Port saved. The running web interface restarts on {port} in a few seconds (if it is taken, it uses the next free one and records it here).",
  uiStatus: "Status",
  uiChecking: "Checking…",
  uiRunning: "Running",
  uiNotResponding: "Not answering: it is closed (it starts on its own when a T3 thread opens with the “delegations” MCP) or T3 does not allow checking.",
  checkAgain: "Check again",

  t3Desc: "This panel is built into T3 Code for a specific T3 version. When T3 updates, it has to be rebuilt; always with your confirmation.",
  t3VersionRunning: "Running T3 Code",
  t3VersionPanel: "Panel built for",
  t3Built: "Built",
  t3UpToDate: "The panel is up to date with this T3 version.",
  t3Outdated: "T3 Code was updated to v{new} and the panel is built for v{old}: rebuild it.",
  t3PanelUpdate: "A newer Delegations panel (updated package) is not installed in T3 yet.",
  t3NoFingerprint: "It is not recorded which T3 version the panel was built for; rebuilding records it.",
  t3PackageMissing: "The t3-orchestrator-optimizer package (t3/native/build.mjs) was not found: run the installer again.",
  t3Rebuild: "Rebuild the panel…",
  t3ConfirmText: "This downloads the T3 Code v{version} source (first time only), builds it with the panel inside and installs it. It takes a minute or two and T3 reloads the window when done. Continue?",
  t3YesRebuild: "Yes, rebuild",
  setupTitle: "Initial setup",
  setupDesc: "Choose the OpenCode provider and enter its key to start delegating.",
  setupProvider: "1. OpenCode provider",
  setupProviderHelp: "For now it is the only one Delegations is prepared for.",
  setupKey: "2. {provider} API key",
  setupWrite: "First, T3 needs permission to write in the configuration folder.",
  setupNext: "Continue",
  setupBack: "Back",
  setupLater: "Not now",
  keyTitle: "Refuseless key",
  keyHelp: "It is checked against Refuseless before it is saved on this computer, and it is never shown again. Your keys are in your Refuseless account.",
  keyStored: "There is a key saved. Type another one to replace it.",
  keyMissing: "There is no key saved yet.",
  keySave: "Check and save",
  keyChecking: "Checking the key…",
  keySaved: "Key checked and saved ({models} models).",
  keySavedUnverified: "Key saved, but Refuseless could not be reached to check it.",
  keyReopen: "Close T3 Code completely and open it again so that it uses it.",
  restartAsk: "Restart T3 Code now to apply the changes? Threads that are working will be interrupted.",
  restartYes: "Restart now",
  restartLater: "Later",
  restartRunning: "Restarting T3 Code…",
  restartFailed: "T3 Code did not restart. Close it completely and open it again to apply the changes.",
  keyFailed: "The key was not saved: {error}",
  keyNoInterface: "The key was not saved: the Delegations web interface, which is what saves it, does not answer. Close T3 Code, open it again, enter a thread and try once more.",
  t3Sending: "Request sent; waiting for the Delegations web interface to pick it up…",
  t3NoInterface: "The Delegations web interface has not picked up the request yet (it keeps waiting for 10 minutes). It starts on its own when a T3 thread opens with the “delegations” MCP, or run “node delegations-ui.mjs”.",
  t3RequestFailed: "The request could not be handled: {error}",
  t3Rebuilding: "Rebuilding the panel for T3 Code v{version}…",
  t3Ok: "Panel rebuilt for T3 Code v{version}. If T3 did not reload the window, reload it (Ctrl+R).",
  t3Failed: "The rebuild failed: {error}",
  t3WhatToDo: "What to do:",
  t3BuildLog: "Build log",
  t3RequiresWriting: "To request the rebuild from here, enable writing (“Enable writing” tab). You can also do it from the web interface.",
  t3Restore: "If T3 misbehaves with the panel: Ctrl+K → Custom frontend → Restore bundled frontend.",
  t3Open: "Open",

  writingDesc: "T3 only writes inside folders registered as projects. Register the OpenCode config folder to enable saving rules and settings.",
  enableWriting: "Enable writing",
  registerAsProject: "Register as project",
  enableWritingForRule: "Enable writing? To save rules, T3 needs the config folder to be one of its projects; it will show up in the sidebar. This is done only once.",
  enableAndContinue: "Enable and continue",
  cancel: "Cancel",
  writingEnabled: "Writing is enabled: the config folder is a T3 project, so this panel reads and writes it.",

  noRulesList: "The file does not have a rules list.",
  notJsonObject: "The file does not contain a JSON object.",
  noToolsList: "The file does not have a tools list.",

  newRule: "New rule",
  editRule: "Edit rule",
  saveRule: "Save rule",
  createRule: "Create rule",
  saveChanges: "Save changes",
  deleteRule: "Delete rule",
  confirmDeleteRule: "Are you sure? Click again to delete",
  conversationModel: "Conversation model",
  conversationModelPlaceholder: "refuseless/qwen4-35b-abliterated",
  originAdvisory: "With this provider the rule is given to the model as an instruction: it cannot be enforced.",
  type: "Type",
  useProfile: "Use a profile",
  changeModelOnly: "Change only the model",
  goToProvider: "Go to another provider",
  destination: "Destination",
  destinationPlaceholder: "executor-qwen4",
  context: "Context",
  brief: "brief",
  full: "full",
  note: "Note",
  notePlaceholder: "To remember why this rule exists",
  planBPlaceholder: "agent:executor or model:provider/model",
  enabled: "Enabled",
  typeAgentHelp: "Delegates to a ready-made agent: it brings its own model, instructions and tools. You only write its name.",
  typeModelHelp: "Delegates as usual, but you pick the model. Useful to send work to another model without creating a new profile.",
  typeExternalHelp: "Goes to another program (Claude, Gemini, Codex…) in a separate thread, without this conversation's context.",
  destinationAgentHelp: "Agent name, no slash.",
  destinationModelHelp: "provider/model.",
  destinationExternalHelp: "providerInstanceId/model (in T3 Code).",
  example: "Example",
  suggestion: "Suggestion",
  useSuggestion: "Use",
  agentFileMissing: "agents/{agent}.md does not exist: create it, or the work will have nowhere to go.",
  preview: "Preview",
  whenYouUse: "When you use",
  pickModelHint: "(pick the conversation model)",
  workWillGoTo: "the work will go to",
  pickDestinationHint: "(pick the destination)",
  receivesTaskInMode: "It receives the task in mode",
  ifUnavailable: "If the destination is unavailable or rejects the task, it will go to",
  ifProviderUnavailable: "If that provider is unavailable, it will go to",
  noPlanBFallback: "No fallback: if that provider is unavailable, it will go to the fallback subagent",
  ruleIsOff: "It is off: it is saved, but meanwhile the default applies.",
  fixAndSaveAgain: "Not saved. Fix this and press Save again:",
  settingsSaveInProgress: "A settings save is already running: wait for it to finish, then press the switch again.",
  settingsUnreadable: "Settings cannot be read (abliterated-optimizer.json): fix that above before changing them.",
  ruleCreated: "Rule created.",
  ruleUpdated: "Rule updated.",
  ruleOffNotice: "It is off: enable it in the table when you want to use it.",
  ruleDeleted: "Rule deleted.",
  appliesNextDelegation: "It applies the next time that model delegates.",
  problemModelMissing: "Write the conversation model, e.g. refuseless/qwen4-35b-abliterated.",
  problemModelSpaces: "Remove spaces from the model: write it as provider/model.",
  problemDestinationMissing: "Write the destination or press “Use” on the suggestion.",
  problemDestinationAgent: "For “Use a profile” write only the subagent name, without “/” (e.g. executor-qwen4).",
  problemDestinationModel: "For “Change only the model” write provider/model, e.g. refuseless/deepseek-v4.1-flash-fast.",
  problemDestinationExternal: "For “Go to another provider” write providerInstanceId/model (e.g. claudeAgent/).",
  problemPlanB: "Fallback is written as agent:NAME, model:provider/model or external:provider/model (a bare subagent name also works).",
  duplicateRule: "A rule already exists for that model and type.",
  defaultLabel: "default",
  defaultSubtitle: "what happens without rules · not edited here, comes from Settings",
  offRightNow: "off right now · turn it on in Settings",
  onlyWithModelsFrom: "only with models from",
  notEditedHere: "not edited here, comes from Settings",
  changeInSettings: "Change in Settings",
  itsPair: "Its pair.",
  genericFallback: "Generic fallback for models without a pair.",
  anyOtherModel: "Any other model",
  inItsName: "in its name",
  replacedByYourRule: "Replaced by your rule",
  noDefaultBehavior: "No default behaviour: without a brand or pairs in Settings, only what your rules say is delegated.",
  agentFileMissingWarning: "Note: agents/{agent}.md does not exist; create it or there is nowhere to delegate.",
  worksWith: "works with",
  columnEnabled: "Enabled",
  columnModel: "Conversation model",
  columnDestination: "Destination",
  columnType: "How",
  columnContext: "Context",
  columnPlanB: "Fallback",
  columnNote: "Note",
  columnActions: "Actions",
  checkRules: "Check rules",
  allGood: "All good: the rules can be applied.",
  rulesProblems: "problems to fix",
  rulesNotices: "informational warnings (they block nothing)",
  importButton: "Import",
  exportButton: "Export",
  exported: "delegations.json exported.",
  imported: "rules imported",
  nothingImported: "Nothing was imported: these rules clash with the ones you already have.",
  invalidFile: "That file cannot be imported: choose a .json with { \"version\": 1, \"rules\": [...] }.",
  planBAuto: "Automatic: it is the destination's abliterated twin",
  planBRule: "Rule fallback",
  abliteratedTwinOf: "it is the destination's abliterated twin",
  isPairInSettings: "it is this model's pair in Settings",
  isKnownPair: "it is this model's pair (the same one without abliterated)",
  isFallback: "it is the generic fallback subagent",
  isT3Slug: "it is the real T3 Code slug; change claudeAgent for the providerInstanceId you use",

  settingsIntro: "They define the default behaviour, applied when there is no rule. Saved to abliterated-optimizer.json and re-read by the plugin without restarting OpenCode. Switches save themselves when changed; texts, pairs and lists with “Save settings”.",
  enabledHelp: "When off, the plugin delegates nothing and blocks no tools: neither rules nor default behaviour.",
  planningHelp: "Before working or delegating, the orchestrator must propose a task plan. With this off, delegation follows the rules directly.",
  planParallelHelp: "When on, the watcher runs non-overlapping plan tasks at once, each in its own subagent. When off, the whole plan runs in series.",
  planT3ThreadsHelp: "Each plan task starts as a T3 subagent: it shows in the Subagents panel and can use any provider. When off, OpenCode child sessions are used.",
  askDestinationHelp: "Asks which destination to delegate to on the first turn of each conversation, using the Destinations list. With this off, rules always win.",
  fallbackAuto: "Automatic: retry with the abliterated twin",
  fallbackAsk: "Ask before retrying",
  cleanup: "Delete what is completed",
  cleanupNever: "Never",
  cleanupDays: "After some days",
  cleanupHours: "After some hours",
  cleanupAmount: "Number of days or hours",
  cleanupHelp: "Deletes OpenCode subtasks that ended well and plans that finished or were cancelled, once they have gone that long without activity. Your main conversations are never deleted, nor anything that failed, was interrupted or is still running. It cannot be undone.",
  cleanupInvalid: 'cleanupAfter must be "never" or a whole number of days or hours, such as "30d" or "12h"',
  fallbackOff: "Do nothing",
  fallbackHelp: "When a subagent replies “I can't…” instead of working, the plugin can resend the same task to an abliterated model. Automatic uses the destination's abliterated twin or the rule's fallback; Ask asks for confirmation; Do nothing leaves the rejection as is.",
  brandHelp: "Text that reveals an abliterated model in its name. If it has it and no pair, it delegates to the fallback subagent.",
  subagentHelp: "The generic one, for models with the brand but no pair. Usually executor.",
  providerHelp: "Pairs and brand only look at models from this provider. Your rules apply to any provider.",
  pairsHelp: "Each abliterated model delegates to its normal pair (e.g. qwen4-35b-abliterated → executor-qwen4). Write the model without provider. A rule for the same model wins.",
  respectHelp: "If the session explicitly asks for one of these agents (e.g. reviewer), it is respected instead of being redirected to the rule's destination.",
  toolsHelp: "The rest is blocked to force delegation. It is a whitelist by short name: allowing read also allows every mcp__x__read. Plugin tools are always allowed and cannot be removed. Missing one? Write it below and it is saved as a manual entry.",
  discardChanges: "Discard unsaved changes",
  changesDiscarded: "Unsaved changes discarded.",

  catalogDesc: "Read-only. Models come from opencode.json and agents from the agents/ folder; they are the suggestions you see when writing a rule. Next to each agent, the model it works with.",
  models: "Models",
  agents: "Agents (subagents)",
  noModels: "No models in opencode.json.",
  noAgents: "No agents in agents/.",

  refreshFromT3: "Refresh from T3",
  destinationsHelp: "The list the plugin offers when the “Ask destination at start” setting is on. Local ones are OpenCode subagents (from agents/); external ones are the providers T3 Code has installed and enabled.",
  destinationsMissing: "No destination catalog yet (destinations.json). Press “Refresh from T3” to generate it; until then the selector is not offered and rules win.",
  destinationsErrorPrefix: "Cannot read the catalog:",
  destinationsUpdatedText: "read from T3 Code and agents/; your “manual” entries are not deleted.",
  model: "Model",
  label: "Label",
  origin: "Origin",
  manual: "manual",
  originT3: "T3",
  refreshing: "Refreshing…",
  destinationsRefreshed: "Destination catalog updated.",
  destinationsRefreshFailed: "Could not refresh the destination catalog.",
  destinationsCorruptKept: "destinations.json is corrupt and is not overwritten: fix or delete it to regenerate.",

  capabilitiesDesc: "Read-only. What each model knows: whether it accepts images (vision), whether it reasons, whether it uses tools, its price and where each fact comes from (source: api, catalog, manifest or fallback). Catalog-resolved data is marked inferred. Saved to capabilities.json.",
  noCapabilities: "No capabilities yet (capabilities.json). Press “Refresh” to rebuild them from local sources (catalog, T3 manifest and fallback); the Refuseless API refresh is done by the 6 h task (refresh-models.mjs).",
  capabilitiesCorrupt: "capabilities.json is corrupt and is not overwritten:",
  capabilitiesErrorPrefix: "Cannot read capabilities:",
  capabilitiesUpdatedText: "source of each row in the “Source” column; catalog data is inferred (models.dev, not confirmed by the API).",
  columnVision: "Vision",
  columnReasoning: "Reasoning",
  columnTools: "Tools",
  columnPrice: "Price",
  columnSource: "Source",
  columnInferred: "Inferred",
  yes: "yes",
  no: "no",
  noData: "no data",
  input: "input",
  output: "output",
  cache: "cache",
  perM: "per M",
  refreshButton: "Refresh",
  capabilitiesRefreshed: "Capabilities rebuilt from local sources.",
  capabilitiesRefreshFailed: "Could not refresh capabilities.",
  capabilitiesRequireWriting: "Refreshing capabilities requires enabling writing.",

  conversationsDesc: "Pick a conversation and then what to do with it: its task plan, which destination it delegates to or how much it has spent. The plugin applies changes from the next delegation, without restarting OpenCode.",
  project: "Project",
  allProjects: "All projects",
  noConversations: "No conversations to show. Open one in T3 Code and press Refresh.",
  conversation: "Conversation",
  branch: "Branch",
  branchHelp: "The main conversation or one of its subagents.",
  branchNoSession: "This branch has no OpenCode session: it cannot be given a destination or a plan.",
  whatToDo: "What to do",
  taskPlan: "Task plan",
  sessionDestination: "Session destination",
  sessionDestinationHelp: "“Automatic” uses the rules. A fixed destination wins over rules and pairs in every delegation of this conversation.",
  noteOptional: "Note (optional)",
  sessionNoteHelp: "To remember why you fixed this destination. It changes nothing.",
  saveDestination: "Save destination",
  sessionSaved: "Saved. It will apply on the next delegation of this conversation.",
  sessionSaveFailed: "Could not save.",
  costAndMessages: "Cost and messages",
  noPlanYet: "No plan yet",
  planPending: "Plan awaiting confirmation",
  goToPlans: "Go to Plans",
  noMessages: "No saved messages for this session.",
  noOpenCodeSession: "This node has no OpenCode session: no messages or cost to show.",
  noSessionData: "No session data",
  costUnavailable: "Cost and messages are read from the OpenCode database; not available in the native panel.",
  openInPlans: "Open in Plans",
  refreshConversations: "Refresh",

  chooseAgent: "Choose agent…",
  chooseDestination: "Choose destination from the catalog",
  t3UpdatedBanner:
    "T3 Code was updated to v{new} and this panel is from v{old}. It rebuilds by itself when a thread opens (it takes a few minutes) and the window reloads when it finishes. If it does not start, do it from the “T3 panel” tab.",
  delegateTo: "Delegate to",
  chooseDelegateTo: "— Choose where to delegate —",
  delegateToHelp: "Choose a provider (Claude Code, Codex…), a profile or a model: the way of delegating follows from your choice.",
  otherTypeIt: "Other (type it)…",
  profileOption: "Profile",
  modelOption: "Another model, same agent",
  defaultModel: "its default model",
  chooseConversationModel: "— Choose the model —",
  chooseModel: "Choose the conversation model",
  manualDestination: "Destination typed by hand",

  untitled: "(untitled)",
  ruleLabel: "rule {id}",
  ruleNumberLabel: "rule #{n}",
  notAnObject: "is not an object",
  settingsMustBeObject: "the settings must be an object",
  mustBeBoolean: "{key} must be true/false",
  mustBePositiveMs: "{key} must be a positive number of milliseconds",
  mustBeNonNegativeInteger: "{key} must be an integer >= 0",
  refusalFallbackInvalid: 'refusalFallback must be "auto", "ask" or "off"',
  mustBeList: "{key} must be a list",
  containsEmptyValue: "{key} contains an empty or non-text value",
  mustBeNonEmptyText: "{key} must be non-empty text",
  mustBeModelAgentObject: "{key} must be a model → agent object",
  invalidAgentName: '{key}["{model}"] is not a valid agent name',
  destinationEmpty: "empty destination (use auto)",
  destinationInvalid: 'invalid destination "{value}"',
  destinationMissingRest: 'invalid destination "{value}": missing what goes after "{type}:"',
};

/** T3's active locale -> panel language: any Spanish variant (es, es-ES, es-MX, es-419…) and Catalan,
 * Basque or Galician (ca, eu, gl) are Spanish; everything else, English. Same rule as pickLanguage() in lib/delegations-core.mjs. */
function pickLanguage(locale: string): PanelLanguage {
  return /^(?:es|ca|eu|gl)(?:[-_]|$)/i.test(locale.trim()) ? "es" : "en";
}

/** Resolves a key: active language, falling back to English and to the key's own name. */
function panelText(language: PanelLanguage, key: string): string {
  const table = language === "es" ? TEXTS_ES : TEXTS_EN;
  return table[key] ?? TEXTS_EN[key] ?? key;
}

/** Fills the {name} placeholders of a panel text (unknown ones are left as they are). */
function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

// ------------------------------------------------------------------ data

/** The config folder, relative: the T3 server expands "~/..." when reading. */
const CONFIG_RELATIVE = "~/.config/opencode";
/** Name of the T3 project that grants the right to write to that folder. */
const CONFIG_PROJECT_TITLE = "OpenCode config";
const DEFAULT_UI_PORT = 7801;
const MAX_PLANS = 200;

/**
 * Plugin-internal tools: the core always adds them to `allowed`, so here they are drawn
 * fixed (checked and disabled). Must match INTERNAL_ALLOWED in the core
 * (lib/delegations-core.mjs) and INTERNAL_TOOLS_FALLBACK in the web interface.
 */
const INTERNAL_ALLOWED = [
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
/** Old (Spanish) names of the same tools: a settings file may still list them in `allowed`. */
const LEGACY_INTERNAL_ALLOWED = [
  "proponer_plan",
  "marcar_tarea",
  "cancelar_plan",
  "abrir_ui",
  "ver_reglas",
  "ver_destinos",
  "ver_plan",
  "ver_capacidades",
  "activar_regla",
  "fijar_destino",
];
/** Every internal tool name, new and old: neither is drawn as a manual chip. */
const INTERNAL_TOOL_NAMES = new Set([...INTERNAL_ALLOWED, ...LEGACY_INTERNAL_ALLOWED]);

/**
 * Legacy Spanish keys of the files this project writes (plans, task .md frontmatter,
 * session-context.json, capabilities.json, destinations.json, t3-native-*.json,
 * .delegations-native.json, delegations-ui.json, tools-catalog.json) -> English keys.
 * Exact copy of LEGACY_DATA_KEYS in lib/delegations-core.mjs (tests/t3-smoke.mjs compares them).
 * Never applied to opencode.json, T3's settings, delegations.json or abliterated-optimizer.json.
 */
const LEGACY_DATA_KEYS: Record<string, string> = {
  valor: "value",
  nombre: "name",
  enCursoDesde: "runningSince",
  motivo: "reason",
  sesId: "sessionId",
  sesion: "session",
  tarea: "task",
  cambiado: "changed",
  confirmadoEn: "confirmedAt",
  versionT3: "t3Version",
  lanzadas: "launched",
  agentes: "agents",
  accion: "action",
  subagentes: "subagents",
  pares: "pairs",
  proveedor: "provider",
  creada: "createdAt",
  creado: "createdAt",
  arbol: "tree",
  capacidades: "capabilities",
  planDestino: "planDestination",
  hijos: "children",
  contenido: "content",
  regla: "rule",
  salida: "output",
  cambios: "changes",
  hilo: "thread",
  padre: "parent",
  ahora: "now",
  texto: "text",
  reglaId: "ruleId",
  carpeta: "folder",
  actualizada: "updatedAt",
  detalle: "detail",
  trabajo: "job",
  ruta: "path",
  ultimoPromptEn: "lastPromptAt",
  planPendiente: "planPending",
  planEditado: "planEdited",
  avisado: "notified",
  hecho: "done",
  servidor: "server",
  planes: "plans",
  paquete: "packageDir",
  pedido: "requested",
  errores: "errors",
  activas: "active",
  entrada: "entry",
  planResumen: "planSummary",
  maxReintentos: "maxRetries",
  conversaciones: "conversations",
  permitidas: "allowed",
  planCerrado: "planClosed",
  ficheros: "files",
  marca: "mark",
  omitido: "skipped",
  iniciado: "started",
  desactualizado: "outdated",
  espera: "wait",
  planificarSiempre: "alwaysPlan",
  sugerido: "suggested",
  puerto: "port",
  puedeReconstruir: "canRebuild",
  ajustesError: "settingsError",
  porque: "why",
  esperando: "waiting",
  compilado: "builtAt",
  respaldo: "fallback",
  comando: "command",
  instaladoEn: "installedAt",
  proveedores: "providers",
  proyecto: "project",
  duracionMs: "durationMs",
  huella: "fingerprint",
  inicio: "start",
  limite: "limit",
  versionCompilada: "builtVersion",
  delegacionDirecta: "directDelegation",
  forzado: "forced",
  proyectos: "projects",
  rechazada: "rejected",
  planParalelo: "parallelPlan",
  confirmado: "confirmed",
  coste: "cost",
  apagarConT3: "stopWithT3",
  planSinActividadMs: "planIdleMs",
  planMaxReintentos: "planMaxRetries",
  cabecera: "header",
  sinHuella: "noFingerprint",
  fecha: "date",
  tamano: "size",
  borrados: "removed",
  inicioDatos: "dataStart",
  terminado: "finishedAt",
  planHilosT3: "planT3Threads",
  preguntarDestino: "askDestination",
  respaldoRechazo: "refusalFallback",
  caido: "down",
  ocupado: "busy",
  respaldoAuto: "autoFallback",
  destino: "destination",
  planRuta: "planPath",
  planAviso: "planNotice",
  exportados: "exported",
  refrescada: "refreshed",
  estadoArchivo: "stateFile",
  quitada: "removed",
  habilitado: "enabled",
  atendido: "handled",
  rol: "role",
  etiqueta: "label",
  abrirUi: "openUi",
  desde: "since",
  revisadas: "reviewed",
  nombres: "names",
  forzadas: "forcedOnes",
  restante: "remaining",
  yaEstaba: "alreadyPresent",
  hija: "child",
  reintento: "retry",
  transcurridoMs: "elapsedMs",
  preguntado: "asked",
  respuesta: "response",
  encontradaEnOpenCode: "foundInOpenCode",
  iniciadoEn: "startedAt",
  delegacion: "delegation",
  hijo: "child",
  modelo: "model",
  estadoPlan: "planState",
  intento: "attempt",
  hora: "time",
  comprobado: "verified",
  modeloFalta: "modelMissing",
  modeloEspacios: "modelSpaces",
  ajustesArchivo: "settingsFile",
  nota: "note",
  abandonada: "abandoned",
  fusionado: "merged",
  generado: "generated",
  resultado: "result",
  resumen: "summary",
  entradas: "entries",
  fichero: "file",
  antes: "before",
  contexto: "context",
  sinNombre: "noName",
  reglas: "rules",
  ajustes: "settings",
  catalogo: "catalog",
  destinos: "destinations",
  planTareas: "planTasks",
  reabrir: "reopen",
  tareas: "tasks",
  titulo: "title",
  estado: "status",
  orden: "order",
  cuerpo: "body",
  sesionHija: "childSession",
  viaHija: "viaChild",
  reintentos: "retries",
  datos: "data",
  modo: "mode",
  infoHilo: "threadInfo",
  sesOpenCode: "openCodeSession",
  mensajes: "messages",
  rutaAjustesT3: "t3SettingsPath",
  escritos: "written",
  archivos: "files",
  parejas: "pairResults",
  clave: "key",
  rechazo: "refusal",
  reserva: "reserve",
  siempre: "always",
  paralelo: "parallel",
  en: "at",
  fin: "end",
  subagenteDefecto: "defaultSubagent",
  respetarAgentes: "respectedAgents",
  patronesRechazo: "refusalPatterns",
  paresPorDefecto: "defaultPairs",
  corrupto: "corrupt",
  corto: "short",
  directa: "direct",
  edad: "age",
  ejemplo: "example",
  existia: "existed",
  firma: "signature",
  frase: "phrase",
  indice: "index",
  indices: "indexes",
  lote: "batch",
  mejoras: "improvements",
  otro: "other",
  pista: "hint",
  protocolo: "protocol",
  raiz: "root",
  resto: "rest",
  sustituta: "substitute",
  trozo: "fragment",
  turno: "turn",
  vigia: "watchdog",
  zombi: "zombie",
  alternativa: "alternative",
  arranque: "startup",
  codigo: "code",
  colores: "colors",
  legible: "readable",
  parejaAuto: "autoPair",
};

/** Copy of `value` with the legacy keys renamed, recursively (same as migrateLegacyKeys in the
 *  core): a key is renamed only when its English one is not already there. */
function migrateLegacyKeys(value: unknown, table: Record<string, string> = LEGACY_DATA_KEYS): unknown {
  if (Array.isArray(value)) return value.map((v) => migrateLegacyKeys(v, table));
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    const target = Object.prototype.hasOwnProperty.call(table, k) ? (table[k] as string) : k;
    if (target !== k && Object.prototype.hasOwnProperty.call(source, target)) continue;
    out[target] = migrateLegacyKeys(v, table);
  }
  return out;
}

/** Legacy capability `source` values -> canonical ones (manifiesto -> manifest, catalogo -> catalog). */
function normalizeCapabilitySource(value: unknown): string {
  const v = text(value);
  if (v === "manifiesto") return "manifest";
  if (v === "catalogo") return "catalog";
  return v;
}

/**
 * Factory pairs: shown when the file defines neither `pairs` nor `defaultPairs`.
 * Must match DEFAULT_SETTINGS.defaultPairs in the core.
 */
const FACTORY_PAIRS: Record<string, string> = {
  "deepseek-v4.1-flash-abliterated": "executor-deepseek",
  "deepseek-v4.1-flash-1017-abliterated": "executor-deepseek",
  "deepseek-v4.1-flash-abliterated-fast": "executor-deepseek",
  "qwen4-35b-abliterated": "executor-qwen4",
  "kimi-k3.1-pro-abliterated": "executor-kimi",
};

type Rule = {
  id?: unknown;
  model?: unknown;
  type?: unknown;
  destination?: unknown;
  enabled?: unknown;
  context?: unknown;
};

type RulesDoc = { version?: unknown; rules?: unknown };

type LegacyUiState = { port?: unknown; puerto?: unknown; token?: unknown };

/** Port saved in delegations-ui.json (the old `puerto` key is still valid). */
function savedPort(ui: LegacyUiState | null | undefined): number | null {
  const value = typeof ui?.port === "number" ? ui.port : typeof ui?.["puerto"] === "number" ? ui["puerto"] : null;
  return value !== null && Number.isInteger(value) && value > 0 ? value : null;
}

type LocalDestination = { agent?: unknown; model?: unknown; label?: unknown; manual?: unknown };
type ExternalDestination = {
  providerInstanceId?: unknown;
  model?: unknown;
  label?: unknown;
  manual?: unknown;
};

type PlanTask = {
  id?: unknown;
  title?: unknown;
  order?: unknown;
  status?: unknown;
  destination?: unknown;
  fallback?: unknown;
  file?: unknown;
  prompt?: unknown;
  createdAt?: unknown;
  /** Child session that runs (or ran) the task: launched by the watcher in the parallel path. */
  childSession?: unknown;
  viaChild?: unknown;
};

type Plan = {
  session?: unknown;
  /** Name of the plan folder (plans/<folder>/plan.json). */
  folder?: unknown;
  status?: unknown;
  summary?: unknown;
  createdAt?: unknown;
  tasks?: unknown;
  /** .md files left in the plan folder with no task referencing them (orphans). */
  orphans?: string[];
};

/** A closed plan (finished or cancelled) stays hidden in listings unless asked to show it. */
function isPlanClosed(plan: Plan | null | undefined): boolean {
  const status = plan ? text(plan.status) || "draft" : "";
  return status === "finished" || status === "cancelled";
}

/** Sorts the plans: first those pending confirmation (draft), then the open ones and at
 *  the end the closed ones (finished/cancelled); within each group, by most recent
 *  creation date. Does not mutate the original list. */
function sortPlans(plans: Plan[]): Plan[] {
  function group(plan: Plan): number {
    const status = text(plan.status) || "draft";
    if (status === "draft") return 0;
    return status === "finished" || status === "cancelled" ? 2 : 1;
  }
  return plans.slice().sort((a, b) => {
    const ga = group(a);
    const gb = group(b);
    if (ga !== gb) return ga - gb;
    return text(b.createdAt).localeCompare(text(a.createdAt));
  });
}

/** Context "full" (or its legacy Spanish value "completo"). */
function isFullContext(value: unknown): boolean {
  const v = text(value).toLowerCase();
  return v === "full" || v === "completo";
}

/** i18n key of each plan status label; unknown ones are drawn as is. */
const PLAN_STATUS_KEY: Record<string, string> = {
  draft: "planStatusDraft",
  confirmed: "planStatusConfirmed",
  running: "planStatusRunning",
  finished: "planStatusFinished",
  cancelled: "planStatusCancelled",
  // legacy values
  borrador: "planStatusDraft",
  confirmado: "planStatusConfirmed",
  ejecutando: "planStatusRunning",
  terminado: "planStatusFinished",
  cancelado: "planStatusCancelled",
};

/** Task being edited (draft of the plan in the panel). */
type DraftTask = {
  id: string;
  title: string;
  prompt: string;
  destination: string;
  fallback: string;
  status: string;
  file: string;
  createdAt: string;
};

type PlanDraft = { name: string; tasks: DraftTask[] };

/** Valid task statuses (same as TASK_STATES in lib/plans.mjs). */
const PANEL_TASK_STATUSES = new Set(["draft", "pending", "running", "done", "error", "cancelled"]);
/** Valid plan statuses (same as PLAN_STATES in lib/plans.mjs). */
const PANEL_PLAN_STATUSES = new Set(["draft", "confirmed", "running", "finished", "cancelled"]);
// Legacy Spanish values -> canonical English ones.
const LEGACY_PLAN_STATES: Record<string, string> = {
  borrador: "draft",
  confirmado: "confirmed",
  ejecutando: "running",
  terminado: "finished",
  cancelado: "cancelled",
};
const LEGACY_TASK_STATES: Record<string, string> = {
  borrador: "draft",
  pendiente: "pending",
  en_curso: "running",
  hecha: "done",
  terminado: "finished",
  cancelada: "cancelled",
  cancelado: "cancelled",
  error: "error",
};
const normalizePlanStatus = (value: unknown): string => LEGACY_PLAN_STATES[text(value)] ?? text(value);
const normalizeTaskStatus = (value: unknown): string => LEGACY_TASK_STATES[text(value)] ?? text(value);

/** Fields the panel controls in a task's frontmatter (the rest is preserved). */
// Canonical (English) keys plus their legacy Spanish names: a legacy key is dropped on save
// because its canonical one is written instead.
const TASK_MD_FIELDS = [
  "id",
  "title",
  "titulo",
  "session",
  "sesion",
  "destination",
  "destino",
  "fallback",
  "respaldo",
  "status",
  "estado",
  "order",
  "orden",
  "createdAt",
  "creada",
  // Parallel path: set by the watcher when launching the task in a child session. They are not part of the
  // plan definition (editing the plan sends it back to draft and it will be relaunched), so they are
  // discarded on save instead of being carried along as an unknown key.
  "childSession",
  "sesionHija",
  "viaChild",
  "viaHija",
];

/** Reading a file: content (exists:false if missing) or a clear error. */
type ReadResult =
  | { ok: true; exists: boolean; content: string }
  | { ok: false; error: string };

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const isBoolean = (value: unknown): boolean => value === true;

/** Short, readable id of a session (`ses_abc123def` -> `abc123def`, max 10). */
function shortSessionPanel(sessionId: unknown): string {
  const s = text(sessionId).replace(/^ses_/, "");
  return s.length > 10 ? s.slice(0, 10) : s;
}

/**
 * Parallel-path label for a task: which child session is running it (or ran
 * it). Empty string if the task does not come from a child session.
 */
function childLabel(task: PlanTask, t: (key: string) => string): string {
  const child = text(task.childSession);
  if (!child) return "";
  // «t3:<taskId>»: carried by a T3 subagent (Subagents panel).
  if (child.startsWith("t3:")) {
    // Child threads (`thread:delegated-task:…%3A<uuid>`): the first 8 characters of the final uuid.
    const rawValue = child.slice(3);
    const uuid = rawValue.match(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const id = uuid && rawValue.startsWith("thread:") ? uuid[1] : rawValue;
    // `t3:lanzando` is the «launching» marker written by lib/plan-t3.mjs (LAUNCHING): a data value.
    if (id === "lanzando") return t("planStartingT3");
    return `${t(text(task.status) === "running" ? "planRunningInT3" : "planRunByT3")} ${id}`;
  }
  const key = text(task.status) === "running" ? "planRunningInChild" : "planRunByChild";
  return `${t(key)} ${shortSessionPanel(child)}`;
}

/** Short name of a tool: same logic as shortName() in the core (mcp__x__read -> read). */
function shortToolNamePanel(tool: unknown): string {
  const t = typeof tool === "string" ? tool : "";
  const doubleIdx = t.lastIndexOf("__");
  if (doubleIdx >= 0) return t.slice(doubleIdx + 2).toLowerCase();
  const colonIdx = t.lastIndexOf(":");
  if (colonIdx >= 0) return t.slice(colonIdx + 1).toLowerCase();
  return t.toLowerCase();
}

/** List of non-empty text (same tolerance as the core with the settings lists). */
const textList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map((v) => text(v)).filter((v) => v.length > 0) : [];

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Pairs drawn by the panel: `pairs` if the file defines it, otherwise `defaultPairs`, otherwise
 * the factory ones. Same criterion as effectiveSettings() in the core, to draw exactly what
 * the plugin will really do.
 */
function resolvedPairs(rawSettings: Record<string, unknown> | null): Array<[string, string]> {
  for (const candidate of [rawSettings?.pairs, rawSettings?.defaultPairs]) {
    if (isObject(candidate)) {
      return Object.entries(candidate).map(([model, agent]) => [text(model), text(agent)]);
    }
  }
  return Object.entries(FACTORY_PAIRS);
}

function errorMessageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  const message = (cause as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.length > 0 ? message : String(cause ?? "error");
}

/** projects.readFile with "~/..." paths: reading without needing a registered project. */
async function readRelative(environmentId: EnvironmentId, relativePath: string): Promise<ReadResult> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: "~", relativePath, allowMissing: true },
    }),
    { label: `Delegations: read ${relativePath}`, reportFailure: false, refresh: true },
  );
  if (result._tag === "Failure") return { ok: false, error: errorMessageOf(result.cause) };
  if (result.value.exists === false) return { ok: true, exists: false, content: "" };
  return { ok: true, exists: true, content: result.value.contents };
}

/** projects.readFile inside the config folder (known absolute cwd). */
async function readFromConfig(
  environmentId: EnvironmentId,
  configDir: string,
  relativePath: string,
): Promise<ReadResult> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: configDir, relativePath, allowMissing: true },
    }),
    { label: `Delegations: read ${relativePath}`, reportFailure: false, refresh: true },
  );
  if (result._tag === "Failure") return { ok: false, error: errorMessageOf(result.cause) };
  if (result.value.exists === false) return { ok: true, exists: false, content: "" };
  return { ok: true, exists: true, content: result.value.contents };
}

/** filesystem.browse on "~/.config/": returns the absolute path of the «opencode» folder. */
async function discoverConfigDir(environmentId: EnvironmentId): Promise<string | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    filesystemEnvironment.browse({ environmentId, input: { partialPath: "~/.config/" } }),
    { label: "Delegations: browse ~/.config", reportFailure: false, refresh: true },
  );
  if (result._tag === "Failure") return null;
  const entry = result.value.entries.find((e) => e.name.toLowerCase() === "opencode");
  return typeof entry?.fullPath === "string" && entry.fullPath.length > 0
    ? entry.fullPath
    : null;
}

/** Lists the plan folders (<config>/plans/) with filesystem.browse. */
async function listPlans(
  environmentId: EnvironmentId,
  configDir: string,
): Promise<{ ok: true; names: string[] } | { ok: false; error: string }> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    filesystemEnvironment.browse({ environmentId, input: { partialPath: `${configDir}/plans/` } }),
    { label: "Delegations: browse plans", reportFailure: false, refresh: true },
  );
  if (result._tag === "Failure") return { ok: false, error: errorMessageOf(result.cause) };
  const names = result.value.entries
    .filter((e) => e.name !== "." && e.name !== "..")
    .map((e) => e.name)
    .slice(0, MAX_PLANS);
  return { ok: true, names };
}

/** Names of the FILES in a subfolder of the config (e.g. "agent").
 *  Uses projects.listEntries: filesystem.browse only returns folders (it is the autocomplete
 *  of paths for «Add project»), so with it the .md files never showed up. null on failure. */
async function listConfigFiles(
  environmentId: EnvironmentId,
  configDir: string,
  subfolder: string,
): Promise<string[] | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.listEntries({ environmentId, input: { cwd: configDir, directoryPath: subfolder } }),
    { label: `Delegations: list ${subfolder}`, reportFailure: false, refresh: true },
  );
  if (result._tag === "Failure") return null;
  return result.value.entries
    .filter((e) => e.kind === "file")
    .map((e) => e.path.slice(e.path.lastIndexOf("/") + 1))
    .filter((name) => name.length > 0);
}

/** Lists the .md files in a plan folder that no task references (orphans). T3's RPC
 *  has no file deletion (only readFile/writeFile), so they are listed and not destroyed. */
async function listOrphanMd(
  environmentId: EnvironmentId,
  configDir: string,
  name: string,
  referenced: Set<string>,
): Promise<string[]> {
  const files = await listConfigFiles(environmentId, configDir, `plans/${name}`);
  if (files === null) return [];
  return files
    .filter((f) => /\.md$/i.test(f))
    .map((f) => `plans/${name}/${f}`)
    .filter((rel) => !referenced.has(rel))
    .sort();
}

/** Legacy Spanish settings keys -> canonical English keys (mirror of LEGACY_SETTINGS_KEYS in the core). */
const LEGACY_SETTINGS_KEYS: Record<string, string> = {"proveedor": "provider", "marca": "mark", "paresPorDefecto": "defaultPairs", "pares": "pairs", "subagenteDefecto": "defaultSubagent", "permitidas": "allowed", "respetarAgentes": "respectedAgents", "preguntarDestino": "askDestination", "planificarSiempre": "alwaysPlan", "planParalelo": "parallelPlan", "planHilosT3": "planT3Threads", "planSinActividadMs": "planIdleMs", "planMaxReintentos": "planMaxRetries", "respaldoRechazo": "refusalFallback", "patronesRechazo": "refusalPatterns", "abrirUi": "openUi", "apagarConT3": "stopWithT3"};

/** Returns a copy with the legacy keys renamed to the canonical ones (the canonical value wins). */
function migrateLegacySettingsKeys(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  for (const [legacy, canonical] of Object.entries(LEGACY_SETTINGS_KEYS)) {
    if (!(legacy in out)) continue;
    if (!(canonical in out)) out[canonical] = out[legacy];
    delete out[legacy];
  }
  return out;
}

/** Validates the settings before writing, like reviewSettings in lib/delegations-core.mjs.
 *  Returns the list of problems (empty if all is well). */
function checkSettingsPanel(raw: Record<string, unknown>, t: (key: string) => string): string[] {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [t("settingsMustBeObject")];
  const mustBe = (textKey: string, key: string, model?: string) =>
    problems.push(fill(t(textKey), model === undefined ? { key } : { key, model }));

  for (const key of ["enabled", "askDestination", "alwaysPlan", "parallelPlan", "planT3Threads"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") mustBe("mustBeBoolean", key);
  }
  if (raw.planIdleMs !== undefined) {
    const n = Number(raw.planIdleMs);
    if (typeof raw.planIdleMs === "boolean" || !Number.isFinite(n) || n <= 0) {
      mustBe("mustBePositiveMs", "planIdleMs");
    }
  }
  if (raw.planMaxRetries !== undefined) {
    const n = Number(raw.planMaxRetries);
    if (typeof raw.planMaxRetries === "boolean" || !Number.isInteger(n) || n < 0) {
      mustBe("mustBeNonNegativeInteger", "planMaxRetries");
    }
  }
  if (raw.cleanupAfter !== undefined) {
    // Same limits as normalizeCleanup in the core (ten years).
    const m = /^([1-9]\d{0,4})([dh])$/.exec(String(raw.cleanupAfter));
    const valid = raw.cleanupAfter === "never" || (m !== null && Number(m[1]) <= (m[2] === "d" ? 3650 : 87600));
    if (!valid) problems.push(t("cleanupInvalid"));
  }
  for (const key of ["autoUi", "openUi", "stopWithT3", "autoRebuildPanel", "checkUpdates"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") mustBe("mustBeBoolean", key);
  }
  // The legacy value "preguntar" is accepted too, like reviewSettings in the core.
  if (raw.refusalFallback !== undefined && !["auto", "preguntar", "ask", "off"].includes(String(raw.refusalFallback))) {
    problems.push(t("refusalFallbackInvalid"));
  }
  if (raw.refusalPatterns !== undefined) {
    if (!Array.isArray(raw.refusalPatterns)) mustBe("mustBeList", "refusalPatterns");
    else if (raw.refusalPatterns.some((p) => typeof p !== "string" || !p.trim())) {
      mustBe("containsEmptyValue", "refusalPatterns");
    }
  }
  for (const key of ["provider", "mark", "defaultSubagent"]) {
    const v = raw[key];
    if (v !== undefined && (typeof v !== "string" || !v.trim())) mustBe("mustBeNonEmptyText", key);
  }
  for (const key of ["pairs", "defaultPairs"]) {
    if (raw[key] === undefined) continue;
    if (!isObject(raw[key])) {
      mustBe("mustBeModelAgentObject", key);
      continue;
    }
    for (const [model, agent] of Object.entries(raw[key] as Record<string, unknown>)) {
      if (typeof agent !== "string" || !RE_AGENT_DESTINATION.test(agent.trim())) {
        mustBe("invalidAgentName", key, model);
      }
    }
  }
  for (const key of ["allowed", "respectedAgents"]) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key])) {
      mustBe("mustBeList", key);
      continue;
    }
    for (const v of raw[key] as unknown[]) {
      if (typeof v !== "string" || !v.trim()) mustBe("containsEmptyValue", key);
    }
  }
  return problems;
}

/**
 * Does the web interface respond on that port? GET /t3/session, the path with CORS meant for T3.
 * No fetch: simple XHR (no preflight). Never throws.
 */
function checkUiAlive(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", `http://127.0.0.1:${port}/t3/session`, true);
      xhr.timeout = 2500;
      xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
      xhr.onerror = () => resolve(false);
      xhr.ontimeout = () => resolve(false);
      xhr.send();
    } catch {
      resolve(false);
    }
  });
}

/**
 * Native panel («T3 panel» tab). The panel cannot call the web interface, so it
 * communicates with it through files in the config folder (lib/t3-native.mjs):
 *   t3-native-state.json      snapshot of the state published by the web interface
 *   t3-frontend-native/.delegations-native.json  fingerprint of the last build
 *   t3-native-work.json     rebuild state (running | ok | error)
 *   t3-native-request.json      request this panel leaves after the user's confirmation
 *   t3-native-rebuild.log  build output
 */
type NativeT3State = {
  nativeSnapshot: Record<string, unknown> | null;
  fingerprint: Record<string, unknown> | null;
  job: Record<string, unknown> | null;
  requested: Record<string, unknown> | null;
  log: string;
  /** When it was read (ms): time comparisons do not call Date.now() while drawing. */
  wasRead: number;
};

const EMPTY_NATIVE_T3: NativeT3State = { nativeSnapshot: null, fingerprint: null, job: null, requested: null, log: "", wasRead: 0 };
/** Same as lib/t3-native.mjs: expired request and «running» job considered dead. */
const REQUEST_EXPIRY_MS = 10 * 60 * 1000;
const JOB_EXPIRY_MS = 30 * 60 * 1000;
/** After this long without the web interface picking up the request, how to start it is explained. */
const REQUEST_WAIT_MS = 8 * 1000;
/** Same file as lib/refuseless-key.mjs. If nobody takes the key in this time, it is removed from the file. */
const KEY_REQUEST_FILE = "refuseless-key-request.json";
const KEY_PICKUP_MS = 20 * 1000;
/** Same file as lib/restart-t3.mjs. If T3 is still open after this time, the restart did not work. */
const RESTART_REQUEST_FILE = "t3-restart-request.json";
const RESTART_WAIT_MS = 75 * 1000;
const KEY_RUN_MS = 5 * 60 * 1000;
/** OpenCode providers of the initial setup (same list as SETUP_PROVIDERS in lib/setup.mjs). */
const SETUP_PROVIDERS = [{ value: "refuseless", label: "Refuseless" }];
type KeyOutcome = { phase: "checking" | "error"; message: string };

function parseJson(rawValue: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(rawValue.replace(/^\uFEFF/, "")) };
  } catch (error) {
    return { ok: false, error: errorMessageOf(error) };
  }
}

/** parseJson for the files this project writes: legacy Spanish keys are read with their English names. */
function parseOwnJson(rawValue: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const parsed = parseJson(rawValue);
  return parsed.ok ? { ok: true, value: migrateLegacyKeys(parsed.value) } : parsed;
}

/**
 * Changes the `status:` line in a task .md's frontmatter (same semantics as the
 * `status:` written by lib/plans.mjs). A legacy `estado:` line is rewritten as `status:`
 * (only one status line remains). Without frontmatter it does nothing: the file is not
 * one the plugin generates and is left untouched.
 */
function setStatusInFrontmatter(content: string, status: string, remove: string[] = []): string {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return content;
  const separator = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = (m[1] ?? "")
    .split(/\r?\n/)
    .filter((line) => !remove.some((key) => new RegExp(`^${key}:`).test(line)));
  const isStatusLine = (line: string) => /^(status|estado):/.test(line);
  const statusLine = `status: ${status}`;
  const index = lines.findIndex(isStatusLine);
  const result = lines
    .filter((line, i) => i === index || !isStatusLine(line))
    .map((line) => (isStatusLine(line) ? statusLine : line));
  if (index < 0) result.push(statusLine);
  return `${content.slice(0, m.index)}---${separator}${result.join(separator)}${separator}---${content.slice(m.index! + m[0].length)}`;
}

/** Splits frontmatter and body of a task .md (same tolerance as readMd in lib/plans.mjs).
 *  Legacy Spanish field names (estado, titulo, destino…) are read with their English names. */
function readMd(content: string): { fields: Record<string, string>; body: string } {
  const rawValue = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = rawValue.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { fields: {}, body: rawValue.trim() };
  const fields: Record<string, string> = {};
  for (const line of (m[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1);
      }
    }
    fields[key] = value;
  }
  return { fields: migrateLegacyKeys(fields) as Record<string, string>, body: rawValue.slice(m[0].length).trim() };
}

/** Frontmatter scalar escaping like yamlValue in lib/plans.mjs. */
function yamlValuePlan(value: unknown): string {
  const s = String(value ?? "");
  if (!s) return '""';
  if (/^[A-Za-z0-9_./:-]+$/.test(s) && !s.includes(": ")) return s;
  return JSON.stringify(s);
}

/** Slug of the title for the .md name (same rule as slug in lib/plans.mjs). */
function planSlug(title: string): string {
  const base = title
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  // Same fallback file name as slug() in lib/plans.mjs (a data value, kept as is).
  return base || "tarea";
}

/** Frontmatter + body of a task, preserving unknown keys in `extra`. */
function composePlanMd(task: Record<string, unknown>, body: string, extra: Record<string, string> = {}): string {
  const fields: Record<string, unknown> = {
    id: task.id,
    title: task.title,
    session: task.session,
    destination: task.destination || "auto",
    fallback: task.fallback || "",
    status: task.status || "draft",
    order: task.order,
    createdAt: task.createdAt,
    ...extra,
  };
  const lines = ["---"];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === "") continue;
    lines.push(`${k}: ${yamlValuePlan(v)}`);
  }
  lines.push("---", "", String(body ?? "").trim(), "");
  return lines.join("\n");
}

/**
 * Options of a task's destination selector: the same as the web interface
 * (destinationOptions in the core: auto, agent:<agent>, external:<providerInstanceId>/<model>)
 * plus the current value if it is not in the catalog (so it is not lost when editing).
 */
function destinationOptionsPanel(
  destinations: { local: LocalDestination[]; external: ExternalDestination[] } | null,
  current: string,
): Array<{ value: string; label: string }> {
  const byValue = new Map<string, { value: string; label: string }>();
  const add = (value: string, label: string) => {
    const previous = byValue.get(value);
    if (!previous) {
      byValue.set(value, { value, label });
      return;
    }
    // The catalog may bring the same destination repeated: the most informative label is kept.
    if (label.length > previous.label.length) previous.label = label;
  };
  add("auto", "auto");
  for (const local of destinations?.local ?? []) {
    const agent = text(local.agent);
    if (!agent) continue;
    const model = text(local.model);
    add(`agent:${agent}`, model ? `${agent} — ${model}` : agent);
  }
  for (const external of destinations?.external ?? []) {
    const provider = text(external.providerInstanceId);
    if (!provider) continue;
    const model = text(external.model);
    add(`external:${provider}/${model}`, `${provider} — ${text(external.label) || model}`);
  }
  const list = [...byValue.values()];
  if (current && !byValue.has(current)) list.unshift({ value: current, label: current });
  return list;
}

const RE_AGENT_DESTINATION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RE_MODEL_DESTINATION = /^[^/\s]+\/[^/\s]+$/;
const RE_EXTERNAL_DESTINATION = /^[^/\s]+\/[^/\s]*$/;

type CatalogAgent = { name: string; model: string; mode: string };
type CatalogData = { models: string[]; agents: CatalogAgent[] };

type ModelCapability = {
  id?: unknown;
  model?: unknown;
  vision?: unknown;
  reasoning?: unknown;
  tools?: unknown;
  pricing?: unknown;
  efforts?: unknown;
  source?: unknown;
  inferred?: unknown;
};

type CapabilitiesState = {
  exists: boolean;
  corrupt: boolean;
  error: string | null;
  updatedAt: string;
  models: ModelCapability[];
};

const EMPTY_CATALOG: CatalogData = { models: [], agents: [] };
const EMPTY_CAPABILITIES: CapabilitiesState = {
  exists: false,
  corrupt: false,
  error: null,
  updatedAt: "",
  models: [],
};

/** Minimal frontmatter of an agent (same extraction as readFrontmatter in the core). */
function readAgentFrontmatter(content: string): { model: string; mode: string } {
  const rawValue = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = rawValue.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return { model: "", mode: "" };
  let model = "";
  let mode = "";
  for (const line of (m[1] ?? "").split("\n")) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = (kv[1] ?? "").toLowerCase();
    let value = (kv[2] ?? "").trim();
    if (!value) continue;
    value = value.replace(/^["']|["']$/g, "");
    if (key === "model") model = value;
    else if (key === "mode") mode = value;
  }
  return { model, mode };
}

/** Reads opencode.json/opencode.jsonc and agents/ (and agent/) from the config folder. */
async function readCatalogPanel(
  environmentId: EnvironmentId,
  configDir: string | null,
): Promise<{ data: CatalogData; error: string | null }> {
  const readCfg = (name: string): Promise<ReadResult> =>
    configDir === null
      ? readRelative(environmentId, `${CONFIG_RELATIVE}/${name}`)
      : readFromConfig(environmentId, configDir, name);
  let error: string | null = null;
  const models: string[] = [];
  let cfgRead: ReadResult | null = null;
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const r = await readCfg(name);
    if (r.ok && r.exists) {
      cfgRead = r;
      break;
    }
    if (!r.ok) error = r.error;
  }
  if (cfgRead !== null && cfgRead.ok && cfgRead.exists) {
    let rawValue = cfgRead.content.replace(/^\uFEFF/, "");
    let parsed = parseJson(rawValue);
    if (!parsed.ok) {
      rawValue = rawValue.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      parsed = parseJson(rawValue);
    }
    if (parsed.ok && isObject(parsed.value) && isObject(parsed.value.provider)) {
      for (const [prov, p] of Object.entries(parsed.value.provider)) {
        const ids = isObject(p) && isObject(p.models) ? Object.keys(p.models) : [];
        for (const id of ids) models.push(`${prov}/${id}`);
      }
      models.sort((a, b) => a.localeCompare(b));
    } else if (!parsed.ok) {
      error = parsed.error;
    }
  }

  const agents: CatalogAgent[] = [];
  if (configDir !== null) {
    for (const sub of ["agents", "agent"]) {
      // A folder that does not exist fails: move on to the next one.
      const files = await listConfigFiles(environmentId, configDir, sub);
      if (files === null) continue;
      const names = files
        .filter((f) => f.toLowerCase().endsWith(".md"))
        .sort((a, b) => a.localeCompare(b));
      for (const fileName of names) {
        const name = fileName.replace(/\.md$/i, "");
        if (agents.some((a) => a.name === name)) continue; // agents/ wins over agent/
        const md = await readFromConfig(environmentId, configDir, `${sub}/${fileName}`);
        const info = md.ok && md.exists ? readAgentFrontmatter(md.content) : { model: "", mode: "" };
        agents.push({ name, model: info.model, mode: info.mode });
      }
    }
  }
  return { data: { models, agents }, error };
}

/** Legacy Spanish destination prefixes -> canonical ones (agente: -> agent:, …). */
const LEGACY_DESTINATION_TYPES: Record<string, string> = { agente: "agent", modelo: "model", externo: "external" };

/** Normalizes a Plan B like normalizePlanB in the core (null if invalid). Writes the canonical
 *  agent:/model:/external: prefixes and reads the legacy agente:/modelo:/externo: ones. */
function normalizePlanBPanel(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  const m = v.match(/^(agent|model|external|agente|modelo|externo):(.+)$/i);
  if (m) {
    const rawType = (m[1] ?? "").toLowerCase();
    const type = LEGACY_DESTINATION_TYPES[rawType] ?? rawType;
    const rest = (m[2] ?? "").trim();
    if (type === "agent") return RE_AGENT_DESTINATION.test(rest) ? `agent:${rest}` : null;
    if (type === "external") return RE_EXTERNAL_DESTINATION.test(rest) ? `external:${rest}` : null;
    return RE_MODEL_DESTINATION.test(rest) ? `model:${rest}` : null;
  }
  return RE_AGENT_DESTINATION.test(v) ? `agent:${v}` : null;
}

function agentByNamePanel(catalog: CatalogData, name: string): CatalogAgent | null {
  const n = name.toLowerCase();
  return catalog.agents.find((a) => a.name.toLowerCase() === n) ?? null;
}

function abliteratedTwinPanel(model: string, models: string[]): string | null {
  const full = model.trim();
  if (!full || /-abliterated/i.test(full)) return null;
  const slashIdx = full.indexOf("/");
  const prov = slashIdx >= 0 ? full.slice(0, slashIdx) : "";
  const id = slashIdx >= 0 ? full.slice(slashIdx + 1) : full;
  if (!id) return null;
  const candidates: string[] = [];
  const fast = id.match(/^(.*)-fast$/i);
  if (fast) candidates.push(`${fast[1]}-abliterated-fast`);
  candidates.push(`${id}-abliterated`);
  const byLowercase = new Map(models.map((m) => [m.toLowerCase(), m]));
  for (const c of candidates) {
    const hit = byLowercase.get((prov ? `${prov}/${c}` : c).toLowerCase());
    if (hit) return hit;
  }
  return null;
}

function modelOfDestinationPanel(type: string, destination: string, catalog: CatalogData): string | null {
  let d = destination.trim();
  if (!d || d === "auto") return null;
  const prefix = d.match(/^(agent|model|external|agente|modelo|externo):/i);
  if (prefix) {
    const rawType = (prefix[1] ?? "").toLowerCase();
    const prefixType = LEGACY_DESTINATION_TYPES[rawType] ?? rawType;
    const rest = d.slice(prefix[0].length).trim();
    if (prefixType === "model" || prefixType === "external") return rest || null;
    d = rest;
  }
  if (type === "agent" || !d.includes("/")) {
    const ag = agentByNamePanel(catalog, d);
    return ag && ag.model ? ag.model : null;
  }
  return d;
}

/** Effective Plan B of a rule: explicit or the destination's abliterated twin. */
function planBOfPanel(
  type: string,
  destination: string,
  fallback: string,
  catalog: CatalogData,
): { value: string; origin: "explicit" | "auto" | "none" } {
  const written = fallback.trim();
  if (written) return { value: normalizePlanBPanel(written) ?? written, origin: "explicit" };
  const model = modelOfDestinationPanel(type, destination, catalog);
  if (model) {
    const twin = abliteratedTwinPanel(model, catalog.models);
    if (twin) return { value: `model:${twin}`, origin: "auto" };
  }
  return { value: "", origin: "none" };
}

/** New rule id (r-<6 hex>), like newRuleId in the core. */
function newRuleId(used: Set<string>): string {
  for (let i = 0; i < 1000; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(3));
    const id = `r-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    if (!used.has(id)) return id;
  }
  return `r-${Date.now().toString(16)}`;
}

type RuleEditor = {
  id: string;
  model: string;
  type: "agent" | "model" | "external";
  destination: string;
  context: "brief" | "full";
  fallback: string;
  note: string;
  enabled: boolean;
  /** «Other (type by hand)» chosen in «Delegate to»: the shape and the free field are shown. */
  manual?: boolean;
  /** «Other» chosen in the conversation's model: the free field is shown. */
  manualModel?: boolean;
  /** Plan B set by the panel itself (when choosing another provider); "" if it is the user's. */
  autoFallback?: string;
};

/** Value of «Other (type by hand)» in the rule editor's dropdowns. */
const OTHER_PANEL = "__other__";

/** Readable names of T3 Code's providerInstanceId values. */
const PROVIDER_NAMES: Record<string, string> = {
  claudeagent: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini",
  cursor: "Cursor",
  opencode: "OpenCode",
};

function providerName(id: string): string {
  return PROVIDER_NAMES[id.trim().toLowerCase()] ?? id.trim();
}

/** Model of a T3 provider, as T3 itself reports it (same criterion as t3Models() in lib/delegations-core.mjs). */
type T3Model = { provider: string; driver: string; model: string; label: string; legacy: boolean };

function t3ModelsPanel(providers: ReadonlyArray<unknown>): T3Model[] {
  const list: T3Model[] = [];
  for (const p of providers) {
    if (!isObject(p) || p.enabled !== true || p.installed !== true) continue;
    const provider = text(p.instanceId);
    const driver = text(p.driver) || provider;
    if (!provider) continue;
    for (const m of Array.isArray(p.models) ? p.models : []) {
      const model = isObject(m) ? text(m.slug) : "";
      if (model) list.push({ provider, driver, model, label: text(m.name) || model, legacy: m.isLegacy === true });
    }
  }
  return list;
}

/** Same validation as reviewNewRule in the core, with messages in the panel's language. */
function validateRulePanel(rule: RuleEditor, t: (key: string) => string): string[] {
  const problems: string[] = [];
  const model = rule.model.trim();
  const destination = rule.destination.trim();
  if (!model) problems.push(t("problemModelMissing"));
  else if (/\s/.test(model)) problems.push(t("problemModelSpaces"));
  if (!destination) problems.push(t("problemDestinationMissing"));
  else if (rule.type === "agent" && !RE_AGENT_DESTINATION.test(destination)) problems.push(t("problemDestinationAgent"));
  else if (rule.type === "model" && !RE_MODEL_DESTINATION.test(destination)) problems.push(t("problemDestinationModel"));
  else if (rule.type === "external" && !RE_EXTERNAL_DESTINATION.test(destination)) problems.push(t("problemDestinationExternal"));
  if (rule.fallback.trim() && !normalizePlanBPanel(rule.fallback)) problems.push(t("problemPlanB"));
  return problems;
}

/** i18n label of the rule type (same labels as the web and the core). */
function ruleTypeKey(type: string): string {
  if (type === "model") return "changeModelOnly";
  if (type === "external") return "goToProvider";
  return "useProfile";
}

/** Readable price text (same logic as capabilityPrice in the web). */
function capabilitiesPricePanel(p: unknown, t: (key: string) => string): string {
  if (!isObject(p)) return t("noData");
  const n = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "" || !Number.isFinite(Number(v))) return null;
    return Number(v);
  };
  const pick = (...vals: unknown[]): number | null => {
    for (const v of vals) {
      const x = n(v);
      if (x !== null) return x;
    }
    return null;
  };
  const entry = pick(p.inputPerM, p.input_per_m, p.input);
  const output = pick(p.outputPerM, p.output_per_m, p.output);
  const cache = pick(p.cachedInputPerM, p.cached_input_per_m, isObject(p.cache) ? p.cache.read : undefined);
  const currencyCode = typeof p.currency === "string" && p.currency ? p.currency : "USD";
  const parts: string[] = [];
  if (entry !== null) parts.push(`${t("input")} ${entry}/${currencyCode} ${t("perM")}`);
  if (output !== null) parts.push(`${t("output")} ${output}/${currencyCode} ${t("perM")}`);
  if (cache !== null) parts.push(`${t("cache")} ${cache}/${currencyCode} ${t("perM")}`);
  return parts.length ? parts.join(" · ") : t("noData");
}

/** Same validation as reviewDestination() in lib/context.mjs (auto|agent|model|external; the
 *  legacy agente/modelo/externo prefixes are accepted too), with messages in the panel's language. */
function validateSessionDestination(value: string, t: (key: string) => string): string[] {
  const d = value.trim();
  if (!d) return [t("destinationEmpty")];
  if (d.toLowerCase() === "auto") return [];
  const invalid = [fill(t("destinationInvalid"), { value: d })];
  const i = d.indexOf(":");
  if (i <= 0) return invalid;
  const rawType = d.slice(0, i).toLowerCase();
  const type = LEGACY_DESTINATION_TYPES[rawType] ?? rawType;
  const rest = d.slice(i + 1).trim();
  if (!rest) return [fill(t("destinationMissingRest"), { value: d, type: rawType })];
  if (type === "agent" && !RE_AGENT_DESTINATION.test(rest)) return invalid;
  if (type === "model" && !RE_MODEL_DESTINATION.test(rest)) return invalid;
  if (type === "external" && !RE_EXTERNAL_DESTINATION.test(rest)) return invalid;
  if (!["agent", "model", "external"].includes(type)) return invalid;
  return [];
}

/**
 * Plan and destination key of a T3 thread (same criterion as planKeyForThread in
 * lib/threads.mjs, without SQLite):
 *   * OpenCode thread with a session → its `ses_…` (carried by the OpenCode plugin);
 *   * any other provider (Claude, Antigravity, Pi…) → `t3:<threadId>` (carried by the
 *     T3 watcher of the interface server, lib/plan-t3.mjs).
 */
function sessionIdOfThread(
  thread:
    | { activeProviderThreadId?: unknown; id?: unknown; providerInstanceId?: unknown; modelSelection?: unknown }
    | null
    | undefined,
): string {
  if (!thread) return "";
  let sess = "";
  const candidates = [thread.activeProviderThreadId];
  try {
    candidates.push(JSON.stringify(thread));
  } catch {
    // without JSON: falls back to activeProviderThreadId
  }
  for (const value of candidates) {
    const rawValue = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
    const m = rawValue.match(/ses_[A-Za-z0-9]+/);
    if (m) {
      sess = m[0];
      break;
    }
  }
  const selection = thread.modelSelection as { instanceId?: unknown } | null | undefined;
  const provider = text(thread.providerInstanceId) || text(selection?.instanceId);
  if (sess && (!provider || /^opencode/i.test(provider))) return sess;
  const id = text(thread.id);
  return id ? `t3:${id}` : sess;
}

/** New 32-hex token for delegations-ui.json (renderer's crypto, no server). */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------ panel state

type Phase = "loading" | "ready" | "offline";

type Notice = { type: "ok" | "error"; text: string };

/** Panel tabs (like the web interface: one active section, no endless column). */
type TabId =
  | "rules"
  | "settings"
  | "catalog"
  | "destinations"
  | "capabilities"
  | "conversations"
  | "plans"
  | "web"
  | "t3"
  | "writing";

const TABS: Array<{ id: TabId; key: string }> = [
  { id: "rules", key: "tabRules" },
  { id: "settings", key: "tabSettings" },
  { id: "catalog", key: "tabCatalog" },
  { id: "destinations", key: "tabDestinations" },
  { id: "capabilities", key: "tabCapabilities" },
  { id: "conversations", key: "tabConversations" },
  { id: "plans", key: "tabPlans" },
  { id: "web", key: "tabWeb" },
  { id: "t3", key: "tabT3" },
  { id: "writing", key: "tabWriting" },
];

type State = {
  loadPhase: Phase;
  /** Absolute path of the config folder (null: could not be discovered). */
  configDir: string | null;
  ruleError: string | null;
  rulesDoc: RulesDoc | null;
  settingsError: string | null;
  rawSettings: Record<string, unknown> | null;
  destinationsError: string | null;
  destinations: { local: LocalDestination[]; external: ExternalDestination[]; updatedAt: string; exists: boolean } | null;
  /** Catalog of models and agents (opencode.json + agents/). */
  catalog: CatalogData;
  catalogError: string | null;
  /** capabilities.json (read-only + local refresh). */
  capabilities: CapabilitiesState;
  /** tools-catalog.json: read/parse error, or null if there is no usable catalog. */
  toolsError: string | null;
  /** Short names from the catalog (empty/null: manual mode of allowed). */
  shortTools: string[] | null;
  uiError: string | null;
  uiState: LegacyUiState | null;
  uiExists: boolean;
  plans: Plan[];
  /** session-context.json -> sessions (destination per conversation and plan in the index). */
  sessionContexts: Record<string, unknown>;
};

const INITIAL_STATE: State = {
  loadPhase: "loading",
  configDir: null,
  ruleError: null,
  rulesDoc: null,
  settingsError: null,
  rawSettings: null,
  destinationsError: null,
  destinations: null,
  catalog: EMPTY_CATALOG,
  catalogError: null,
  capabilities: EMPTY_CAPABILITIES,
  toolsError: null,
  shortTools: null,
  uiError: null,
  uiState: null,
  uiExists: false,
  plans: [],
  sessionContexts: {},
};

/** Row of the pairs editor (model without provider -> subagent). */
type PairRow = { model: string; agent: string };

// ------------------------------------------------------------------ subcomponents

function Section(props: { title: ReactNode; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-b border-border px-4 py-3 last:border-b-0">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-sm font-semibold text-foreground">{props.title}</h3>
        {props.description ? (
          <p className="text-xs text-muted-foreground">{props.description}</p>
        ) : null}
      </div>
      {props.children}
    </section>
  );
}

function Label(props: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
      {props.children}
    </span>
  );
}

function Note(props: { children: ReactNode }) {
  return <p className="px-1 py-2 text-xs text-muted-foreground">{props.children}</p>;
}

function ToggleSwitch(props: {
  label: ReactNode;
  value: boolean;
  isDisabled?: boolean;
  help?: ReactNode;
  onSettingChange: (value: boolean) => void;
}) {
  return (
    <div className="flex flex-col py-1">
      <label className="flex items-center justify-between gap-3">
        <span className="text-xs text-foreground">{props.label}</span>
        <Switch
          size="sm"
          checked={props.value}
          disabled={props.isDisabled}
          onCheckedChange={(checked: boolean) => props.onSettingChange(checked)}
        />
      </label>
      {props.help ? <p className="text-[11px] text-muted-foreground">{props.help}</p> : null}
    </div>
  );
}

/** Native T3 dropdown (same component as the rest of the app). */
function Dropdown(props: {
  value: string;
  options: Array<{ value: string; label: string }>;
  onSettingChange: (value: string) => void;
  isDisabled?: boolean;
  ariaLabel?: string;
  className?: string;
  size?: "xs" | "sm" | "compact" | "default" | "lg";
}) {
  const current = props.options.find((o) => o.value === props.value);
  return (
    <Select
      value={props.value}
      disabled={props.isDisabled}
      onValueChange={(value: unknown) => {
        if (typeof value === "string") props.onSettingChange(value);
      }}
    >
      <SelectTrigger
        size={props.size ?? "xs"}
        className={props.className ?? "w-40"}
        aria-label={props.ariaLabel}
      >
        <SelectValue>{current ? current.label : props.value}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {props.options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

// ------------------------------------------------------------------ panel

export function DelegationsPanel() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  // Version of the T3 server this panel was compiled against (APP_VERSION): if T3
  // updated, the panel is still the one from the previous version and should be rebuilt.
  const serverConfigs = useServerConfigs();
  const serverAppVersion = environmentId
    ? text(
        (serverConfigs.get(environmentId) as { environment?: { serverVersion?: unknown } } | undefined)?.environment
          ?.serverVersion,
      )
    : "";
  const t3Updated = serverAppVersion !== "" && APP_VERSION !== "0.0.0" && serverAppVersion !== APP_VERSION;
  // Live: a provider installed or enabled in T3 shows up without refreshing anything.
  const t3Models = t3ModelsPanel(useAtomValue(primaryServerProvidersAtom));
  const environment = useEnvironment(environmentId);
  const hasSnapshot = useEnvironmentShellHasSnapshot(environmentId);
  const connected = environment?.connection.phase === "connected";

  // ------------------------------------------------------------- own language

  // T3's active locale (I18nProvider -> GTProvider): «es…» -> Spanish; any other -> English.
  const activeLocale = useLocale();
  const language: PanelLanguage = pickLanguage(typeof activeLocale === "string" ? activeLocale : "");
  const t = useCallback((key: string) => panelText(language, key), [language]);

  const [status, setStatus] = useState<State>(INITIAL_STATE);
  // Active tab (only that section is rendered).
  const [tab, setTab] = useState<TabId>("rules");
  // Settings draft pending save (null: no changes).
  const [settingsDraft, setSettingsDraft] = useState<Record<string, unknown> | null>(null);
  // Rows of the pairs editor (null: no changes, the file's resolved ones are drawn).
  const [pairRows, setPairRows] = useState<PairRow[] | null>(null);
  // Plan being edited (null: none) and plans with the detail expanded.
  const [planDraft, setPlanDraft] = useState<PlanDraft | null>(null);
  const [openPlans, setOpenPlans] = useState<Record<string, boolean>>({});
  // Finished/cancelled plans stay hidden in the Plans tab unless requested.
  const [showClosedPlans, setShowClosedPlans] = useState(false);
  // Text inputs of the two chip editors (respectedAgents and allowed).
  const [newRespect, setNewRespect] = useState("");
  const [newAllowed, setNewAllowed] = useState("");
  const [showToken, setShowToken] = useState(false);
  // «T3 panel» tab: native panel files and inline confirmation of the rebuild.
  const [nativePanel, setNativePanel] = useState<NativeT3State>(EMPTY_NATIVE_T3);
  const [confirmingRebuild, setConfirmingRebuild] = useState(false);
  // «Web interface» tab: port being edited (null: not editing) and whether the interface responds.
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [uiAlive, setUiAlive] = useState<"checking" | "yes" | "no" | null>(null);
  const [uiProbe, setUiProbe] = useState(0);
  // Refuseless key («Settings» tab): what is being typed, whether there is one saved and how saving it goes.
  const [keyDraft, setKeyDraft] = useState("");
  const [keyStored, setKeyStored] = useState<boolean | null>(null);
  const [keyAsked, setKeyAsked] = useState<string | null>(null);
  const [keyOutcome, setKeyOutcome] = useState<KeyOutcome | null>(null);
  // Restart of T3 Code after changing the key: question, in progress, or it did not work.
  const [restartStep, setRestartStep] = useState<"ask" | "running" | "failed" | null>(null);
  // Initial setup: shown in every tab while there is no key; «Not now» hides it until the panel is opened again.
  const [setupStep, setSetupStep] = useState<"provider" | "key" | "later">("provider");
  const [setupProvider, setSetupProvider] = useState(SETUP_PROVIDERS[0]?.value ?? "");
  const [confirmingRegistration, setConfirmingRegistration] = useState(false);
  // «New rule» pressed without write access: the permission is asked right there.
  const [askingWritingForRule, setAskingWritingForRule] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  // Rule editor (inline modal): null = closed.
  const [editingRule, setEditingRule] = useState<RuleEditor | null>(null);
  const [ruleErrors, setRuleErrors] = useState<string[]>([]);
  const [deleteRuleId, setDeleteRuleId] = useState<string | null>(null);
  // State of the Conversations tab.
  const [convProject, setConvProject] = useState("");
  // Conversations whose plan is already finished/cancelled stay hidden unless requested.
  const [convShowClosed, setConvShowClosed] = useState(false);
  const [convThreadId, setConvThreadId] = useState("");
  const [convBranchId, setConvBranchId] = useState("");
  const [convDestination, setConvDestination] = useState("auto");
  const [convNote, setConvNote] = useState("");
  const t3Projects = useProjects();
  const shellsT3 = useVisibleThreadShells(true);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const write = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  // ------------------------------------------------------------- loading

  const load = useCallback(async () => {
    if (environmentId === null) return; // the catalog does not resolve the local environment yet
    const snapshot = readEnvironment(environmentId);
    if (snapshot === null) return; // no presentation yet: retried when the state changes
    if (snapshot.connection.phase !== "connected") {
      setStatus((prior) => ({ ...prior, loadPhase: "offline" }));
      return;
    }
    setStatus((prior) => ({ ...prior, loadPhase: "loading" }));
    setNotice(null);
    setShowToken(false);
    setConfirmingRegistration(false);

    // 1) Absolute path of the config folder (needed to write and for plans).
    const configDir = await discoverConfigDir(environmentId);

    // 2) Files: with absolute cwd if known; otherwise "~/..." paths (equally reliable reading).
    const readCfg = (name: string): Promise<ReadResult> =>
      configDir === null
        ? readRelative(environmentId, `${CONFIG_RELATIVE}/${name}`)
        : readFromConfig(environmentId, configDir, name);

    const [rules, settings, destinations, tools, ui, context, capabilities] = await Promise.all([
      readCfg("delegations.json"),
      readCfg("abliterated-optimizer.json"),
      readCfg("destinations.json"),
      readCfg("tools-catalog.json"),
      readCfg("delegations-ui.json"),
      readCfg("session-context.json"),
      readCfg("capabilities.json"),
    ]);
    const catalogRead = await readCatalogPanel(environmentId, configDir);

    // Per-session index (session-context.json): plan state, tasks and the conversation's
    // destination. It is the plugin's primary source; if missing or corrupt, carry on
    // with whatever plan.json and the .md files say.
    let sessionContexts: Record<string, unknown> = {};
    if (context.ok && context.exists) {
      const parsedCtx = parseOwnJson(context.content);
      if (parsedCtx.ok && isObject(parsedCtx.value) && isObject(parsedCtx.value.sessions)) {
        sessionContexts = parsedCtx.value.sessions as Record<string, unknown>;
      }
    }

    // 3) Plans: only with the folder known.
    let plans: Plan[] = [];
    if (configDir !== null) {
      const list = await listPlans(environmentId, configDir);
      if (list.ok) {
        const readResults = await Promise.all(
          list.names.map(async (name): Promise<Plan | null> => {
            const fileName = await readFromConfig(environmentId, configDir, `plans/${name}/plan.json`);
            if (!fileName.ok || !fileName.exists) return null;
            const parsed = parseOwnJson(fileName.content);
            if (!parsed.ok) return null;
            const value = parsed.value as Plan;
            if (!value || typeof value !== "object") return null;
            // The plan folder is kept separate: `session` keeps the full id (index key).
            const plan: Plan = { ...value, folder: name };
            const planSessionId = text(value.session) || `ses_${name}`;
            const entry = isObject(sessionContexts[planSessionId])
              ? (sessionContexts[planSessionId] as Record<string, unknown>)
              : {};
            // Union of manifest + index (same criterion as readPlan in lib/plans.mjs): the
            // index may bring new tasks or a different .md; if that .md exists, it wins.
            const byId = new Map<string, PlanTask>();
            for (const [i, task] of (Array.isArray(plan.tasks) ? (plan.tasks as PlanTask[]) : []).entries()) {
              const id = text(task.id) || `__m${i + 1}`;
              byId.set(id, { ...task, id });
            }
            for (const [i, task] of (Array.isArray(entry.plan) ? (entry.plan as PlanTask[]) : []).entries()) {
              const id = text(task.id) || `__i${i + 1}`;
              const previous = byId.get(id);
              if (!previous) {
                byId.set(id, { ...task, id });
                continue;
              }
              const file = text(task.file);
              if (file && file !== text(previous.file)) {
                const mdIndex = await readFromConfig(environmentId, configDir, file);
                if (mdIndex.ok && mdIndex.exists) {
                  byId.set(id, {
                    ...previous,
                    ...task,
                    id,
                    file,
                    title: text(task.title) || text(previous.title),
                    status: text(task.status) || text(previous.status),
                    destination: text(task.destination) || text(previous.destination),
                    fallback: task.fallback !== undefined ? task.fallback : previous.fallback,
                    order: Number(task.order) || previous.order,
                  });
                }
              }
            }
            const tasks = [...byId.values()];
            // The .md files win over plan.json (like readPlan in the core): the instructions
            // (body) and the hand-edited title/destination/status come from them.
            const withPrompt = await Promise.all(
              tasks.map(async (task): Promise<PlanTask> => {
                const file = text(task.file);
                if (!file) return task;
                const md = await readFromConfig(environmentId, configDir, file);
                if (!md.ok || !md.exists) return task;
                const wasRead = readMd(md.content);
                return {
                  ...task,
                  title: text(wasRead.fields.title) || text(task.title),
                  destination: text(wasRead.fields.destination) || text(task.destination),
                  fallback: wasRead.fields.fallback !== undefined ? wasRead.fields.fallback : task.fallback,
                  status: text(wasRead.fields.status) || text(task.status),
                  order: Number(wasRead.fields.order) || task.order,
                  // Parallel path: who runs the task (the .md is the source of truth).
                  childSession: text(wasRead.fields.childSession) || text(task.childSession),
                  viaChild: wasRead.fields.viaChild !== undefined ? wasRead.fields.viaChild === "true" : task.viaChild === true,
                  prompt: wasRead.body,
                };
              }),
            );
            withPrompt.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
            // Status: the index wins; if it has no valid one, the manifest; and with neither,
            // confirmed (same criterion as readPlan in lib/plans.mjs).
            const indexStatus = text(entry.planStatus);
            const manifestStatus = text(plan.status);
            const effectiveStatus = PANEL_PLAN_STATUSES.has(normalizePlanStatus(indexStatus))
              ? normalizePlanStatus(indexStatus)
              : PANEL_PLAN_STATUSES.has(normalizePlanStatus(manifestStatus))
                ? normalizePlanStatus(manifestStatus)
                : "confirmed";
            // .md files in the folder that no task references (e.g. removed tasks: T3's RPC
            // does not allow deleting files). They are listed as orphans.
            const orphans = await listOrphanMd(
              environmentId,
              configDir,
              name,
              new Set(withPrompt.map((t) => text(t.file)).filter((a) => a.length > 0)),
            );
            return { ...plan, status: effectiveStatus, tasks: withPrompt, orphans };
          }),
        );
        plans = sortPlans(readResults.filter((p): p is Plan => p !== null));
      }
      // Without a «plans» folder (no plans yet) it is not an error worth alarming about: it stays [].
    }

    if (!mounted.current) return;

    // Rules.
    let ruleError: string | null = null;
    let rulesDoc: RulesDoc | null = null;
    if (!rules.ok) ruleError = rules.error;
    else if (rules.exists) {
      const parsed = parseJson(rules.content);
      if (!parsed.ok) ruleError = parsed.error;
      else {
        const value = parsed.value as RulesDoc;
        if (!value || typeof value !== "object" || !Array.isArray(value.rules)) {
          ruleError = t("noRulesList");
        } else rulesDoc = value;
      }
    } else rulesDoc = { version: 1, rules: [] };

    // Settings.
    let settingsError: string | null = null;
    let rawSettings: Record<string, unknown> | null = null;
    if (!settings.ok) settingsError = settings.error;
    else {
      const parsed = settings.exists ? parseJson(settings.content) : { ok: true as const, value: {} };
      if (!parsed.ok) settingsError = parsed.error;
      else if (parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
        rawSettings = migrateLegacySettingsKeys(parsed.value as Record<string, unknown>);
      } else settingsError = t("notJsonObject");
    }

    // Destinations (read-only).
    let destinationsError: string | null = null;
    let destinationsData: State["destinations"] = null;
    if (!destinations.ok) destinationsError = destinations.error;
    else if (destinations.exists) {
      const parsed = parseOwnJson(destinations.content);
      if (!parsed.ok) destinationsError = parsed.error;
      else {
        const value = parsed.value as { local?: unknown; external?: unknown; updatedAt?: unknown };
        destinationsData = {
          local: Array.isArray(value?.local) ? (value.local as LocalDestination[]) : [],
          external: Array.isArray(value?.external) ? (value.external as ExternalDestination[]) : [],
          updatedAt: text(value?.updatedAt),
          exists: true,
        };
      }
    }

    // Model capabilities (read-only; the local refresh is done on demand).
    let capData: CapabilitiesState = { ...EMPTY_CAPABILITIES };
    if (!capabilities.ok) capData = { ...EMPTY_CAPABILITIES, exists: true, error: capabilities.error };
    else if (capabilities.exists) {
      const parsed = parseOwnJson(capabilities.content);
      if (!parsed.ok) {
        capData = { ...EMPTY_CAPABILITIES, exists: true, corrupt: true, error: parsed.error };
      } else if (!isObject(parsed.value)) {
        capData = {
          ...EMPTY_CAPABILITIES,
          exists: true,
          corrupt: true,
          error: t("notJsonObject"),
        };
      } else {
        const doc = parsed.value;
        const models = isObject(doc.models)
          ? (Object.values(doc.models) as ModelCapability[]).sort((a, b) =>
              text(a?.id ?? a?.model).localeCompare(text(b?.id ?? b?.model)),
            )
          : [];
        capData = {
          exists: true,
          corrupt: false,
          error: null,
          updatedAt: text(doc.updatedAt),
          models,
        };
      }
    }

    // Tools catalog (read-only): written by the plugin when it loads in OpenCode. If the
    // file is missing, empty or corrupt it is not an error that prevents working: the panel falls back to manual mode.
    let toolsError: string | null = null;
    let shortTools: string[] | null = null;
    if (!tools.ok) toolsError = tools.error;
    else if (tools.exists) {
      const parsed = parseOwnJson(tools.content);
      if (!parsed.ok) toolsError = parsed.error;
      else {
        const value = parsed.value as { tools?: unknown };
        if (!isObject(value) || !Array.isArray(value.tools)) {
          toolsError = t("noToolsList");
        } else {
          const shortNames = new Set<string>();
          for (const entry of value.tools) {
            if (!isObject(entry)) continue;
            const short = text(entry.short) || shortToolNamePanel(entry.name);
            if (short) shortNames.add(short);
          }
          shortTools = shortNames.size > 0 ? [...shortNames] : null;
        }
      }
    }

    // Legacy web interface state.
    let uiError: string | null = null;
    let uiState: LegacyUiState | null = null;
    let uiExists = false;
    if (!ui.ok) uiError = ui.error;
    else if (ui.exists) {
      uiExists = true;
      const parsed = parseOwnJson(ui.content);
      if (!parsed.ok) uiError = parsed.error;
      else if (parsed.value && typeof parsed.value === "object") {
        uiState = parsed.value as LegacyUiState;
      } else uiError = t("notJsonObject");
    }

    setStatus((prior) => ({
      ...prior,
      loadPhase: "ready",
      configDir,
      ruleError,
      rulesDoc,
      settingsError,
      rawSettings,
      destinationsError,
      destinations: destinationsData,
      catalog: catalogRead.data,
      catalogError: catalogRead.error,
      capabilities: capData,
      toolsError,
      shortTools,
      uiError,
      uiState,
      uiExists,
      plans,
      sessionContexts,
    }));
    setSettingsDraft(null);
    setPairRows(null);
    setPlanDraft(null);
    setNewRespect("");
    setNewAllowed("");
    setEditingRule(null);
    setRuleErrors([]);
    setDeleteRuleId(null);
  }, [environmentId, connected, hasSnapshot, t]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the delegation config on mount and when the connection state changes
  useEffect(() => {
    void load();
  }, [load]);

  // ------------------------------------------------------------- writes

  const registered =
    status.configDir !== null &&
    environmentId !== null &&
    hasSnapshot &&
    findProjectByPath(
      readProjects().filter((p) => p.environmentId === environmentId),
      status.configDir,
    ) !== undefined;

  /** Writes a file in the config folder; on failure it explains and returns false. */
  const writeFile = useCallback(
    async (name: string, content: string): Promise<boolean> => {
      if (environmentId === null || status.configDir === null) {
        setNotice({ type: "error", text: t("configFolderNotFound") });
        return false;
      }
      setBusy(true);
      const result = await write({
        environmentId,
        input: { cwd: status.configDir, relativePath: name, contents: content },
      });
      setBusy(false);
      if (!mounted.current) return false;
      if (result._tag === "Success") {
        setNotice({ type: "ok", text: `${name}: ${t("saved")}` });
        return true;
      }
      const message = errorMessageOf(squashAtomCommandFailure(result));
      setNotice({
        type: "error",
        text: /outside root|unknown workspace/i.test(message) ? t("writeOnlyInProjects") : message,
      });
      return false;
    },
    [environmentId, status.configDir, write, t],
  );

  /** Copies the current content to `<name>.bak-<stamp>` before overwriting (like the core). */
  const writeWithBackup = useCallback(
    async (name: string, content: string): Promise<boolean> => {
      if (environmentId !== null && status.configDir !== null) {
        const prior = await readFromConfig(environmentId, status.configDir, name);
        if (prior.ok && prior.exists && prior.content !== content) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          await writeFile(`${name}.bak-${stamp}`, prior.content);
        }
      }
      return writeFile(name, content);
    },
    [environmentId, status.configDir, writeFile],
  );

  // ------------------------------------------------- T3 threads (Conversations tab)

  const localProjects = t3Projects.filter((p) => p.environmentId === environmentId);
  const localThreads = shellsT3.filter(
    (h) => h.environmentId === environmentId && (h.archivedAt ?? null) === null,
  );
  const visibleThreads = convProject
    ? localThreads.filter((h) => String(h.projectId) === convProject)
    : localThreads;
  const planOfThread = (h: (typeof localThreads)[number]): Plan | null => {
    const sess = sessionIdOfThread(h);
    return sess
      ? status.plans.find((p) => text(p.session) === sess || text(p.folder) === sess) ?? null
      : null;
  };
  const closedThreads = visibleThreads.filter(
    (h) =>
      !(h.lineage as { parentThreadId?: unknown } | null | undefined)?.parentThreadId && isPlanClosed(planOfThread(h)),
  );
  const rootThreads = visibleThreads
    .filter((h) => !(h.lineage as { parentThreadId?: unknown } | null | undefined)?.parentThreadId)
    .filter((h) => convShowClosed || !isPlanClosed(planOfThread(h)))
    .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  const selectedThread = localThreads.find((h) => String(h.id) === convThreadId) ?? null;
  const selectedBranches = selectedThread
    ? localThreads.filter((h) => {
        let current: (typeof localThreads)[number] | undefined = h;
        for (let i = 0; i < 20 && current; i++) {
          if (String(current.id) === String(selectedThread.id)) return true;
          const parentThread: unknown = (current.lineage as { parentThreadId?: unknown } | null | undefined)?.parentThreadId;
          if (!parentThread) return false;
          current = localThreads.find((x) => String(x.id) === String(parentThread));
        }
        return false;
      })
    : [];
  const branchThread =
    selectedBranches.find((h) => String(h.id) === (convBranchId || convThreadId)) ?? selectedThread;
  const convSessionId = sessionIdOfThread(branchThread);
  const convContext = convSessionId && isObject(status.sessionContexts[convSessionId])
    ? (status.sessionContexts[convSessionId] as Record<string, unknown>)
    : {};
  const convPlan = convSessionId
    ? status.plans.find((p) => text(p.session) === convSessionId || text(p.folder) === convSessionId) ?? null
    : null;
  const convPlanStatus = convPlan ? text(convPlan.status) || "draft" : "";

  useEffect(() => {
    if (!selectedThread) return;
    if (!convBranchId || !selectedBranches.some((h) => String(h.id) === convBranchId)) {
      setConvBranchId(String(selectedThread.id));
    }
  }, [selectedThread, convBranchId, selectedBranches]);

  useEffect(() => {
    setConvDestination(text(convContext.destination) || "auto");
    setConvNote(text(convContext.note));
  }, [convSessionId, text(convContext.destination), text(convContext.note)]);

  const toggleRule = useCallback(
    async (index: number) => {
      const doc = status.rulesDoc;
      if (doc === null || !Array.isArray(doc.rules) || status.ruleError !== null) return;
      const rules = doc.rules as Rule[];
      const rule = rules[index];
      if (!rule || typeof rule !== "object") return;
      const nowEnabled = !isBoolean(rule.enabled);
      const newRules = rules.map((r, i) => (i === index ? { ...r, enabled: nowEnabled } : r));
      const newDoc = { ...doc, rules: newRules };
      // Optimistic: drawn first and reverted if the server rejects the write.
      setStatus((prior) => ({ ...prior, rulesDoc: newDoc }));
      const succeeded = await writeFile(
        "delegations.json",
        `${JSON.stringify(newDoc, null, 2)}\n`,
      );
      if (!succeeded && mounted.current) setStatus((prior) => ({ ...prior, rulesDoc: doc }));
    },
    [status.rulesDoc, status.ruleError, writeFile],
  );

  // ------------------------------------------------- editors: rules (create/edit/delete)

  const openNewRule = useCallback(() => {
    setRuleErrors([]);
    setEditingRule({
      id: "",
      model: "",
      type: "agent",
      destination: "",
      context: "brief",
      fallback: "",
      note: "",
      enabled: true,
    });
  }, []);

  const openEditRule = useCallback((rule: Rule) => {
    setRuleErrors([]);
    const type = text(rule.type).toLowerCase();
    setEditingRule({
      id: text(rule.id),
      model: text(rule.model),
      type: type === "model" || type === "external" ? type : "agent",
      destination: text(rule.destination),
      context: isFullContext(rule.context) ? "full" : "brief",
      fallback: text((rule as { fallback?: unknown }).fallback) || text((rule as { fallback?: unknown }).fallback),
      note: text((rule as { note?: unknown }).note),
      enabled: rule.enabled !== false,
    });
  }, []);

  const saveRulePanel = useCallback(async () => {
    if (editingRule === null) return;
    const problems = validateRulePanel(editingRule, t);
    if (problems.length) {
      setRuleErrors(problems);
      return;
    }
    const doc = status.rulesDoc;
    if (doc === null || !Array.isArray(doc.rules) || status.ruleError !== null) return;
    const rules = doc.rules as Rule[];
    const model = editingRule.model.trim();
    const type = editingRule.type;
    const destination = editingRule.destination.trim();
    const idx = editingRule.id
      ? rules.findIndex((r) => text(r?.id) === editingRule.id)
      : -1;
    const other = rules.find(
      (r, i) =>
        i !== idx &&
        text(r?.model).toLowerCase() === model.toLowerCase() &&
        text(r?.type).toLowerCase() === type,
    );
    if (other) {
      setRuleErrors([`${t("duplicateRule")} (${text(other.id)})`]);
      return;
    }
    const used = new Set(rules.map((r) => text(r?.id)));
    const newRule: Record<string, unknown> = {
      id: editingRule.id || newRuleId(used),
      model,
      type,
      destination,
    };
    if (type === "external") newRule.context = editingRule.context;
    const fallback = editingRule.fallback.trim();
    if (fallback) newRule.fallback = normalizePlanBPanel(fallback) ?? fallback;
    newRule.enabled = editingRule.enabled;
    const note = editingRule.note.trim();
    if (note) newRule.note = note;
    const newRules = idx >= 0
      ? rules.map((r, i) => (i === idx ? newRule : r))
      : [...rules, newRule];
    const newDoc = { ...doc, rules: newRules };
    const succeeded = await writeWithBackup("delegations.json", `${JSON.stringify(newDoc, null, 2)}\n`);
    if (!succeeded) return;
    setEditingRule(null);
    setRuleErrors([]);
    await load();
    if (mounted.current) {
      const base = idx >= 0 ? t("ruleUpdated") : t("ruleCreated");
      setNotice({
        type: "ok",
        text: editingRule.enabled
          ? `${base} ${t("appliesNextDelegation")}`
          : `${base} ${t("ruleOffNotice")}`,
      });
    }
  }, [editingRule, status.rulesDoc, status.ruleError, writeWithBackup, load, t]);

  const deleteRulePanel = useCallback(
    async (id: string) => {
      const doc = status.rulesDoc;
      if (doc === null || !Array.isArray(doc.rules) || status.ruleError !== null) return;
      if (deleteRuleId !== id) {
        setDeleteRuleId(id);
        return;
      }
      const rules = (doc.rules as Rule[]).filter((r) => text(r?.id) !== id);
      const newDoc = { ...doc, rules };
      setDeleteRuleId(null);
      const succeeded = await writeWithBackup("delegations.json", `${JSON.stringify(newDoc, null, 2)}\n`);
      if (!succeeded) return;
      await load();
      if (mounted.current) setNotice({ type: "ok", text: `${t("ruleDeleted")} (${id})` });
    },
    [status.rulesDoc, status.ruleError, deleteRuleId, writeWithBackup, load, t],
  );

  const checkRules = useCallback(() => {
    const rules = Array.isArray(status.rulesDoc?.rules) ? (status.rulesDoc?.rules as Rule[]) : [];
    const problems: string[] = [];
    const warnings: string[] = [];
    const seen = new Set<string>();
    for (const r of rules) {
      const rawType = text(r.type).toLowerCase();
      const type = rawType === "model" || rawType === "external" ? rawType : "agent";
      const editor: RuleEditor = {
        id: text(r.id),
        model: text(r.model),
        type,
        destination: text(r.destination),
        context: isFullContext(r.context) ? "full" : "brief",
        fallback: text((r as { fallback?: unknown }).fallback) || text((r as { fallback?: unknown }).fallback),
        note: text((r as { note?: unknown }).note),
        enabled: r.enabled !== false,
      };
      for (const p of validateRulePanel(editor, t)) problems.push(`${text(r.id)}: ${p}`);
      const key = `${editor.model.toLowerCase()}|${type}`;
      if (seen.has(key)) problems.push(`${text(r.id)}: ${t("duplicateRule")}`);
      seen.add(key);
      if (type === "agent" && status.catalog.agents.length > 0 && !agentByNamePanel(status.catalog, editor.destination)) {
        warnings.push(`${text(r.id)}: ${t("agentFileMissing").replace("{agent}", editor.destination)}`);
      }
    }
    if (problems.length) {
      setNotice({ type: "error", text: `${problems.length} ${t("rulesProblems")}: ${problems.join(" · ")}` });
    } else {
      setNotice({
        type: "ok",
        text: warnings.length ? `${t("allGood")} ${warnings.length} ${t("rulesNotices")}: ${warnings.join(" · ")}` : t("allGood"),
      });
    }
  }, [status.rulesDoc, status.catalog, t]);

  const exportRulesPanel = useCallback(() => {
    const doc = status.rulesDoc ?? { version: 1, rules: [] };
    try {
      const blob = new Blob([`${JSON.stringify(doc, null, 2)}\n`], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "delegations.json";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setNotice({ type: "ok", text: t("exported") });
    } catch (error) {
      setNotice({ type: "error", text: errorMessageOf(error) });
    }
  }, [status.rulesDoc, t]);

  const importRulesPanel = useCallback(
    async (content: string) => {
      const doc = status.rulesDoc;
      if (doc === null || !Array.isArray(doc.rules) || status.ruleError !== null) return;
      const parsed = parseJson(content);
      if (!parsed.ok) {
        setNotice({ type: "error", text: t("invalidFile") });
        return;
      }
      const incoming = parsed.value as unknown;
      const incomingRules = Array.isArray(incoming)
        ? incoming
        : isObject(incoming) && Array.isArray(incoming.rules)
          ? (incoming.rules as unknown[])
          : null;
      if (incomingRules === null) {
        setNotice({ type: "error", text: t("invalidFile") });
        return;
      }
      const rules = [...(doc.rules as Rule[])];
      const keys = new Set(
        rules.map((r) => `${text(r?.model).toLowerCase()}|${text(r?.type).toLowerCase()}`),
      );
      const ids = new Set(rules.map((r) => text(r?.id)));
      const added: string[] = [];
      const conflicts: string[] = [];
      for (const [i, r] of incomingRules.entries()) {
        const label = isObject(r) && text(r.id)
          ? fill(t("ruleLabel"), { id: text(r.id) })
          : fill(t("ruleNumberLabel"), { n: i + 1 });
        if (!isObject(r)) {
          conflicts.push(`${label}: ${t("notAnObject")}`);
          continue;
        }
        const rawType = text(r.type).toLowerCase();
        const type = rawType === "model" || rawType === "external" ? rawType : "agent";
        const editor: RuleEditor = {
          id: "",
          model: text(r.model),
          type,
          destination: text(r.destination),
          context: isFullContext(r.context) ? "full" : "brief",
          fallback: text(r.fallback) || text((r as { fallback?: unknown }).fallback),
          note: text(r.note),
          enabled: r.enabled !== false,
        };
        const problems = validateRulePanel(editor, t);
        if (problems.length) {
          conflicts.push(`${label}: ${problems.join("; ")}`);
          continue;
        }
        const key = `${editor.model.toLowerCase()}|${type}`;
        if (keys.has(key)) {
          conflicts.push(`${label}: ${t("duplicateRule")}`);
          continue;
        }
        let id = text(r.id);
        if (id && ids.has(id)) id = newRuleId(ids);
        else if (!id) id = newRuleId(ids);
        ids.add(id);
        keys.add(key);
        const rule: Record<string, unknown> = { id, model: editor.model, type, destination: editor.destination };
        if (type === "external") rule.context = editor.context;
        if (editor.fallback) rule.fallback = normalizePlanBPanel(editor.fallback) ?? editor.fallback;
        rule.enabled = editor.enabled;
        if (editor.note) rule.note = editor.note;
        rules.push(rule);
        added.push(id);
      }
      if (added.length === 0) {
        setNotice({
          type: "error",
          text: conflicts.length ? `${t("nothingImported")} ${conflicts.join(" · ")}` : t("invalidFile"),
        });
        return;
      }
      const newDoc = { ...doc, rules };
      const succeeded = await writeWithBackup("delegations.json", `${JSON.stringify(newDoc, null, 2)}\n`);
      if (!succeeded) return;
      await load();
      if (mounted.current) {
        setNotice({
          type: "ok",
          text: `${added.length} ${t("imported")}${conflicts.length ? ` · ${conflicts.join(" · ")}` : ""}`,
        });
      }
    },
    [status.rulesDoc, status.ruleError, writeWithBackup, load, t],
  );

  // ------------------------------------------------- destinations: refresh from T3 / agents

  const refreshDestinationsPanel = useCallback(async () => {
    if (environmentId === null || status.configDir === null) {
      setNotice({ type: "error", text: t("configFolderNotFound") });
      return;
    }
    if (status.destinationsError !== null) {
      setNotice({ type: "error", text: t("destinationsCorruptKept") });
      return;
    }
    setBusy(true);
    const prior = status.destinations;
    const manualLocals = (prior?.local ?? []).filter((e) => e.manual === true);
    const manualExternals = (prior?.external ?? []).filter((e) => e.manual === true);

    const currentCatalog = await readCatalogPanel(environmentId, status.configDir);
    const localKeys = new Set(manualLocals.map((e) => text(e.agent).toLowerCase()));
    const local: Array<Record<string, unknown>> = manualLocals.map((e) => {
      const output: Record<string, unknown> = { agent: text(e.agent), model: text(e.model) };
      if (e.manual === true) output.manual = true;
      if (text(e.label)) output.label = text(e.label);
      return output;
    });
    for (const ag of currentCatalog.data.agents) {
      const key = ag.name.toLowerCase();
      if (localKeys.has(key)) continue;
      localKeys.add(key);
      local.push({ agent: ag.name, model: ag.model });
    }

    const generatedExternals: Array<Record<string, unknown>> = t3Models
      .filter((m) => !m.legacy && m.driver !== "opencode")
      .map((m) => ({ providerInstanceId: m.provider, model: m.model, label: m.label }));
    const externalKeys = new Set(
      manualExternals.map((e) => `${text(e.providerInstanceId)}/${text(e.model)}`.toLowerCase()),
    );
    const external: Array<Record<string, unknown>> = manualExternals.map((e) => {
      const output: Record<string, unknown> = {
        providerInstanceId: text(e.providerInstanceId),
        model: text(e.model),
        label: text(e.label) || text(e.model),
      };
      if (e.manual === true) output.manual = true;
      return output;
    });
    const uniqueGenerated = new Map<string, Record<string, unknown>>();
    for (const e of generatedExternals) {
      const key = `${text(e.providerInstanceId)}/${text(e.model)}`.toLowerCase();
      if (uniqueGenerated.has(key)) continue;
      uniqueGenerated.set(key, e);
    }
    const sorted = [...uniqueGenerated.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [key, e] of sorted) {
      if (externalKeys.has(key)) continue;
      externalKeys.add(key);
      external.push(e);
    }
    const doc = {
      version: 1,
      updatedAt: new Date().toISOString(),
      source: "t3",
      local,
      external,
    };
    const succeeded = await writeWithBackup("destinations.json", `${JSON.stringify(doc, null, 2)}\n`);
    setBusy(false);
    if (!succeeded) return;
    await load();
    if (mounted.current) setNotice({ type: "ok", text: t("destinationsRefreshed") });
  }, [environmentId, status.configDir, status.destinationsError, status.destinations, t3Models, writeWithBackup, load, t]);

  // ------------------------------------------------- capabilities: local refresh (manifest)

  const refreshCapabilitiesPanel = useCallback(async () => {
    if (environmentId === null || status.configDir === null) {
      setNotice({ type: "error", text: t("capabilitiesRequireWriting") });
      return;
    }
    if (status.capabilities.corrupt) {
      setNotice({ type: "error", text: `${t("capabilitiesCorrupt")} ${status.capabilities.error ?? ""}` });
      return;
    }
    setBusy(true);
    const manifestResult = await readRelative(environmentId, "~/.t3/userdata/model-manifest.json");
    let manifest: unknown = null;
    if (manifestResult.ok && manifestResult.exists) {
      const parsed = parseJson(manifestResult.content);
      if (parsed.ok) manifest = parsed.value;
    }
    const providers = isObject(manifest) && isObject(manifest.manifest) && isObject(manifest.manifest.providers)
      ? manifest.manifest.providers
      : isObject(manifest) && isObject(manifest.providers)
        ? manifest.providers
        : {};
    const prevDocRead = await readFromConfig(environmentId, status.configDir, "capabilities.json");
    let doc: Record<string, unknown> = { version: 1, updatedAt: null, sources: {}, models: {} };
    if (prevDocRead.ok && prevDocRead.exists) {
      const parsed = parseOwnJson(prevDocRead.content);
      if (parsed.ok && isObject(parsed.value)) doc = parsed.value;
    }
    const models = isObject(doc.models) ? { ...(doc.models as Record<string, unknown>) } : {};
    const byId = new Map<string, Record<string, unknown>>();
    for (const [k, v] of Object.entries(models)) if (isObject(v)) byId.set(k, { ...v });
    for (const [pid, prov] of Object.entries(providers)) {
      if (!isObject(prov)) continue;
      const profiles = isObject(prov.profiles) ? prov.profiles : {};
      const list = Array.isArray(prov.models) ? prov.models : [];
      for (const m of list) {
        if (!isObject(m)) continue;
        if (text(m.status) && text(m.status).toLowerCase() !== "current") continue;
        const slug = text(m.slug);
        if (!slug) continue;
        const key = `${pid}/${slug}`;
        const current = byId.get(key) ?? byId.get(slug);
        const currentSource = normalizeCapabilitySource(current?.source);
        if (currentSource === "api" || currentSource === "catalog") continue;
        const aliases = Array.isArray(m.aliases) ? m.aliases.map(String) : [];
        const profile: Record<string, unknown> =
          isObject(m.profile) && isObject(profiles[text(m.profile)])
            ? (profiles[text(m.profile)] as Record<string, unknown>)
            : isObject(profiles[slug])
              ? (profiles[slug] as Record<string, unknown>)
              : aliases[0] && isObject(profiles[aliases[0]])
                ? (profiles[aliases[0]] as Record<string, unknown>)
                : {};
        const caps: Record<string, unknown> = isObject(profile.capabilities)
          ? profile.capabilities
          : isObject(m.capabilities)
            ? m.capabilities
            : {};
        const entry: Record<string, unknown> = {
          ...(current ?? {}),
          id: key,
          provider: pid,
          model: slug,
          name: text(m.name) || slug,
          source: "manifest",
          inferred: false,
        };
        if (Array.isArray(caps.optionDescriptors)) {
          const efforts: string[] = [];
          let reasoning: boolean | undefined;
          for (const d of caps.optionDescriptors) {
            if (!isObject(d)) continue;
            if (d.id === "effort" && Array.isArray(d.options)) {
              for (const o of d.options) {
                const optId = text(isObject(o) ? o.id : o).toLowerCase();
                if (optId && !efforts.includes(optId)) efforts.push(optId);
              }
              if (efforts.length) reasoning = true;
            }
            if (d.id === "thinking") reasoning = true;
          }
          if (efforts.length) entry.efforts = efforts;
          if (reasoning !== undefined) entry.reasoning = reasoning;
        }
        if (Array.isArray(caps.input)) {
          entry.vision = caps.input.map((x: unknown) => String(x).toLowerCase()).includes("image");
        }
        if (aliases.length) entry.aliases = aliases;
        byId.set(key, entry);
      }
    }
    doc = {
      ...doc,
      version: typeof doc.version === "number" ? doc.version : 1,
      updatedAt: new Date().toISOString(),
      models: Object.fromEntries(byId.entries()),
    };
    const succeeded = await writeWithBackup("capabilities.json", `${JSON.stringify(doc, null, 2)}\n`);
    setBusy(false);
    if (!succeeded) return;
    await load();
    if (mounted.current) setNotice({ type: "ok", text: t("capabilitiesRefreshed") });
  }, [environmentId, status.configDir, status.capabilities, writeWithBackup, load, t]);

  // ------------------------------------------------- conversations: session destination

  const saveConvSessionDestination = useCallback(async () => {
    if (environmentId === null || status.configDir === null || !convSessionId) return;
    const problems = validateSessionDestination(convDestination, t);
    if (problems.length) {
      setNotice({ type: "error", text: `${t("invalidDestination")} ${problems.join("; ")}` });
      return;
    }
    const reading = await readFromConfig(environmentId, status.configDir, "session-context.json");
    let doc: Record<string, unknown> = { version: 1, sessions: {} };
    if (reading.ok && reading.exists) {
      const parsed = parseOwnJson(reading.content);
      if (parsed.ok && isObject(parsed.value)) doc = parsed.value;
    }
    const sessions = isObject(doc.sessions) ? { ...(doc.sessions as Record<string, unknown>) } : {};
    const previous = isObject(sessions[convSessionId]) ? (sessions[convSessionId] as Record<string, unknown>) : {};
    sessions[convSessionId] = {
      ...previous,
      destination: convDestination.trim() || "auto",
      note: convNote.trim(),
      updatedAt: new Date().toISOString(),
    };
    doc.sessions = sessions;
    const succeeded = await writeWithBackup("session-context.json", `${JSON.stringify(doc, null, 2)}\n`);
    if (!succeeded) return;
    await load();
    if (mounted.current) setNotice({ type: "ok", text: t("sessionSaved") });
  }, [environmentId, status.configDir, convSessionId, convDestination, convNote, writeWithBackup, load, t]);

  // Avoids two back-to-back Settings writes (e.g. two quick clicks on a switch).
  const savingSettingsRef = useRef(false);
  // State «version» of the same flag: the switches are disabled WHILE a
  // write is in flight (with the ref there would be no re-render, the click was silently dropped and the
  // switch stayed drawn with a value the file did not have).
  const [savingSetting, setSavingSetting] = useState(false);

  /**
   * Saves the settings (draft + `extra`). Returns true only if the file was written:
   * callers need to tell «saved» from «discarded» to revert what they draw
   * (before, the click was lost without a notice and the switch stayed on).
   */
  const saveSettings = useCallback(
    async (extra?: Record<string, unknown>): Promise<boolean> => {
      if (status.settingsError !== null || status.rawSettings === null) {
        setNotice({ type: "error", text: t("settingsUnreadable") });
        return false;
      }
      if (savingSettingsRef.current) {
        setNotice({ type: "error", text: t("settingsSaveInProgress") });
        return false;
      }
      savingSettingsRef.current = true;
      setSavingSetting(true);
      try {
        // Preserves the file's unknown keys: only the draft's are overwritten (and whatever
        // arrives in `extra`, e.g. the switch that was just changed). The base is the
        // file as it is on disk NOW, not the cached copy in `status.rawSettings`:
        // so a change made from the web or another window between load and save is not lost.
        let base: Record<string, unknown> = status.rawSettings;
        if (environmentId !== null && status.configDir !== null) {
          const reading = await readFromConfig(environmentId, status.configDir, "abliterated-optimizer.json");
          if (reading.ok && reading.exists) {
            const parsed = parseJson(reading.content);
            if (parsed.ok && isObject(parsed.value)) base = parsed.value;
          }
        }
        const merged: Record<string, unknown> = { ...base, ...(settingsDraft ?? {}), ...(extra ?? {}) };
        // The pairs editor works with rows (allows empty rows); on save it is normalized to an
        // object, as in the web: only rows with a model and an agent.
        if (pairRows !== null) {
          const pairs: Record<string, string> = {};
          for (const row of pairRows) {
            const model = row.model.trim();
            const agent = row.agent.trim();
            if (model && agent) pairs[model] = agent;
          }
          merged.pairs = pairs;
        }
        // Validation before writing (like reviewSettings in the core): an invalid value is not
        // saved and what to fix is explained.
        const problems = checkSettingsPanel(merged, t);
        if (problems.length) {
          setNotice({ type: "error", text: `${t("fixAndSaveAgain")} ${problems.join("; ")}` });
          return false;
        }
        const succeeded = await writeWithBackup(
          "abliterated-optimizer.json",
          `${JSON.stringify(merged, null, 2)}\n`,
        );
        if (succeeded) {
          setSettingsDraft(null);
          setPairRows(null);
          await load();
        }
        return succeeded;
      } finally {
        savingSettingsRef.current = false;
        setSavingSetting(false);
      }
    },
    [
      environmentId,
      status.settingsError,
      status.rawSettings,
      status.configDir,
      settingsDraft,
      pairRows,
      writeWithBackup,
      load,
      t,
    ],
  );

  /** Re-reads only delegations-ui.json (without reloading the whole panel or clearing the notice). */
  const rereadUi = useCallback(async () => {
    if (environmentId === null || status.configDir === null) return;
    const ui = await readFromConfig(environmentId, status.configDir, "delegations-ui.json");
    if (!mounted.current) return;
    let uiError: string | null = null;
    let uiState: LegacyUiState | null = null;
    let uiExists = false;
    if (!ui.ok) uiError = ui.error;
    else if (ui.exists) {
      uiExists = true;
      const parsed = parseOwnJson(ui.content);
      if (!parsed.ok) uiError = parsed.error;
      else if (isObject(parsed.value)) uiState = parsed.value as LegacyUiState;
      else uiError = t("notJsonObject");
    }
    setStatus((prior) => ({ ...prior, uiError, uiState, uiExists }));
  }, [environmentId, status.configDir, t]);

  const regenerateToken = useCallback(async () => {
    const prior = status.uiState && typeof status.uiState === "object" ? status.uiState : {};
    const port = savedPort(prior) ?? DEFAULT_UI_PORT;
    const succeeded = await writeFile(
      "delegations-ui.json",
      `${JSON.stringify({ port, token: newToken() }, null, 2)}\n`,
    );
    if (!succeeded) return;
    // The running web interface watches delegations-ui.json and restarts itself with the new token.
    await rereadUi();
    if (!mounted.current) return;
    setNotice({ type: "ok", text: t("tokenRegeneratedNotice") });
    window.setTimeout(() => {
      if (mounted.current) setUiProbe((n) => n + 1);
    }, 5000);
  }, [status.uiState, writeFile, rereadUi, t]);

  /** Saves a new port (keeps the token): the running web interface restarts on it. */
  const savePort = useCallback(async () => {
    const value = (portDraft ?? "").trim();
    const portNumber = Number(value);
    if (!/^\d+$/.test(value) || !Number.isInteger(portNumber) || portNumber < 1024 || portNumber > 65535) {
      setNotice({ type: "error", text: t("invalidPort") });
      return;
    }
    const currentToken = text(status.uiState?.token);
    const token = /^[0-9a-f]{32}$/.test(currentToken) ? currentToken : newToken();
    const succeeded = await writeFile(
      "delegations-ui.json",
      `${JSON.stringify({ port: portNumber, token }, null, 2)}\n`,
    );
    if (!succeeded) return;
    setPortDraft(null);
    await rereadUi();
    if (!mounted.current) return;
    setNotice({ type: "ok", text: t("portSaved").replace("{port}", String(portNumber)) });
    // If the port was busy, the interface uses the next free one and records it: it is re-read.
    window.setTimeout(() => {
      if (!mounted.current) return;
      void rereadUi();
      setUiProbe((n) => n + 1);
    }, 5000);
  }, [portDraft, status.uiState, writeFile, rereadUi, t]);

  /** Copies or opens the full URL (with the token) of the web interface. */
  const copyUiUrl = useCallback(
    async (url: string) => {
      try {
        await writeTextToClipboard(url);
        if (mounted.current) setNotice({ type: "ok", text: t("urlCopied") });
      } catch {
        if (mounted.current) setNotice({ type: "error", text: t("copyFailed") });
      }
    },
    [t],
  );
  const openUiUrl = useCallback(
    async (url: string) => {
      try {
        await ensureLocalApi().shell.openExternal(url);
      } catch {
        try {
          window.open(url, "_blank", "noopener,noreferrer");
        } catch {
          if (mounted.current) setNotice({ type: "error", text: t("openFailed") });
        }
      }
    },
    [t],
  );

  /** Reads the native panel files («T3 panel» tab). */
  const loadNative = useCallback(async () => {
    if (environmentId === null || status.configDir === null) return;
    const dir = status.configDir;
    const readObject = async (name: string): Promise<Record<string, unknown> | null> => {
      const reading = await readFromConfig(environmentId, dir, name);
      if (!reading.ok || !reading.exists) return null;
      const parsed = parseOwnJson(reading.content);
      return parsed.ok && isObject(parsed.value) ? (parsed.value as Record<string, unknown>) : null;
    };
    const [nativeSnapshot, fingerprint, job, request, log] = await Promise.all([
      readObject("t3-native-state.json"),
      readObject("t3-frontend-native/.delegations-native.json"),
      readObject("t3-native-work.json"),
      readObject("t3-native-request.json"),
      readFromConfig(environmentId, dir, "t3-native-rebuild.log"),
    ]);
    if (!mounted.current) return;
    const logText =
      log.ok && log.exists
        ? log.content
            .replace(/\u001b\[[0-9;]*m/g, "")
            .split(/\r?\n/)
            .filter((line) => line.trim() !== "")
            .slice(-30)
            .join("\n")
        : "";
    setNativePanel({ nativeSnapshot, fingerprint, job, requested: request, log: logText, wasRead: Date.now() });
  }, [environmentId, status.configDir]);

  /** Leaves the rebuild request (already confirmed here) for the web interface to pick up. */
  const requestRebuild = useCallback(async () => {
    setConfirmingRebuild(false);
    const request = {
      status: "pending",
      confirmed: true,
      requested: new Date().toISOString(),
      origin: "panel-t3",
      t3Version: serverAppVersion || null,
    };
    const succeeded = await writeFile("t3-native-request.json", `${JSON.stringify(request, null, 2)}\n`);
    if (!succeeded) return;
    await loadNative();
    if (mounted.current) setNotice({ type: "ok", text: t("t3Sending") });
  }, [writeFile, loadNative, serverAppVersion, t]);

  // ---- derived values of the «T3 panel» tab
  const nativeJob = nativePanel.job;
  const jobStatus = text(nativeJob?.status);
  const jobStart = Date.parse(text(nativeJob?.start));
  const jobRunning =
    jobStatus === "running" &&
    !(Number.isFinite(jobStart) && nativePanel.wasRead - jobStart > JOB_EXPIRY_MS);
  const nativeRequest = nativePanel.requested;
  const requestStatus = text(nativeRequest?.status);
  const requestMs = Date.parse(text(nativeRequest?.requested));
  const requestPending =
    requestStatus === "pending" && Number.isFinite(requestMs) && nativePanel.wasRead - requestMs < REQUEST_EXPIRY_MS;
  // The request failed or expired AFTER the last job: it is the latest thing that happened.
  const requestHandled = Date.parse(text(nativeRequest?.handled));
  // lib/t3-native.mjs writes `rejected`/`expired` (older versions: `rechazado`/`caducado`).
  const requestFailed =
    ["rejected", "expired", "rechazado", "caducado", "error"].includes(requestStatus) &&
    Number.isFinite(requestHandled) &&
    (!Number.isFinite(jobStart) || requestHandled >= jobStart) &&
    nativePanel.wasRead - requestHandled < REQUEST_EXPIRY_MS;
  const compiledPanelVersion =
    text(nativePanel.fingerprint?.t3Version) || text(nativePanel.nativeSnapshot?.builtVersion) || (APP_VERSION !== "0.0.0" ? APP_VERSION : "");
  const runningT3Version = serverAppVersion || text(nativePanel.nativeSnapshot?.t3Version);
  const nativeOutdated =
    runningT3Version !== "" && compiledPanelVersion !== "" && runningT3Version !== compiledPanelVersion;
  const nativeImprovements = !nativeOutdated && nativePanel.nativeSnapshot?.improvements === true;
  const nativeNoFingerprint =
    !nativeOutdated && !nativeImprovements && nativePanel.wasRead > 0 && nativePanel.fingerprint === null && nativePanel.nativeSnapshot?.noFingerprint === true;
  const nativeNoPackage = nativePanel.nativeSnapshot?.canRebuild === false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the native panel state files when the T3 tab opens, and polls them while a rebuild is requested or running
  useEffect(() => {
    if (tab !== "t3") return;
    void loadNative();
    if (!jobRunning && !requestPending) return;
    const id = window.setInterval(() => void loadNative(), 3000);
    return () => window.clearInterval(id);
  }, [tab, jobRunning, requestPending, loadNative]);

  // ---- «Web interface» tab: full URL and whether the interface responds on the saved port
  const uiPort = savedPort(status.uiState);
  const uiToken = text(status.uiState?.token);
  const uiUrl = uiPort === null ? "" : `http://127.0.0.1:${uiPort}/${uiToken ? `?t=${uiToken}` : ""}`;
  const visibleUiUrl = showToken || !uiToken ? uiUrl : uiUrl.replace(/\?t=.*$/, "?t=••••••••");

  /** Reads whether there is a key saved and, if one was just sent, how it went. The key itself is never read. */
  const loadKey = useCallback(async () => {
    if (environmentId === null || status.configDir === null) return;
    const dir = status.configDir;
    const readObject = async (name: string): Promise<Record<string, unknown> | null> => {
      const reading = await readFromConfig(environmentId, dir, name);
      const parsed = reading.ok && reading.exists ? parseOwnJson(reading.content) : null;
      return parsed?.ok && isObject(parsed.value) ? (parsed.value as Record<string, unknown>) : null;
    };
    const [snapshot, request] = await Promise.all([readObject("t3-native-state.json"), readObject(KEY_REQUEST_FILE)]);
    if (!mounted.current) return;
    // The snapshot takes a moment to notice a key that was just saved: a known one is not forgotten.
    setKeyStored((prior) => prior === true || (typeof snapshot?.refuselessKey === "boolean" ? snapshot.refuselessKey : null));
    if (keyAsked === null || request === null || text(request.requested) !== keyAsked) return;
    const result = text(request.status);
    const age = Date.now() - Date.parse(keyAsked);
    if (result === "ok") {
      setKeyStored(true);
      setKeyAsked(null);
      setKeyOutcome(null);
      const saved = request.verified === true ? fill(t("keySaved"), { models: text(request.models) || "?" }) : t("keySavedUnverified");
      setNotice({ type: "ok", text: request.restart === true ? saved : `${saved} ${t("keyReopen")}` });
      if (request.restart === true) setRestartStep("ask");
    } else if (result === "error") {
      setKeyOutcome({ phase: "error", message: fill(t("keyFailed"), { error: text(request.error) }) });
    } else if (result === "expired" || (result === "running" && age > KEY_RUN_MS)) {
      setKeyOutcome({ phase: "error", message: t("keyNoInterface") });
    } else if (result === "pending" && age > KEY_PICKUP_MS) {
      // Nobody took it: the key does not stay in the file.
      if (await writeFile(KEY_REQUEST_FILE, `${JSON.stringify({ status: "expired", requested: keyAsked }, null, 2)}\n`)) {
        setNotice(null);
        setKeyOutcome({ phase: "error", message: t("keyNoInterface") });
      }
    }
  }, [environmentId, status.configDir, keyAsked, writeFile, t]);

  /** Hands the key to the web interface, which checks and saves it. Without a backup of the file. */
  const sendKey = useCallback(async () => {
    const key = keyDraft.trim();
    if (!key) return;
    setKeyAsked(null);
    setKeyOutcome({ phase: "checking", message: t("keyChecking") });
    if (uiPort === null || !(await checkUiAlive(uiPort))) {
      if (mounted.current) setKeyOutcome({ phase: "error", message: t("keyNoInterface") });
      return;
    }
    const requested = new Date().toISOString();
    const succeeded = await writeFile(KEY_REQUEST_FILE, `${JSON.stringify({ status: "pending", requested, key }, null, 2)}\n`);
    if (!mounted.current) return;
    if (!succeeded) {
      setKeyOutcome(null);
      return;
    }
    setNotice(null);
    setKeyDraft("");
    setKeyAsked(requested);
  }, [keyDraft, uiPort, writeFile, t]);

  /** Asks the web interface to restart T3 Code; only after the user's yes in the panel. */
  const restartT3 = useCallback(async () => {
    setRestartStep("running");
    const request = { status: "pending", confirmed: true, requested: new Date().toISOString() };
    const succeeded = await writeFile(RESTART_REQUEST_FILE, `${JSON.stringify(request, null, 2)}\n`);
    if (!mounted.current) return;
    if (succeeded) setNotice(null);
    else setRestartStep("failed");
  }, [writeFile]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- T3 closes when the restart works: still being here after a while means that it did not
  useEffect(() => {
    if (restartStep !== "running") return;
    const id = window.setTimeout(() => setRestartStep("failed"), RESTART_WAIT_MS);
    return () => window.clearTimeout(id);
  }, [restartStep]);

  const keyChecking = keyOutcome?.phase === "checking";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads whether there is a Refuseless key when the panel or a tab opens, and polls the result while one is being checked
  useEffect(() => {
    void loadKey();
    if (!keyChecking) return;
    const id = window.setInterval(() => void loadKey(), 2000);
    return () => window.clearInterval(id);
  }, [tab, keyChecking, loadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks whether the web interface answers on the saved port when the Web tab opens, the port changes or a re-check is requested
  useEffect(() => {
    if (tab !== "web" || uiPort === null) return;
    let stillCurrent = true;
    setUiAlive("checking");
    void checkUiAlive(uiPort).then((alive) => {
      if (stillCurrent && mounted.current) setUiAlive(alive ? "yes" : "no");
    });
    return () => {
      stillCurrent = false;
    };
  }, [tab, uiPort, uiProbe]);

  /**
   * Confirms or cancels a plan from the panel (same effect as the web interface:
   * PUT /api/session/:id/plan/confirm|cancel). Rewrites three places, as
   * changePlanStatus in lib/plans.mjs does:
   *   1. plans/<ses>/plan.json        (status + confirmedAt + status of each task)
   *   2. the `status:` frontmatter of the .md files that changed
   *   3. session-context.json          (planStatus + status of the index's tasks)
   * The plugin watches the index, so the change applies without restarting anything.
   */
  const changePlanStatus = useCallback(
    async (name: string, action: "confirm" | "cancel" | "reopen") => {
      if (environmentId === null || status.configDir === null || !name) return;
      const fileName = await readFromConfig(environmentId, status.configDir, `plans/${name}/plan.json`);
      if (!fileName.ok) {
        setNotice({ type: "error", text: fileName.error });
        return;
      }
      if (!fileName.exists) {
        setNotice({ type: "error", text: t("planMissing") });
        return;
      }
      const parsed = parseOwnJson(fileName.content);
      if (!parsed.ok || !isObject(parsed.value)) {
        setNotice({ type: "error", text: t("planUnreadable") });
        return;
      }
      const plan = parsed.value as Record<string, unknown>;
      const configDir = status.configDir;
      const manifestTasks = Array.isArray(plan.tasks)
        ? (plan.tasks as Array<Record<string, unknown>>)
        : [];
      // The .md files are the source of truth (like readPlan/reloadPlan in the core): the status and the
      // fields hand-edited in the frontmatter/body override the manifest's.
      const previousTasks: Array<Record<string, unknown>> = await Promise.all(
        manifestTasks.map(async (task) => {
          const file = text(task.file);
          if (!file) return task;
          const mdReading = await readFromConfig(environmentId, configDir, file);
          if (!mdReading.ok || !mdReading.exists) return task;
          const wasRead = readMd(mdReading.content);
          const mdStatus = text(wasRead.fields.status);
          const mergedTask: Record<string, unknown> = { ...task };
          if (text(wasRead.fields.title)) mergedTask.title = text(wasRead.fields.title);
          if (text(wasRead.fields.destination)) mergedTask.destination = text(wasRead.fields.destination);
          if (wasRead.fields.fallback !== undefined) mergedTask.fallback = wasRead.fields.fallback;
          if (mdStatus && PANEL_TASK_STATUSES.has(mdStatus)) mergedTask.status = mdStatus;
          if (wasRead.fields.order) mergedTask.order = Number(wasRead.fields.order) || task.order;
          if (wasRead.fields.runningSince !== undefined) mergedTask.runningSince = wasRead.fields.runningSince || null;
          if (wasRead.fields.retries !== undefined) {
            mergedTask.retries = Math.max(0, Math.floor(Number(wasRead.fields.retries) || 0));
          }
          // Parallel path: who runs (or ran) the task.
          if (wasRead.fields.childSession !== undefined) mergedTask.childSession = text(wasRead.fields.childSession) || null;
          if (wasRead.fields.viaChild !== undefined) mergedTask.viaChild = wasRead.fields.viaChild === "true";
          if (wasRead.body) mergedTask.prompt = wasRead.body;
          return mergedTask;
        }),
      );
      if (action === "confirm" && previousTasks.length === 0) {
        setNotice({ type: "error", text: t("planEmpty") });
        return;
      }
      const newStatus =
        action === "confirm" ? "confirmed" : action === "reopen" ? "draft" : "cancelled";
      const now = new Date().toISOString();
      const newTasks = previousTasks.map((task) => {
        const taskStatus = text(task.status);
        if (action === "confirm" && taskStatus === "draft") return { ...task, status: "pending" };
        // Reopen: same criterion as changePlanStatus in the core and the plugin: tasks
        // pending, in progress or in error go back to draft and lose the watcher's stamp
        // (runningSince) and the retries (otherwise a task with exhausted retries would go
        // to error as soon as it was abandoned once).
        if (action === "reopen" && (taskStatus === "pending" || taskStatus === "running" || taskStatus === "error")) {
          const rest: Record<string, unknown> = { ...task, status: "draft" };
          delete rest.runningSince;
          delete rest.retries;
          // The child session of the previous run no longer exists: the relaunch will decide.
          delete rest.childSession;
          delete rest.viaChild;
          return rest;
        }
        return task;
      });
      const newPlan: Record<string, unknown> = {
        ...plan,
        status: newStatus,
        confirmedAt: action === "confirm" ? now : null,
        tasks: newTasks,
      };
      delete newPlan.planError;

      let succeeded = await writeWithBackup(`plans/${name}/plan.json`, `${JSON.stringify(newPlan, null, 2)}\n`);

      // The .md files whose status changed (confirming moves drafts to pending).
      for (let i = 0; i < newTasks.length && succeeded; i++) {
        const previousStatus = text(previousTasks[i]?.status);
        const incomingStatus = text(newTasks[i]?.status);
        const file = text(newTasks[i]?.file);
        if (!file || previousStatus === incomingStatus) continue;
        const reading = await readFromConfig(environmentId, status.configDir, file);
        if (!reading.ok || !reading.exists) continue;
        // `enCursoDesde` is the legacy name of runningSince in older .md files.
        const stripFrontmatter = action === "reopen" ? ["runningSince", "enCursoDesde", "retries"] : [];
        if (action === "reopen") stripFrontmatter.push("childSession", "viaChild");
        succeeded = await writeFile(
          file,
          setStatusInFrontmatter(reading.content, incomingStatus, stripFrontmatter),
        );
      }

      // session-context.json index: it is what the plugin reads on every hook.
      if (succeeded) {
        const fullSessionId = text(plan.session) || `ses_${name}`;
        const ctxReading = await readFromConfig(environmentId, status.configDir, "session-context.json");
        let doc: Record<string, unknown> = { version: 1, sessions: {} };
        if (ctxReading.ok && ctxReading.exists) {
          const parsedCtx = parseOwnJson(ctxReading.content);
          if (parsedCtx.ok && isObject(parsedCtx.value)) doc = parsedCtx.value as Record<string, unknown>;
        }
        const sessions = isObject(doc.sessions) ? (doc.sessions as Record<string, unknown>) : {};
        const previous = isObject(sessions[fullSessionId]) ? (sessions[fullSessionId] as Record<string, unknown>) : {};
        // The index is rebuilt from the real tasks (not from the old index, which
        // could be empty or out of sync with the manifest).
        const indexPlan = newTasks.map((t) => ({
          id: t.id,
          title: t.title,
          task: text(t.title) || text(t.prompt),
          file: t.file,
          order: t.order,
          status: t.status,
          destination: t.destination,
          fallback: t.fallback,
        }));
        sessions[fullSessionId] = {
          ...previous,
          plan: indexPlan,
          planStatus: newStatus,
          planSummary: text(plan.summary) || undefined,
          confirmedAt: action === "confirm" ? now : null,
          planError: undefined,
          lastPromptAt: action === "reopen" ? undefined : previous.lastPromptAt,
          updatedAt: now,
        };
        doc.sessions = sessions;
        succeeded = await writeWithBackup("session-context.json", `${JSON.stringify(doc, null, 2)}\n`);
      }

      if (!mounted.current) return;
      if (succeeded) {
        await load();
        if (mounted.current) {
          setNotice({
            type: "ok",
            text:
              action === "confirm"
                ? t("planConfirmedOk")
                : action === "reopen"
                  ? t("planReopenedOk")
                  : t("planCancelledOk"),
          });
        }
      }
    },
    [environmentId, status.configDir, writeWithBackup, writeFile, load, t],
  );

  // ------------------------------------------------- editors: plan tasks

  /** Loads a plan into the edit draft (tasks with title, instructions and destination). */
  const openPlanDraft = useCallback((plan: Plan) => {
    const name = text(plan.folder) || text(plan.session);
    const tasks = Array.isArray(plan.tasks) ? (plan.tasks as PlanTask[]) : [];
    setPlanDraft({
      name,
      tasks: tasks.map((task) => ({
        id: text(task.id),
        title: text(task.title),
        prompt: typeof task.prompt === "string" ? task.prompt : "",
        destination: text(task.destination) || "auto",
        fallback: text(task.fallback),
        status: text(task.status) || "draft",
        file: text(task.file),
        createdAt: text(task.createdAt),
      })),
    });
  }, []);

  const editDraftTask = useCallback(
    (index: number, field: "title" | "prompt" | "destination" | "fallback", value: string) => {
      setPlanDraft((prior) =>
        prior
          ? { ...prior, tasks: prior.tasks.map((task, i) => (i === index ? { ...task, [field]: value } : task)) }
          : prior,
      );
    },
    [],
  );

  const addDraftTask = useCallback(() => {
    setPlanDraft((prior) =>
      prior
        ? {
            ...prior,
            tasks: [
              ...prior.tasks,
              { id: "", title: "", prompt: "", destination: "auto", fallback: "", status: "draft", file: "", createdAt: "" },
            ],
          }
        : prior,
    );
  }, []);

  const removeDraftTask = useCallback((index: number) => {
    setPlanDraft((prior) =>
      prior ? { ...prior, tasks: prior.tasks.filter((_, i) => i !== index) } : prior,
    );
  }, []);

  /**
   * Saves the plan's edited tasks (same effect as PUT /api/session/:id/plan in the web:
   * saveFullPlan in lib/plans.mjs). Rewrites:
   *   1. plans/<ses>/tNN-slug.md   frontmatter + body (preserves unknown keys)
   *   2. plans/<ses>/plan.json     manifest (status goes back to draft, confirmedAt null)
   *   3. session-context.json       index plan + planStatus
   * Removed tasks disappear from the manifest and the index; their .md is left on disk
   * (T3's RPC has no file deletion and content is never destroyed) and it is listed
   * as an orphan (notice on save and in the plan detail).
   */
  const saveEditedPlan = useCallback(async () => {
    const draft = planDraft;
    if (!draft || environmentId === null || status.configDir === null) return;
    const name = draft.name;
    const cleaned = draft.tasks
      .map((task) => ({ ...task, title: task.title.trim(), prompt: task.prompt.trim(), destination: task.destination.trim() || "auto" }))
      .filter((task) => task.title || task.prompt);
    if (cleaned.length === 0) {
      setNotice({ type: "error", text: t("planEmpty") });
      return;
    }
    const fileName = await readFromConfig(environmentId, status.configDir, `plans/${name}/plan.json`);
    if (!fileName.ok) {
      setNotice({ type: "error", text: fileName.error });
      return;
    }
    if (!fileName.exists) {
      setNotice({ type: "error", text: t("planMissing") });
      return;
    }
    const parsed = parseOwnJson(fileName.content);
    if (!parsed.ok || !isObject(parsed.value)) {
      setNotice({ type: "error", text: t("planUnreadable") });
      return;
    }
    const plan = parsed.value as Record<string, unknown>;
    const fullSessionId = text(plan.session) || `ses_${name}`;
    const summary = typeof plan.summary === "string" ? plan.summary : "";
    const previousOnes = Array.isArray(plan.tasks) ? (plan.tasks as Array<Record<string, unknown>>) : [];
    const byId = new Map(previousOnes.map((x) => [text(x.id), x]));

    // Next free creation number: neither in ids (tNN) nor in file names (tNN-...).
    let maxNumber = 0;
    for (const previous of previousOnes) {
      const id = text(previous.id);
      const mid = id.match(/^t(\d+)$/);
      if (mid) maxNumber = Math.max(maxNumber, Number(mid[1]));
      const previousFile = text(previous.file);
      const mf = previousFile.match(/\/t(\d+)-/);
      if (mf) maxNumber = Math.max(maxNumber, Number(mf[1]));
    }

    const now = new Date().toISOString();
    const newTasks: Array<Record<string, unknown>> = [];
    for (const [i, task] of cleaned.entries()) {
      const previous = task.id ? byId.get(task.id) : undefined;
      const title = task.title || task.prompt.slice(0, 60);
      const prompt = task.prompt || title;
      let id = task.id && previous ? task.id : "";
      let portNumber = 0;
      if (!id) {
        maxNumber += 1;
        portNumber = maxNumber;
        id = `t${portNumber}`;
      }
      let file = previous ? text(previous.file) : "";
      if (!file) {
        if (!portNumber) {
          const m = id.match(/^t(\d+)$/);
          portNumber = m ? Number(m[1]) : ++maxNumber;
        }
        file = `plans/${name}/t${String(portNumber).padStart(2, "0")}-${planSlug(title)}.md`;
      }
      // The draft carries the effective status (the .md wins over the manifest, like readPlan in the
      // core); if it is empty or invalid, the manifest's is taken and, failing that, draft.
      const previousPlanStatus = previous ? text(previous.status) : "";
      const taskStatus =
        (task.status && PANEL_TASK_STATUSES.has(task.status) ? task.status : "") ||
        (previousPlanStatus && PANEL_TASK_STATUSES.has(previousPlanStatus) ? previousPlanStatus : "") ||
        "draft";
      const createdAt = previous ? text(previous.createdAt) || now : now;
      const incomingStatus = {
        id,
        title,
        prompt,
        file,
        order: i + 1,
        status: taskStatus,
        destination: task.destination || "auto",
        fallback: task.fallback,
        createdAt,
        session: fullSessionId,
      };
      // .md: preserves the frontmatter's unknown keys that were already there.
      const mdReading = await readFromConfig(environmentId, status.configDir, file);
      const extra: Record<string, string> = {};
      if (mdReading.ok && mdReading.exists) {
        for (const [k, v] of Object.entries(readMd(mdReading.content).fields)) {
          if (!TASK_MD_FIELDS.includes(k)) extra[k] = v;
        }
      }
      const mdOk = await writeFile(file, composePlanMd(incomingStatus, prompt, extra));
      if (!mdOk) return;
      newTasks.push(incomingStatus);
    }

    // Manifest: preserves unknown keys; editing always sends the plan back to draft.
    const newPlan = {
      ...plan,
      version: typeof plan.version === "number" ? plan.version : 1,
      session: fullSessionId,
      summary,
      status: "draft",
      confirmedAt: null,
      tasks: newTasks,
    };
    let succeeded = await writeWithBackup(`plans/${name}/plan.json`, `${JSON.stringify(newPlan, null, 2)}\n`);
    if (!succeeded) return;

    // session-context.json index (what the plugin reads on every hook).
    const ctxReading = await readFromConfig(environmentId, status.configDir, "session-context.json");
    let doc: Record<string, unknown> = { version: 1, sessions: {} };
    if (ctxReading.ok && ctxReading.exists) {
      const parsedCtx = parseOwnJson(ctxReading.content);
      if (parsedCtx.ok && isObject(parsedCtx.value)) doc = parsedCtx.value as Record<string, unknown>;
    }
    const sessions = isObject(doc.sessions) ? (doc.sessions as Record<string, unknown>) : {};
    const previousSession = isObject(sessions[fullSessionId]) ? (sessions[fullSessionId] as Record<string, unknown>) : {};
    sessions[fullSessionId] = {
      ...previousSession,
      plan: newTasks.map((t) => ({
        id: t.id,
        title: t.title,
        task: text(t.title) || text(t.prompt),
        file: t.file,
        order: t.order,
        status: t.status,
        destination: t.destination,
        fallback: t.fallback,
      })),
      planStatus: "draft",
      planSummary: summary || undefined,
      confirmedAt: undefined,
      planError: undefined,
      lastPromptAt: undefined,
      updatedAt: now,
    };
    doc.sessions = sessions;
    // Removed tasks disappear from the manifest and the index; their .md can NOT be deleted
    // (T3's RPC only has projects.readFile/projects.writeFile, no file deletion):
    // the .md files left in the folder with no task referencing them are detected and listed
    // as orphans in the notice and in the plan detail.
    const currentPaths = new Set(newTasks.map((t) => text(t.file)));
    const removedOrphans: string[] = [];
    for (const previous of previousOnes) {
      const previousFile = text(previous.file);
      if (!previousFile || currentPaths.has(previousFile)) continue;
      const orphanReading = await readFromConfig(environmentId, status.configDir, previousFile);
      if (orphanReading.ok && orphanReading.exists && !removedOrphans.includes(previousFile)) {
        removedOrphans.push(previousFile);
      }
    }
    succeeded = await writeWithBackup("session-context.json", `${JSON.stringify(doc, null, 2)}\n`);
    if (!succeeded || !mounted.current) return;
    setPlanDraft(null);
    await load();
    if (mounted.current) {
      setNotice({
        type: "ok",
        text: removedOrphans.length
          ? `${t("planOrphansNotice")} ${removedOrphans.join(", ")}`
          : t("planSavedOk"),
      });
    }
  }, [planDraft, environmentId, status.configDir, writeWithBackup, writeFile, load, t]);

  /**
   * Saves the PLANNER's destination (session-context.json -> sessions[sessionId].planDestination).
   * Before, it wrote `destination` (the conversation's) and the plan's choice («claude») stayed
   * stuck when returning to normal mode: now it only applies to the plan's «auto» tasks
   * in progress; the conversation's destination is changed in the Conversations tab.
   */
  const saveSessionDestination = useCallback(
    async (sessionId: string, destination: string) => {
      if (!sessionId || environmentId === null || status.configDir === null) return;
      const value = destination.trim() || "auto";
      const problems = validateSessionDestination(value, t);
      if (problems.length) {
        setNotice({ type: "error", text: `${t("invalidDestination")} ${problems[0]}` });
        return;
      }
      const reading = await readFromConfig(environmentId, status.configDir, "session-context.json");
      let doc: Record<string, unknown> = { version: 1, sessions: {} };
      if (reading.ok && reading.exists) {
        const parsed = parseOwnJson(reading.content);
        if (parsed.ok && isObject(parsed.value)) doc = parsed.value as Record<string, unknown>;
      }
      const sessions = isObject(doc.sessions) ? (doc.sessions as Record<string, unknown>) : {};
      const previous = isObject(sessions[sessionId]) ? (sessions[sessionId] as Record<string, unknown>) : {};
      sessions[sessionId] = { ...previous, planDestination: value, updatedAt: new Date().toISOString() };
      doc.sessions = sessions;
      const succeeded = await writeWithBackup("session-context.json", `${JSON.stringify(doc, null, 2)}\n`);
      if (!succeeded || !mounted.current) return;
      await load();
      if (mounted.current) setNotice({ type: "ok", text: t("planDestinationSavedOk") });
    },
    [environmentId, status.configDir, writeWithBackup, load, t],
  );

  /** Registers the config folder as a T3 project (enables projects.writeFile). Returns whether it did. */
  const enableWriting = useCallback(async (): Promise<boolean> => {
    if (environmentId === null || status.configDir === null) return false;
    setBusy(true);
    const result = await createProject({
      environmentId,
      input: {
        projectId: newProjectId(),
        title: CONFIG_PROJECT_TITLE,
        workspaceRoot: status.configDir,
        createWorkspaceRootIfMissing: false,
        defaultModelSelection: null,
      },
    });
    setBusy(false);
    if (!mounted.current) return false;
    if (result._tag === "Success") {
      setConfirmingRegistration(false);
      setNotice({ type: "ok", text: t("configIsT3Project") });
      await load();
      return true;
    }
    setNotice({ type: "error", text: errorMessageOf(squashAtomCommandFailure(result)) });
    return false;
  }, [environmentId, status.configDir, createProject, load, t]);

  /** «Enable and continue» in Rules: on success, straight to the new rule's editor. */
  const enableWritingAndCreateRule = useCallback(async () => {
    if (!(await enableWriting()) || !mounted.current) return;
    setAskingWritingForRule(false);
    openNewRule();
  }, [enableWriting, openNewRule]);

  const changeDraft = useCallback((key: string, value: unknown) => {
    setSettingsDraft((prior) => ({ ...(prior ?? {}), [key]: value }));
  }, []);

  /** Toggles a Settings switch and saves it right away (same write as «Save
   *  settings»): so what is seen on or off is exactly what the plugin will apply,
   *  without depending on pressing the button. Texts, pairs and lists still go with the button.
   *  If the save does not manage to write (validation, disk error, another write in flight),
   *  the switch GOES BACK to what is in the file and a notice is shown: a value that is not
   *  saved is never left drawn (it was the audit's failure: the click was silently dropped). */
  const changeSettingAndSave = useCallback(
    (key: string, value: unknown) => {
      if (busy) return;
      if (savingSettingsRef.current) {
        setNotice({ type: "error", text: t("settingsSaveInProgress") });
        return;
      }
      setSettingsDraft((prior) => ({ ...(prior ?? {}), [key]: value }));
      void saveSettings({ [key]: value }).then((succeeded) => {
        if (succeeded) return;
        setSettingsDraft((prior) => {
          if (!prior || !(key in prior)) return prior;
          const copy = { ...prior };
          delete copy[key];
          return Object.keys(copy).length ? copy : null;
        });
      });
    },
    [saveSettings, busy, t],
  );

  // ------------------------------------------------- editors: pairs and chips

  /** Rows to draw: the draft's if there is an edit, otherwise the file's resolved ones. */
  const pairRowsView: PairRow[] =
    pairRows ?? resolvedPairs(status.rawSettings).map(([model, agent]) => ({ model, agent }));

  const changePairRow = useCallback(
    (index: number, field: keyof PairRow, value: string) => {
      setPairRows((prior) => {
        const rows = prior ?? resolvedPairs(status.rawSettings).map(([model, agent]) => ({ model, agent }));
        const newRules = rows.map((row, i) => (i === index ? { ...row, [field]: value } : row));
        return newRules;
      });
    },
    [status.rawSettings],
  );

  const removePairRow = useCallback(
    (index: number) => {
      setPairRows((prior) => {
        const rows = prior ?? resolvedPairs(status.rawSettings).map(([model, agent]) => ({ model, agent }));
        return rows.filter((_, i) => i !== index);
      });
    },
    [status.rawSettings],
  );

  const addPairRow = useCallback(() => {
    setPairRows((prior) => {
      const rows = prior ?? resolvedPairs(status.rawSettings).map(([model, agent]) => ({ model, agent }));
      return [...rows, { model: "", agent: "" }];
    });
  }, [status.rawSettings]);

  /** Effective list of `respectedAgents` (the draft overrides the file). */
  const respectList = textList({ ...status.rawSettings, ...settingsDraft }.respectedAgents);

  const removeRespect = useCallback(
    (value: string) => {
      const currentItems = textList({ ...status.rawSettings, ...settingsDraft }.respectedAgents);
      changeDraft("respectedAgents", currentItems.filter((v) => v !== value));
    },
    [status.rawSettings, settingsDraft, changeDraft],
  );

  const addRespect = useCallback(() => {
    const value = text(newRespect);
    if (!value) return;
    const currentItems = textList({ ...status.rawSettings, ...settingsDraft }.respectedAgents);
    if (!currentItems.includes(value)) changeDraft("respectedAgents", [...currentItems, value]);
    setNewRespect("");
  }, [newRespect, status.rawSettings, settingsDraft, changeDraft]);

  /**
   * Effective whitelist of `allowed`: the file's, overridden by the draft. The draft is always
   * built on top of the effective list, so what is saved from the catalog (short names) is
   * kept as is, just like in the web.
   */
  const userAllowed = [...new Set(textList({ ...status.rawSettings, ...settingsDraft }.allowed))];
  const hasToolsCatalog = status.shortTools !== null && status.shortTools.length > 0;
  const catalogShortNames = new Set(status.shortTools ?? []);
  /** Manual chips: whatever is neither a plugin-internal nor a short catalog name. */
  const allowedChips = userAllowed.filter(
    (v) => !INTERNAL_TOOL_NAMES.has(v) && (!hasToolsCatalog || !catalogShortNames.has(v)),
  );

  const removeAllowed = useCallback(
    (value: string) => {
      changeDraft("allowed", userAllowed.filter((v) => v !== value));
    },
    [userAllowed, changeDraft],
  );

  const addAllowed = useCallback(() => {
    const value = text(newAllowed);
    if (!value) return;
    if (!userAllowed.includes(value)) changeDraft("allowed", [...userAllowed, value]);
    setNewAllowed("");
  }, [newAllowed, userAllowed, changeDraft]);

  // ------------------------------------------------------------- derived values

  const effectiveSettings: Record<string, unknown> = {
    ...(status.rawSettings ?? {}),
    ...(settingsDraft ?? {}),
  };
  const settingsDirty =
    (settingsDraft !== null && Object.keys(settingsDraft).length > 0) || pairRows !== null;
  const canWrite = status.loadPhase === "ready" && status.configDir !== null && registered;
  /** The only thing missing to write is registering the folder, which the panel can do itself. */
  const canEnableWriting = status.loadPhase === "ready" && status.configDir !== null && hasSnapshot && !registered;
  const rules = Array.isArray(status.rulesDoc?.rules)
    ? (status.rulesDoc?.rules as Rule[])
    : [];
  const storedFallback = text(effectiveSettings.refusalFallback) || "auto";
  const effectiveFallback = storedFallback === "preguntar" ? "ask" : storedFallback; // legacy value
  // `cleanupAfter`: "never", "<n>d" or "<n>h"; while typing, the number may be empty.
  const cleanupParts = /^(\d*)([dh])$/.exec(text(effectiveSettings.cleanupAfter));
  const cleanupUnit = cleanupParts?.[2] ?? "never";
  const cleanupAmount = cleanupParts?.[1] ?? "30";
  const defaultProvider = text(effectiveSettings.provider);
  const defaultBrand = text(effectiveSettings.mark);
  const defaultReserve = text(effectiveSettings.defaultSubagent) || "executor";
  const defaultPairs = resolvedPairs(effectiveSettings);
  const fallbackOptions = [
    { value: "auto", label: t("fallbackAuto") },
    { value: "ask", label: t("fallbackAsk") },
    { value: "off", label: t("fallbackOff") },
  ];
  const ruleTypeOptions = [
    { value: "agent", label: t("useProfile") },
    { value: "model", label: t("changeModelOnly") },
    { value: "external", label: t("goToProvider") },
  ];
  const contextOptions = [
    { value: "brief", label: t("brief") },
    { value: "full", label: t("full") },
  ];

  // Dropdowns with the catalog (models and agents read from opencode.json and agents/):
  // same suggestions as the web (datalists) but with T3's native Select. The current value
  // is always added so it is not lost if it is not in the catalog.
  const agentOptions = (current: string): Array<{ value: string; label: string }> => {
    // With no agents read from agents/ (unreadable folder), the locals from destinations.json are offered.
    const source =
      status.catalog.agents.length > 0
        ? status.catalog.agents
        : (status.destinations?.local ?? [])
            .filter((l) => text(l.agent))
            .map((l) => ({ name: text(l.agent), model: text(l.model) }));
    const list = source.map((a) => ({
      value: a.name,
      label: a.model ? `${a.name} — ${a.model}` : a.name,
    }));
    if (current && !list.some((o) => o.value === current)) list.unshift({ value: current, label: current });
    return list;
  };
  const modelOptions = (current: string): Array<{ value: string; label: string }> => {
    const list = status.catalog.models.map((m) => ({ value: m, label: m }));
    if (current && !list.some((o) => o.value === current)) list.unshift({ value: current, label: current });
    return list;
  };
  /** Models without provider (ids) for the pairs: the plugin pairs by model id. */
  const pairModelOptions = (current: string): Array<{ value: string; label: string }> => {
    const ids = [
      ...new Set(status.catalog.models.map((m) => (m.includes("/") ? m.slice(m.indexOf("/") + 1) : m))),
    ].sort();
    const list = ids.map((id) => ({ value: id, label: id }));
    if (current && !list.some((o) => o.value === current)) list.unshift({ value: current, label: current });
    return list;
  };
  /** External destinations: destinations.json plus whatever T3 has now and is not there yet. */
  const externalDestinations = (): Array<{ provider: string; model: string; label: string }> => {
    const list = (status.destinations?.external ?? [])
      .map((e) => ({ provider: text(e.providerInstanceId), model: text(e.model), label: text(e.label) || text(e.model) }))
      .filter((e) => e.provider);
    const known = new Set(list.map((e) => `${e.provider}/${e.model}`.toLowerCase()));
    for (const m of t3Models) {
      if (m.legacy || m.driver === "opencode" || known.has(`${m.provider}/${m.model}`.toLowerCase())) continue;
      list.push({ provider: m.provider, model: m.model, label: m.label });
    }
    return list;
  };
  /** «Delegate to»: a single dropdown with T3 providers, profiles and models ("type|destination"). */
  const delegateToOptions = (): Array<{ value: string; label: string }> => {
    const list: Array<{ value: string; label: string }> = [{ value: "", label: t("chooseDelegateTo") }];
    const providers: string[] = [];
    for (const e of externalDestinations()) {
      if (!providers.includes(e.provider)) providers.push(e.provider);
      list.push({ value: `external|${e.provider}/${e.model}`, label: `${providerName(e.provider)} · ${e.label}` });
    }
    for (const prov of providers) {
      list.push({ value: `external|${prov}/`, label: `${providerName(prov)} · ${t("defaultModel")}` });
    }
    for (const a of agentOptions("")) list.push({ value: `agent|${a.value}`, label: `${t("profileOption")}: ${a.label}` });
    for (const m of status.catalog.models) list.push({ value: `model|${m}`, label: `${t("modelOption")}: ${m}` });
    list.push({ value: OTHER_PANEL, label: t("otherTypeIt") });
    return list;
  };
  /** Conversation model: OpenCode's (abliterated first), those of every other T3 provider, and «Other…». */
  const conversationModelOptions = (): Array<{ value: string; label: string }> => {
    // OpenCode's slugs already carry their provider ("refuseless/…"), like those in opencode.json.
    const models = [...new Set([...status.catalog.models, ...t3Models.filter((m) => m.driver === "opencode").map((m) => m.model)])];
    const order = [...models.filter((m) => /abliterated/i.test(m)), ...models.filter((m) => !/abliterated/i.test(m))];
    return [
      { value: "", label: t("chooseConversationModel") },
      ...order.map((m) => ({ value: m, label: m })),
      ...t3Models
        .filter((m) => m.driver !== "opencode")
        .map((m) => ({ value: `${m.provider}/${m.model}`, label: `${providerName(m.provider)} · ${m.label}` })),
      { value: OTHER_PANEL, label: t("otherTypeIt") },
    ];
  };
  /** Paired profile of a model (Settings), or the fallback subagent. "" without a model. */
  const pairOfModel = (model: string): string => {
    const m = model.trim().toLowerCase();
    if (!m) return "";
    const bareModel = m.includes("/") ? m.slice(m.indexOf("/") + 1) : m;
    const pair = defaultPairs.find(([k]) => k.toLowerCase() === bareModel);
    return pair ? pair[1] : defaultReserve;
  };
  /**
   * What is deduced from the destination: with another provider (no abliterated twin) Plan B becomes
   * the model's paired profile, unless the user chose another. When going back to a profile or a
   * model, that automatic Plan B is removed (there the destination's abliterated twin applies).
   */
  const withAutomatic = (r: RuleEditor): RuleEditor => {
    const current = r.fallback.trim();
    const auto = r.autoFallback ?? "";
    if (current && !(auto && current === auto)) return { ...r, autoFallback: "" };
    const pair = r.type === "external" ? pairOfModel(r.model) : "";
    const added = pair ? `agent:${pair}` : "";
    return { ...r, fallback: added, autoFallback: added };
  };

  /** A rule's Plan B: automatic (empty) or a catalog destination (agent/model/external). */
  const planBOptions = (current: string): Array<{ value: string; label: string }> => {
    const list: Array<{ value: string; label: string }> = [{ value: "", label: t("planBAutomatic") }];
    for (const a of agentOptions("")) list.push({ value: `agent:${a.value}`, label: `agent:${a.value}` });
    for (const m of status.catalog.models) list.push({ value: `model:${m}`, label: `model:${m}` });
    for (const e of externalDestinations()) {
      list.push({ value: `external:${e.provider}/${e.model}`, label: `external:${e.provider}/${e.model}` });
    }
    if (current && !list.some((o) => o.value === current)) list.unshift({ value: current, label: current });
    return list;
  };

  // ------------------------------------------------------------- tabs

  /** Keyboard navigation of the tab bar (like in the web interface). */
  const onTabKeyDown = useCallback((event: ReactKeyboardEvent, index: number) => {
    let destination: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") destination = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      destination = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") destination = 0;
    else if (event.key === "End") destination = TABS.length - 1;
    const next = destination === null ? undefined : TABS[destination]?.id;
    if (next === undefined) return;
    event.preventDefault();
    setTab(next);
    document.getElementById(`tab-deleg-${next}`)?.focus();
  }, []);

  // ------------------------------------------------------------- render

  if (status.loadPhase === "offline") {
    return (
      <Empty>
        <Waypoints aria-hidden className="size-8 text-muted-foreground/60" />
        <EmptyHeader>
          <EmptyTitle>{t("delegations")}</EmptyTitle>
          <EmptyDescription>{t("serverNotConnected")}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            <RotateCwIcon className="size-3.5" />
            {t("retry")}
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  if (status.loadPhase === "loading") {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner />
      </div>
    );
  }

  /** Content of each tab: only the active one is rendered (less scrolling than a single column). */
  const closedPlans = status.plans.filter((p) => isPlanClosed(p));
  const visiblePlans = showClosedPlans
    ? status.plans
    : status.plans.filter((p) => !isPlanClosed(p));
  const sections: Record<TabId, ReactNode> = {
    rules: (
      <Section title={t("tabRules")} description={t("rulesDesc")}>
        <div className="flex flex-wrap items-center gap-1.5">
          <Label>{rules.length}</Label>
          <Button
            size="sm"
            disabled={(!canWrite && !canEnableWriting) || busy || status.ruleError !== null}
            onClick={canWrite ? openNewRule : () => setAskingWritingForRule(true)}
          >
            <PlusIcon className="size-3.5" />
            {t("newRule")}
          </Button>
          <Button size="sm" variant="outline" onClick={checkRules} disabled={status.ruleError !== null}>
            {t("checkRules")}
          </Button>
          <Button size="sm" variant="outline" onClick={exportRulesPanel} disabled={status.ruleError !== null}>
            {t("exportButton")}
          </Button>
          <label className="inline-flex cursor-pointer items-center rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted/50">
            {t("importButton")}
            <input
              type="file"
              accept="application/json,.json"
              className="hidden"
              disabled={!canWrite || busy || status.ruleError !== null}
              onChange={(event) => {
                const fileName = event.target.files?.[0];
                event.target.value = "";
                if (!fileName) return;
                const reader = new FileReader();
                reader.onload = () => void importRulesPanel(String(reader.result ?? ""));
                reader.onerror = () => setNotice({ type: "error", text: t("invalidFile") });
                reader.readAsText(fileName);
              }}
            />
          </label>
        </div>

        {askingWritingForRule && canEnableWriting ? (
          <div className="flex flex-col gap-2 rounded-md border border-primary/40 bg-muted/30 p-2">
            <p className="text-xs text-foreground">{t("enableWritingForRule")}</p>
            <span className="truncate font-mono text-[11px] text-muted-foreground">{status.configDir}</span>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={busy} onClick={() => void enableWritingAndCreateRule()}>
                {t("enableAndContinue")}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setAskingWritingForRule(false)}>
                {t("cancel")}
              </Button>
            </div>
          </div>
        ) : null}

        {editingRule !== null ? (
          <div className="flex flex-col gap-1.5 rounded-md border border-primary/40 bg-muted/30 p-2">
            <span className="text-xs font-medium text-foreground">
              {editingRule.id ? `${t("editRule")} ${editingRule.id}` : t("newRule")}
            </span>
            {(() => {
              // Conversation model: dropdown; «Other…» opens the free field.
              const model = editingRule.model.trim();
              const options = conversationModelOptions();
              const inList = options.some((o) => o.value === model && o.value !== "" && o.value !== OTHER_PANEL);
              const isFree = editingRule.manualModel === true || (model !== "" && !inList) || options.length <= 2;
              // Only OpenCode (plugin) and Claude Code (hook) can block the work tools.
              const advisory = t3Models.some(
                (m) => `${m.provider}/${m.model}` === model && m.driver !== "opencode" && m.driver !== "claudeAgent",
              );
              return (
                <label className="flex flex-col gap-0.5">
                  <span className="text-[11px] text-muted-foreground">{t("conversationModel")}</span>
                  <Dropdown
                    value={isFree ? OTHER_PANEL : model}
                    options={options}
                    isDisabled={busy}
                    ariaLabel={t("chooseModel")}
                    className="w-full"
                    onSettingChange={(value) =>
                      setEditingRule((prior) =>
                        prior
                          ? value === OTHER_PANEL
                            ? { ...prior, manualModel: true }
                            : withAutomatic({ ...prior, manualModel: false, model: value })
                          : prior,
                      )
                    }
                  />
                  {isFree ? (
                    <input
                      className="h-6 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                      value={editingRule.model}
                      list="deleg-list-models"
                      placeholder={t("conversationModelPlaceholder")}
                      disabled={busy}
                      onChange={(event) =>
                        setEditingRule((prior) =>
                          prior ? withAutomatic({ ...prior, model: event.target.value }) : prior,
                        )
                      }
                      aria-label={t("conversationModel")}
                    />
                  ) : null}
                  {advisory ? <span className="text-[11px] text-muted-foreground">{t("originAdvisory")}</span> : null}
                </label>
              );
            })()}
            {(() => {
              // «Delegate to»: a single dropdown; the shape (type) is deduced from what is chosen.
              const options = delegateToOptions();
              const destination = editingRule.destination.trim();
              const key = `${editingRule.type}|${destination}`;
              const inList = options.some((o) => o.value === key);
              const manual = editingRule.manual === true || (destination !== "" && !inList);
              const value = manual ? OTHER_PANEL : destination ? key : "";
              const shapeHelp =
                editingRule.type === "model"
                  ? t("typeModelHelp")
                  : editingRule.type === "external"
                    ? t("typeExternalHelp")
                    : t("typeAgentHelp");
              return (
                <>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[11px] text-muted-foreground">{t("delegateTo")}</span>
                    <Dropdown
                      value={value}
                      options={options}
                      isDisabled={busy}
                      ariaLabel={t("delegateTo")}
                      className="w-full"
                      onSettingChange={(chosen) =>
                        setEditingRule((prior) => {
                          if (!prior) return prior;
                          if (chosen === OTHER_PANEL) return { ...prior, manual: true };
                          if (!chosen) return { ...prior, manual: false, destination: "" };
                          const cut = chosen.indexOf("|");
                          const type = chosen.slice(0, cut);
                          return withAutomatic({
                            ...prior,
                            manual: false,
                            type: type === "model" || type === "external" ? type : "agent",
                            destination: chosen.slice(cut + 1),
                          });
                        })
                      }
                    />
                  </label>
                  <p className="text-[11px] text-muted-foreground">
                    {destination || manual ? `${t(ruleTypeKey(editingRule.type))}: ${shapeHelp}` : t("delegateToHelp")}
                  </p>
                  {manual ? (
                    <div className="flex flex-col gap-1 rounded-md border border-dashed border-input p-1.5">
                      <label className="flex items-center gap-1.5">
                        <span className="text-[11px] text-muted-foreground">{t("type")}</span>
                        <Dropdown
                          value={editingRule.type}
                          options={ruleTypeOptions}
                          isDisabled={busy}
                          ariaLabel={t("type")}
                          className="w-44"
                          onSettingChange={(v) =>
                            setEditingRule((prior) =>
                              prior
                                ? withAutomatic({
                                    ...prior,
                                    type: v === "model" || v === "external" ? v : "agent",
                                  })
                                : prior,
                            )
                          }
                        />
                      </label>
                      <input
                        className="h-6 min-w-0 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                        value={editingRule.destination}
                        list={editingRule.type === "agent" ? "deleg-list-agents" : "deleg-list-models"}
                        placeholder={
                          editingRule.type === "agent"
                            ? t("destinationPlaceholder")
                            : editingRule.type === "model"
                              ? "refuseless/deepseek-v4.1-flash-fast"
                              : "claudeAgent/"
                        }
                        disabled={busy}
                        onChange={(event) =>
                          setEditingRule((prior) => (prior ? { ...prior, destination: event.target.value } : prior))
                        }
                        aria-label={t("manualDestination")}
                      />
                      <p className="text-[11px] text-muted-foreground">
                        {editingRule.type === "model"
                          ? t("destinationModelHelp")
                          : editingRule.type === "external"
                            ? t("destinationExternalHelp")
                            : t("destinationAgentHelp")}
                      </p>
                    </div>
                  ) : null}
                </>
              );
            })()}
            {editingRule.type === "external" ? (
              <label className="flex items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">{t("context")}</span>
                <Dropdown
                  value={editingRule.context}
                  options={contextOptions}
                  isDisabled={busy}
                  ariaLabel={t("context")}
                  className="w-24"
                  onSettingChange={(value) =>
                    setEditingRule((prior) =>
                      prior ? { ...prior, context: value === "full" ? "full" : "brief" } : prior,
                    )
                  }
                />
              </label>
            ) : null}
            {(() => {
              // Destination suggestion (like the web): known pair or fallback subagent.
              const model = editingRule.model.trim().toLowerCase();
              let sug = "";
              if (editingRule.type === "external") sug = "claudeAgent/";
              else if (model) {
                const bareModel = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
                const pair = defaultPairs.find(([m]) => m.toLowerCase() === bareModel);
                const agent = pair ? pair[1] : defaultReserve;
                if (editingRule.type === "agent") sug = agent;
                else {
                  const info = agentByNamePanel(status.catalog, agent);
                  sug = info?.model ?? "";
                }
              }
              if (!sug || sug === editingRule.destination.trim()) return null;
              // With a destination already chosen from the list the suggestion is redundant.
              const sugInList = delegateToOptions().some(
                (o) => o.value === `${editingRule.type}|${editingRule.destination.trim()}`,
              );
              if (editingRule.destination.trim() && sugInList && !editingRule.manual) return null;
              return (
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  <span>
                    {t("suggestion")}: <code className="font-mono text-foreground">{sug}</code>
                  </span>
                  <button
                    type="button"
                    className="text-primary underline"
                    onClick={() =>
                      setEditingRule((prior) => (prior ? { ...prior, destination: sug } : prior))
                    }
                  >
                    {t("useSuggestion")} {sug}
                  </button>
                </div>
              );
            })()}
            {(() => {
              const planB = planBOfPanel(editingRule.type, editingRule.destination, "", status.catalog);
              if (planB.origin !== "auto" || planB.value === editingRule.fallback.trim()) return null;
              return (
                <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  <span>
                    {t("suggestion")}: <code className="font-mono text-foreground">{planB.value}</code> —{" "}
                    {t("abliteratedTwinOf")}.
                  </span>
                  <button
                    type="button"
                    className="text-primary underline"
                    onClick={() =>
                      setEditingRule((prior) => (prior ? { ...prior, fallback: planB.value } : prior))
                    }
                  >
                    {t("useSuggestion")} {planB.value}
                  </button>
                </div>
              );
            })()}
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-muted-foreground">{t("planB")}</span>
              <div className="flex items-center gap-1">
                <input
                  className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                  value={editingRule.fallback}
                  list="deleg-list-destinations"
                  placeholder={t("planBPlaceholder")}
                  disabled={busy}
                  onChange={(event) =>
                    setEditingRule((prior) => (prior ? { ...prior, fallback: event.target.value } : prior))
                  }
                  aria-label={t("planB")}
                />
                <Dropdown
                  value={editingRule.fallback}
                  options={planBOptions(editingRule.fallback)}
                  isDisabled={busy}
                  ariaLabel={t("planB")}
                  className="w-44"
                  onSettingChange={(value) =>
                    setEditingRule((prior) => (prior ? { ...prior, fallback: value } : prior))
                  }
                />
              </div>
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-muted-foreground">{t("note")}</span>
              <input
                className="h-6 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                value={editingRule.note}
                placeholder={t("notePlaceholder")}
                disabled={busy}
                onChange={(event) =>
                  setEditingRule((prior) => (prior ? { ...prior, note: event.target.value } : prior))
                }
                aria-label={t("note")}
              />
            </label>
            <ToggleSwitch
              label={t("enabled")}
              value={editingRule.enabled}
              isDisabled={busy}
              onSettingChange={(value) =>
                setEditingRule((prior) => (prior ? { ...prior, enabled: value } : prior))
              }
            />
            <p className="rounded-md border border-border bg-background px-2 py-1 text-[11px] text-muted-foreground">
              <strong className="text-foreground">{t("preview")}:</strong> {t("whenYouUse")}{" "}
              <span className="font-mono text-foreground">
                {editingRule.model.trim() || t("pickModelHint")}
              </span>
              , {t("workWillGoTo")}{" "}
              <span className="font-mono text-foreground">
                {delegateToOptions().find(
                  (o) => o.value === `${editingRule.type}|${editingRule.destination.trim()}`,
                )?.label ||
                  editingRule.destination.trim() ||
                  t("pickDestinationHint")}
              </span>{" "}
              ({t(ruleTypeKey(editingRule.type))}).
              {editingRule.type === "external" ? ` ${t("receivesTaskInMode")} ${editingRule.context}.` : ""}{" "}
              {(() => {
                const pb = editingRule.fallback.trim()
                  ? normalizePlanBPanel(editingRule.fallback) ?? editingRule.fallback
                  : planBOfPanel(editingRule.type, editingRule.destination, "", status.catalog).value;
                if (pb) {
                  return `${editingRule.type === "external" ? t("ifProviderUnavailable") : t("ifUnavailable")} ${pb}.`;
                }
                if (editingRule.type === "external") return `${t("noPlanBFallback")} ${defaultReserve}.`;
                return "";
              })()}{" "}
              {editingRule.enabled ? "" : t("ruleIsOff")}
            </p>
            {ruleErrors.length > 0 ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-foreground">
                <strong>{t("fixAndSaveAgain")}</strong>
                <ul className="list-disc pl-4">
                  {ruleErrors.map((p, i) => (
                    <li key={i}>{p}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="flex justify-end gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setEditingRule(null);
                  setRuleErrors([]);
                }}
              >
                {t("cancel")}
              </Button>
              <Button size="sm" disabled={busy || !canWrite} onClick={() => void saveRulePanel()}>
                {editingRule.id ? t("saveChanges") : t("createRule")}
              </Button>
            </div>
          </div>
        ) : null}

        {status.ruleError !== null ? (
          <Note>{`delegations.json: ${status.ruleError}`}</Note>
        ) : rules.length === 0 ? (
          <Note>{t("noRules")}</Note>
        ) : (
          <div className="flex flex-col gap-1">
            <div className="grid grid-cols-[auto_1fr_1fr_auto] gap-1 px-2 text-[10px] font-medium text-muted-foreground">
              <span>{t("columnEnabled")}</span>
              <span>{t("columnModel")}</span>
              <span>{t("columnDestination")}</span>
              <span>{t("columnActions")}</span>
            </div>
            <ul className="flex flex-col gap-1">
              {rules.map((rule, index) => {
                const nowEnabled = rule.enabled !== false;
                const ruleId = text(rule.id) || `#${index + 1}`;
                const ruleType = text(rule.type).toLowerCase();
                const planB = planBOfPanel(
                  ruleType,
                  text(rule.destination),
                  text((rule as { fallback?: unknown }).fallback) ||
                    text((rule as { fallback?: unknown }).fallback),
                  status.catalog,
                );
                return (
                  <li
                    key={ruleId}
                    className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Label>{ruleId}</Label>
                          <span className="truncate text-xs text-foreground">{text(rule.model)}</span>
                        </div>
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Label>{t(ruleTypeKey(ruleType))}</Label>
                          <span aria-hidden>→</span>
                          <span className="truncate font-mono">{text(rule.destination)}</span>
                          {text(rule.context) ? <Label>{text(rule.context)}</Label> : null}
                          {planB.value ? (
                            <span className="truncate font-mono" title={planB.origin === "auto" ? t("planBAuto") : t("planBRule")}>
                              {planB.value}
                              {planB.origin === "auto" ? <Label>auto</Label> : null}
                            </span>
                          ) : null}
                        </div>
                        {text((rule as { note?: unknown }).note) ? (
                          <span className="text-[11px] text-muted-foreground">
                            {text((rule as { note?: unknown }).note)}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-1">
                        <Switch
                          size="sm"
                          checked={nowEnabled}
                          disabled={!canWrite || busy}
                          onCheckedChange={() => void toggleRule(index)}
                          aria-label={t("toggleRule")}
                        />
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={!canWrite || busy || status.ruleError !== null}
                          onClick={() => openEditRule(rule)}
                          aria-label={`${t("editRule")} ${ruleId}`}
                          title={t("editRule")}
                        >
                          <PencilIcon className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={!canWrite || busy || status.ruleError !== null}
                          onClick={() => void deleteRulePanel(ruleId)}
                          aria-label={`${t("deleteRule")} ${ruleId}`}
                          title={deleteRuleId === ruleId ? t("confirmDeleteRule") : t("deleteRule")}
                        >
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* Default rows: pairs and brand -> fallback subagent (like the web) */}
        <div className="mt-1 flex flex-col gap-1 rounded-md border border-border p-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">{t("defaultLabel")}</span>
            <Button size="sm" variant="ghost" onClick={() => setTab("settings")}>
              {t("changeInSettings")}
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {effectiveSettings.enabled === false
              ? t("offRightNow")
              : `${t("defaultSubtitle")}${defaultProvider ? `, ${t("onlyWithModelsFrom")} ${defaultProvider}` : ""}`}
          </p>
          {defaultPairs.length === 0 && !defaultBrand ? (
            <span className="text-[11px] text-muted-foreground">{t("noDefaultBehavior")}</span>
          ) : (
            <ul className="flex flex-col gap-1">
              {defaultPairs.map(([modelId, agent]) => {
                const full = `${defaultProvider ? `${defaultProvider}/` : ""}${modelId}`;
                const substitute = rules.find(
                  (r) =>
                    r.enabled !== false &&
                    [full.toLowerCase(), modelId.toLowerCase()].includes(text(r.model).toLowerCase()),
                );
                const agentExists = agentByNamePanel(status.catalog, agent);
                return (
                  <li key={modelId} className="flex flex-col gap-0.5 rounded border border-border/60 px-1.5 py-1 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-foreground">{full}</span>
                      <span className="truncate font-mono text-muted-foreground">{agent}</span>
                    </div>
                    <span className="text-muted-foreground">
                      {substitute ? (
                        <strong className="text-foreground">
                          {t("replacedByYourRule")} {text(substitute.id)}.
                        </strong>
                      ) : (
                        <>
                          {t("itsPair")}
                          {status.catalog.agents.length > 0 && !agentExists
                            ? ` ${t("agentFileMissingWarning").replace("{agent}", agent)}`
                            : ""}
                        </>
                      )}
                    </span>
                  </li>
                );
              })}
              {defaultBrand ? (
                <li className="flex flex-col gap-0.5 rounded border border-border/60 px-1.5 py-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-foreground">
                      {t("anyOtherModel")} {defaultProvider ? `${t("onlyWithModelsFrom")} ${defaultProvider}` : ""}{" "}
                      “{defaultBrand}” {t("inItsName")}
                    </span>
                    <span className="truncate font-mono text-muted-foreground">{defaultReserve}</span>
                  </div>
                  <span className="text-muted-foreground">{t("genericFallback")}</span>
                </li>
              ) : null}
            </ul>
          )}
        </div>
      </Section>
    ),

    settings: (
      <Section title={t("tabSettings")} description={t("settingsDesc")}>
        <form
          className="mb-2 flex flex-col gap-1.5 rounded-md border border-border p-2"
          onSubmit={(event) => {
            event.preventDefault();
            void sendKey();
          }}
        >
          <span className="text-xs font-medium text-foreground">{t("keyTitle")}</span>
          <p className="text-[11px] text-muted-foreground">{t("keyHelp")}</p>
          <div className="flex items-center gap-1">
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
              value={keyDraft}
              disabled={!canWrite || busy || keyChecking}
              onChange={(event) => setKeyDraft(event.target.value)}
              aria-label={t("keyTitle")}
            />
            <Button type="submit" size="sm" disabled={!canWrite || busy || keyChecking || keyDraft.trim() === ""}>
              {t("keySave")}
            </Button>
          </div>
          <p role="status" className={`text-[11px] ${keyOutcome?.phase === "error" ? "text-destructive" : "text-muted-foreground"}`}>
            {keyOutcome?.message ?? (keyStored === null ? "" : t(keyStored ? "keyStored" : "keyMissing"))}
          </p>
        </form>
        {status.settingsError !== null ? (
          <Note>{`abliterated-optimizer.json: ${status.settingsError}`}</Note>
        ) : (
          <div className="flex flex-col gap-1">
            <p className="text-[11px] text-muted-foreground">{t("settingsIntro")}</p>
            <ToggleSwitch
              label={t("delegationEnabled")}
              value={effectiveSettings.enabled !== false}
              isDisabled={!canWrite || busy || savingSetting}
              help={t("enabledHelp")}
              onSettingChange={(value) => changeSettingAndSave("enabled", value)}
            />
            <ToggleSwitch
              label={t("askDestination")}
              value={isBoolean(effectiveSettings.askDestination)}
              isDisabled={!canWrite || busy || savingSetting}
              help={t("askDestinationHelp")}
              onSettingChange={(value) => changeSettingAndSave("askDestination", value)}
            />
            <ToggleSwitch
              label={t("planBeforeExecuting")}
              value={isBoolean(effectiveSettings.alwaysPlan)}
              isDisabled={!canWrite || busy || savingSetting}
              help={t("planningHelp")}
              onSettingChange={(value) => changeSettingAndSave("alwaysPlan", value)}
            />
            <ToggleSwitch
              label={t("planParallel")}
              value={effectiveSettings.parallelPlan !== false}
              isDisabled={!canWrite || busy || savingSetting}
              help={t("planParallelHelp")}
              onSettingChange={(value) => changeSettingAndSave("parallelPlan", value)}
            />
            <ToggleSwitch
              label={t("planT3Threads")}
              value={effectiveSettings.planT3Threads !== false}
              isDisabled={!canWrite || busy || savingSetting}
              help={t("planT3ThreadsHelp")}
              onSettingChange={(value) => changeSettingAndSave("planT3Threads", value)}
            />
            <ToggleSwitch
              label={t("autoUi")}
              value={effectiveSettings.autoUi !== false}
              isDisabled={!canWrite || busy || savingSetting}
              onSettingChange={(value) => changeSettingAndSave("autoUi", value)}
            />
            <ToggleSwitch
              label={t("openUi")}
              value={isBoolean(effectiveSettings.openUi)}
              isDisabled={!canWrite || busy || savingSetting}
              onSettingChange={(value) => changeSettingAndSave("openUi", value)}
            />
            <ToggleSwitch
              label={t("stopWithOpenCode")}
              value={effectiveSettings.stopWithT3 !== false}
              isDisabled={!canWrite || busy || savingSetting}
              onSettingChange={(value) => changeSettingAndSave("stopWithT3", value)}
            />
            <div className="flex flex-col py-1">
              <label className="flex items-center justify-between gap-3">
                <span className="text-xs text-foreground">{t("planBRejection")}</span>
                <Dropdown
                  value={effectiveFallback}
                  options={fallbackOptions}
                  isDisabled={!canWrite || busy || savingSetting}
                  ariaLabel={t("planBRejection")}
                  className="w-64"
                  onSettingChange={(value) => changeDraft("refusalFallback", value)}
                />
              </label>
              <p className="text-[11px] text-muted-foreground">{t("fallbackHelp")}</p>
            </div>
            <div className="flex flex-col py-1">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-foreground">{t("cleanup")}</span>
                <div className="flex items-center gap-1">
                  {cleanupUnit !== "never" ? (
                    <input
                      type="number"
                      min={1}
                      step={1}
                      className="h-6 w-16 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                      value={cleanupAmount}
                      disabled={!canWrite || busy || savingSetting}
                      onChange={(event) => changeDraft("cleanupAfter", `${event.target.value.trim()}${cleanupUnit}`)}
                      aria-label={t("cleanupAmount")}
                    />
                  ) : null}
                  <Dropdown
                    value={cleanupUnit}
                    options={[
                      { value: "never", label: t("cleanupNever") },
                      { value: "d", label: t("cleanupDays") },
                      { value: "h", label: t("cleanupHours") },
                    ]}
                    isDisabled={!canWrite || busy || savingSetting}
                    ariaLabel={t("cleanup")}
                    className="w-44"
                    onSettingChange={(value) =>
                      changeDraft("cleanupAfter", value === "never" ? "never" : `${cleanupAmount}${value}`)
                    }
                  />
                </div>
              </div>
              <p className="text-[11px] text-muted-foreground">{t("cleanupHelp")}</p>
            </div>
            <div className="flex flex-col py-1">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-foreground">{t("providerAndBrand")}</span>
                <div className="flex items-center gap-1">
                  <input
                    className="h-6 w-28 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                    value={text(effectiveSettings.provider)}
                    disabled={!canWrite || busy}
                    onChange={(event) => changeDraft("provider", event.target.value)}
                    aria-label={t("provider")}
                    placeholder={t("provider")}
                  />
                  <input
                    className="h-6 w-24 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                    value={text(effectiveSettings.mark)}
                    disabled={!canWrite || busy}
                    onChange={(event) => changeDraft("mark", event.target.value)}
                    aria-label={t("brand")}
                    placeholder={t("brand")}
                  />
                </div>
              </div>
              <p className="text-[11px] text-muted-foreground">{t("brandHelp")} {t("providerHelp")}</p>
            </div>
            <div className="flex flex-col py-1">
              <label className="flex items-center justify-between gap-3">
                <span className="text-xs text-foreground">{t("fallbackSubagent")}</span>
                {status.catalog.agents.length > 0 ? (
                  <Dropdown
                    value={defaultReserve}
                    options={agentOptions(defaultReserve)}
                    isDisabled={!canWrite || busy || savingSetting}
                    ariaLabel={t("fallbackSubagent")}
                    className="w-56"
                    onSettingChange={(value) => changeDraft("defaultSubagent", value)}
                  />
                ) : (
                  <input
                    className="h-6 w-36 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                    value={text(effectiveSettings.defaultSubagent)}
                    list="deleg-list-agents"
                    disabled={!canWrite || busy}
                    onChange={(event) => changeDraft("defaultSubagent", event.target.value)}
                    aria-label={t("fallbackSubagent")}
                  />
                )}
              </label>
              <p className="text-[11px] text-muted-foreground">{t("subagentHelp")}</p>
            </div>

            {/* Pairs: abliterated model -> its subagent (row editor, like in the web) */}
            <div className="mt-1 flex flex-col gap-1.5 rounded-md border border-border p-2">
              <span className="text-xs font-medium text-foreground">{t("pairsTitle")}</span>
              <p className="text-[11px] text-muted-foreground">{t("pairsHelp")}</p>
              {pairRowsView.length === 0 ? (
                <span className="text-[11px] text-muted-foreground">{t("noPairs")}</span>
              ) : null}
              {pairRowsView.map((row, index) => (
                <div key={index} className="flex items-center gap-1">
                  {status.catalog.models.length > 0 ? (
                    <Dropdown
                      value={row.model}
                      options={pairModelOptions(row.model)}
                      isDisabled={!canWrite || busy || savingSetting}
                      ariaLabel={t("pairModel")}
                      className="min-w-0 flex-1"
                      onSettingChange={(value) => changePairRow(index, "model", value)}
                    />
                  ) : (
                    <input
                      className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                      value={row.model}
                      placeholder="qwen4-35b-abliterated"
                      disabled={!canWrite || busy}
                      onChange={(event) => changePairRow(index, "model", event.target.value)}
                      aria-label={t("pairModel")}
                    />
                  )}
                  <span aria-hidden className="text-xs text-muted-foreground">
                    →
                  </span>
                  {status.catalog.agents.length > 0 ? (
                    <Dropdown
                      value={row.agent}
                      options={agentOptions(row.agent)}
                      isDisabled={!canWrite || busy || savingSetting}
                      ariaLabel={t("pairAgent")}
                      className="min-w-0 flex-1"
                      onSettingChange={(value) => changePairRow(index, "agent", value)}
                    />
                  ) : (
                    <input
                      className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                      value={row.agent}
                      list="deleg-list-agents"
                      placeholder="executor-qwen4"
                      disabled={!canWrite || busy}
                      onChange={(event) => changePairRow(index, "agent", event.target.value)}
                      aria-label={t("pairAgent")}
                    />
                  )}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={!canWrite || busy}
                    onClick={() => removePairRow(index)}
                    aria-label={t("removePair")}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              ))}
              <div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canWrite || busy}
                  onClick={addPairRow}
                >
                  <PlusIcon className="size-3.5" />
                  {t("addPair")}
                </Button>
              </div>
            </div>

            {/* Agents that are left alone (chips, like in the web) */}
            <div className="mt-1 flex flex-col gap-1.5 rounded-md border border-border p-2">
              <span className="text-xs font-medium text-foreground">{t("untouchedAgents")}</span>
              <p className="text-[11px] text-muted-foreground">{t("respectHelp")}</p>
              <div className="flex flex-wrap gap-1">
                {respectList.length === 0 ? (
                  <span className="text-[11px] text-muted-foreground">{t("none")}</span>
                ) : (
                  respectList.map((value) => (
                    <span
                      key={value}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                    >
                      {value}
                      <button
                        type="button"
                        className="text-muted-foreground hover:text-foreground"
                        disabled={!canWrite || busy}
                        onClick={() => removeRespect(value)}
                        aria-label={`${t("remove")} ${value}`}
                      >
                        <XIcon className="size-3" />
                      </button>
                    </span>
                  ))
                )}
              </div>
              {status.catalog.agents.some((a) => !respectList.includes(a.name)) ? (
                <Dropdown
                  value=""
                  options={[
                    { value: "", label: t("chooseAgent") },
                    ...agentOptions("").filter((o) => !respectList.includes(o.value)),
                  ]}
                  isDisabled={!canWrite || busy || savingSetting}
                  ariaLabel={t("chooseAgent")}
                  className="w-56"
                  onSettingChange={(value) => {
                    if (!value) return;
                    const currentItems = textList({ ...status.rawSettings, ...settingsDraft }.respectedAgents);
                    if (!currentItems.includes(value)) changeDraft("respectedAgents", [...currentItems, value]);
                  }}
                />
              ) : null}
              <div className="flex items-center gap-1">
                <input
                  className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                  value={newRespect}
                  list="deleg-list-agents"
                  placeholder="reviewer"
                  disabled={!canWrite || busy}
                  onChange={(event) => setNewRespect(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addRespect();
                    }
                  }}
                  aria-label={t("protectedAgent")}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canWrite || busy || !text(newRespect)}
                  onClick={addRespect}
                >
                  <PlusIcon className="size-3.5" />
                  {t("add")}
                </Button>
              </div>
            </div>

            {/* Allowed tools: fixed internal ones + manual chips (like in the web) */}
            <div className="mt-1 flex flex-col gap-1.5 rounded-md border border-border p-2">
              <span className="text-xs font-medium text-foreground">{t("allowedTools")}</span>
              <p className="text-[11px] text-muted-foreground">{t("toolsHelp")}</p>
              {status.toolsError !== null ? (
                <span className="text-[11px] text-destructive">
                  {`tools-catalog.json: ${status.toolsError}`}
                </span>
              ) : null}
              {hasToolsCatalog ? (
                <div className="flex flex-col gap-0.5">
                  {INTERNAL_ALLOWED.map((short) => (
                    <div key={short} className="flex items-center gap-1.5 text-[11px]">
                      <Checkbox checked disabled aria-label={short} />
                      <span className="font-mono text-muted-foreground">{short}</span>
                    </div>
                  ))}
                  <span className="text-[11px] text-muted-foreground">{t("pluginToolsFixed")}</span>
                </div>
              ) : (
                <span className="text-[11px] text-muted-foreground">{t("noToolsCatalog")}</span>
              )}
              <div className="flex flex-wrap gap-1">
                {allowedChips.map((value) => (
                  <span
                    key={value}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    {value}
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      disabled={!canWrite || busy}
                      onClick={() => removeAllowed(value)}
                      aria-label={`${t("remove")} ${value}`}
                    >
                      <XIcon className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
              <div className="flex items-center gap-1">
                <input
                  className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                  value={newAllowed}
                  placeholder="task"
                  disabled={!canWrite || busy}
                  onChange={(event) => setNewAllowed(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addAllowed();
                    }
                  }}
                  aria-label={t("allowedTool")}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canWrite || busy || !text(newAllowed)}
                  onClick={addAllowed}
                >
                  <PlusIcon className="size-3.5" />
                  {t("add")}
                </Button>
              </div>
            </div>
            <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
              {settingsDirty ? (
                <span className="text-[11px] text-muted-foreground">{t("unsavedChanges")}</span>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !settingsDirty}
                onClick={() => {
                  setSettingsDraft(null);
                  setPairRows(null);
                  setNotice({ type: "ok", text: t("changesDiscarded") });
                }}
              >
                {t("discardChanges")}
              </Button>
              <Button
                size="sm"
                disabled={!canWrite || busy || !settingsDirty}
                onClick={() => void saveSettings()}
              >
                {t("saveSettings")}
              </Button>
            </div>
          </div>
        )}
      </Section>
    ),

    catalog: (
      <Section title={t("tabCatalog")} description={t("catalogDesc")}>
        {status.catalogError !== null ? (
          <Note>{`opencode.json: ${status.catalogError}`}</Note>
        ) : null}
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">
              {t("models")} ({status.catalog.models.length})
            </span>
            {status.catalog.models.length === 0 ? (
              <Note>{t("noModels")}</Note>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {status.catalog.models.map((m) => (
                  <li key={m} className="truncate font-mono text-[11px] text-foreground">
                    {m}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">
              {t("agents")} ({status.catalog.agents.length})
            </span>
            {status.catalog.agents.length === 0 ? (
              <Note>{t("noAgents")}</Note>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {status.catalog.agents.map((a) => (
                  <li key={a.name} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate text-foreground">{a.name}</span>
                    <span className="truncate font-mono text-muted-foreground">{a.model || a.mode}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Section>
    ),

    destinations: (
      <Section title={t("tabDestinations")} description={t("destinationsDesc")}>
        <p className="text-[11px] text-muted-foreground">{t("destinationsHelp")}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Label>{(status.destinations?.local.length ?? 0) + (status.destinations?.external.length ?? 0)}</Label>
          <Button
            size="sm"
            disabled={!canWrite || busy}
            onClick={() => void refreshDestinationsPanel()}
            title={t("destinationsHelp")}
          >
            <RotateCwIcon className="size-3.5" />
            {busy ? t("refreshing") : t("refreshFromT3")}
          </Button>
        </div>
        {status.destinationsError !== null ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-foreground">
            {`${t("destinationsErrorPrefix")} ${status.destinationsError}`}
          </div>
        ) : status.destinations === null || !status.destinations.exists ? (
          <div className="rounded-md border border-border bg-muted/30 px-2 py-1 text-[11px] text-muted-foreground">
            {t("destinationsMissing")}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {status.destinations.updatedAt ? (
              <span className="text-[11px] text-muted-foreground">
                {t("updatedAt")}: {status.destinations.updatedAt} · {t("destinationsUpdatedText")}
              </span>
            ) : null}
            <div className="grid grid-cols-[1.5fr_1fr_auto] gap-1 px-2 text-[10px] font-medium text-muted-foreground">
              <span>{t("destination")}</span>
              <span>{t("model")}</span>
              <span>{t("origin")}</span>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("localAgents")} ({status.destinations.local.length})
              </span>
              {status.destinations.local.length === 0 ? (
                <Note>{t("none")}</Note>
              ) : (
                status.destinations.local.map((local, index) => (
                  <div key={index} className="flex flex-col gap-0.5 rounded border border-border/60 px-2 py-1 text-xs">
                    <div className="grid grid-cols-[1.5fr_1fr_auto] items-center gap-1">
                      <span className="truncate text-foreground">{text(local.agent)}</span>
                      <span className="truncate font-mono text-[11px] text-muted-foreground">
                        {text(local.model)}
                      </span>
                      <Label>{local.manual === true ? t("manual") : t("originT3")}</Label>
                    </div>
                    {text(local.label) ? (
                      <span className="text-[11px] text-muted-foreground">{text(local.label)}</span>
                    ) : null}
                  </div>
                ))
              )}
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("externalProviders")} ({status.destinations.external.length})
              </span>
              {status.destinations.external.length === 0 ? (
                <Note>{t("none")}</Note>
              ) : (
                status.destinations.external.map((external, index) => (
                  <div key={index} className="flex flex-col gap-0.5 rounded border border-border/60 px-2 py-1 text-xs">
                    <div className="grid grid-cols-[1.5fr_1fr_auto] items-center gap-1">
                      <span className="truncate text-foreground">
                        {text(external.providerInstanceId)}
                      </span>
                      <span className="truncate font-mono text-[11px] text-muted-foreground">
                        {text(external.model)}
                      </span>
                      <Label>{external.manual === true ? t("manual") : t("originT3")}</Label>
                    </div>
                    {text(external.label) ? (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {text(external.label)}
                      </span>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </Section>
    ),

    capabilities: (
      <Section title={t("tabCapabilities")} description={t("capabilitiesDesc")}>
        <div className="flex flex-wrap items-center gap-1.5">
          <Label>{status.capabilities.models.length}</Label>
          <Button
            size="sm"
            variant="outline"
            disabled={!canWrite || busy}
            onClick={() => void refreshCapabilitiesPanel()}
          >
            <RotateCwIcon className="size-3.5" />
            {t("refreshButton")}
          </Button>
        </div>
        {status.capabilities.error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-foreground">
            {status.capabilities.corrupt
              ? `${t("capabilitiesCorrupt")} ${status.capabilities.error}`
              : `${t("capabilitiesErrorPrefix")} ${status.capabilities.error}`}
          </div>
        ) : !status.capabilities.exists ? (
          <div className="rounded-md border border-border bg-muted/30 px-2 py-1 text-[11px] text-muted-foreground">
            {t("noCapabilities")}
          </div>
        ) : null}
        {status.capabilities.updatedAt ? (
          <span className="text-[11px] text-muted-foreground">
            {t("updatedAt")}: {status.capabilities.updatedAt} · {t("capabilitiesUpdatedText")}
          </span>
        ) : null}
        {status.capabilities.models.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {status.capabilities.models.map((m, index) => {
              const id = text(m.id) || text(m.model) || `#${index + 1}`;
              const yesNo = (v: unknown) =>
                v === true ? t("yes") : v === false ? t("no") : t("noData");
              let reason = yesNo(m.reasoning);
              if (m.reasoning === true && Array.isArray(m.efforts) && m.efforts.length > 0) {
                reason += ` (${m.efforts.map(String).join("/")})`;
              }
              const source = normalizeCapabilitySource(m.source) || "?";
              return (
                <li key={id} className="flex flex-col gap-0.5 rounded border border-border/60 px-2 py-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-foreground">{id}</span>
                    <span className="flex items-center gap-1">
                      <Label>{source}</Label>
                      {m.inferred === true ? <Label>{t("columnInferred")}</Label> : null}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-muted-foreground">
                    <span>{t("columnVision")}: {yesNo(m.vision)}</span>
                    <span>{t("columnReasoning")}: {reason}</span>
                    <span>{t("columnTools")}: {yesNo(m.tools)}</span>
                  </div>
                  <span className="text-muted-foreground">
                    {t("columnPrice")}: {capabilitiesPricePanel(m.pricing, t)}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
      </Section>
    ),

    conversations: (
      <Section title={t("tabConversations")} description={t("conversationsDesc")}>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">{t("project")}</span>
            <Dropdown
              value={convProject}
              options={[
                { value: "", label: t("allProjects") },
                ...localProjects.map((p) => ({
                  value: String(p.id),
                  label: `${p.title} (${localThreads.filter((h) => String(h.projectId) === String(p.id)).length})`,
                })),
              ]}
              ariaLabel={t("project")}
              className="w-56"
              onSettingChange={(value) => {
                setConvProject(value);
                setConvThreadId("");
                setConvBranchId("");
              }}
            />
          </label>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
            <RotateCwIcon className="size-3.5" />
            {t("refreshConversations")}
          </Button>
        </div>
        {closedThreads.length > 0 ? (
          <ToggleSwitch
            label={`${t("showClosedConversations")} (${closedThreads.length})`}
            value={convShowClosed}
            onSettingChange={setConvShowClosed}
          />
        ) : null}
        {rootThreads.length === 0 ? (
          <Note>{t("noConversations")}</Note>
        ) : (
          <ul className="flex flex-col gap-1">
            {rootThreads.map((h) => {
              const threadPlan = planOfThread(h);
              const hStatus = threadPlan ? text(threadPlan.status) || "draft" : "";
              const hPending = hStatus === "draft";
              const threadModel = text((h.modelSelection as { model?: unknown } | null)?.model);
              return (
                <li key={String(h.id)}>
                  <button
                    type="button"
                    className={`flex w-full flex-col gap-0.5 rounded-md border px-2 py-1 text-left ${
                      convThreadId === String(h.id)
                        ? "border-primary/60 bg-primary/10"
                        : "border-border hover:bg-muted/40"
                    }`}
                    onClick={() => {
                      setConvThreadId(String(h.id));
                      setConvBranchId(String(h.id));
                    }}
                  >
                    <span className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                        {h.title || t("untitled")}
                      </span>
                      {hStatus ? (
                        <Label>
                          {hPending ? t("planPending") : t(PLAN_STATUS_KEY[hStatus] ?? hStatus)}
                        </Label>
                      ) : null}
                    </span>
                    <span className="truncate text-[11px] text-muted-foreground">
                      {[threadModel, String(h.updatedAt ?? "").slice(0, 16).replace("T", " ")]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {selectedThread ? (
          <div className="mt-1 flex flex-col gap-2 rounded-md border border-border p-2">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">
                {selectedThread.title || t("untitled")}
              </span>
              <span className="text-[11px] text-muted-foreground">
                {[text((selectedThread.modelSelection as { model?: unknown } | null)?.model), convSessionId]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
            {selectedBranches.length > 1 ? (
              <label className="flex items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">{t("branch")}</span>
                <Dropdown
                  value={convBranchId || convThreadId}
                  options={selectedBranches.map((h) => ({
                    value: String(h.id),
                    label: `${h.title || t("untitled")}${
                      (h.lineage as { parentThreadId?: unknown } | null | undefined)?.parentThreadId
                        ? " └"
                        : ""
                    }`,
                  }))}
                  ariaLabel={t("branch")}
                  className="w-64"
                  onSettingChange={setConvBranchId}
                />
              </label>
            ) : null}
            {!convSessionId ? (
              <Note>{t("branchNoSession")}</Note>
            ) : (
              <>
                <div className="flex flex-col gap-1 rounded border border-border/60 p-2">
                  <span className="text-xs font-medium text-foreground">{t("sessionDestination")}</span>
                  <label className="flex items-center gap-1.5">
                    <span className="text-[11px] text-muted-foreground">{t("destination")}</span>
                    <Dropdown
                      value={convDestination || "auto"}
                      options={destinationOptionsPanel(status.destinations, convDestination || "auto")}
                      ariaLabel={t("sessionDestination")}
                      className="w-64"
                      onSettingChange={setConvDestination}
                    />
                  </label>
                  <p className="text-[11px] text-muted-foreground">{t("sessionDestinationHelp")}</p>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[11px] text-muted-foreground">{t("noteOptional")}</span>
                    <input
                      className="h-6 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                      value={convNote}
                      disabled={busy}
                      onChange={(event) => setConvNote(event.target.value)}
                      aria-label={t("noteOptional")}
                    />
                  </label>
                  <p className="text-[11px] text-muted-foreground">{t("sessionNoteHelp")}</p>
                  <div className="flex justify-end">
                    <Button
                      size="sm"
                      disabled={!canWrite || busy}
                      onClick={() => void saveConvSessionDestination()}
                    >
                      {t("saveDestination")}
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col gap-1 rounded border border-border/60 p-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">{t("taskPlan")}</span>
                    {convPlanStatus ? (
                      <Label>
                        {t(PLAN_STATUS_KEY[convPlanStatus] ?? convPlanStatus)}
                      </Label>
                    ) : null}
                  </div>
                  {!convPlan ? (
                    <span className="text-[11px] text-muted-foreground">{t("noPlanYet")}</span>
                  ) : (
                    <>
                      <ul className="flex flex-col gap-0.5">
                        {(Array.isArray(convPlan.tasks) ? (convPlan.tasks as PlanTask[]) : []).map((task, i) => (
                          <li key={i} className="flex items-center gap-1.5 text-[11px]">
                            <Label>{text(task.status) || "pending"}</Label>
                            <span className="min-w-0 flex-1 truncate text-foreground">
                              {text(task.title)}
                            </span>
                            {/* Parallel path: the child session that runs (or ran) it. */}
                            {text(task.childSession) ? (
                              <span
                                className="max-w-40 truncate font-mono text-[10px] text-muted-foreground"
                                title={text(task.childSession)}
                              >
                                {childLabel(task, t)}
                              </span>
                            ) : null}
                            <span className="max-w-32 truncate font-mono text-[10px] text-muted-foreground">
                              {text(task.destination) || "auto"}
                            </span>
                          </li>
                        ))}
                      </ul>
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!canWrite || busy || convPlanStatus === "running"}
                          onClick={() => {
                            openPlanDraft(convPlan);
                            setTab("plans");
                          }}
                        >
                          {t("openInPlans")}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!canWrite || busy || convPlanStatus === "cancelled"}
                          onClick={() =>
                            void changePlanStatus(text(convPlan.folder) || text(convPlan.session), "cancel")
                          }
                        >
                          {t("cancelPlan")}
                        </Button>
                        {convPlanStatus !== "draft" ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canWrite || busy}
                            onClick={() =>
                              void changePlanStatus(text(convPlan.folder) || text(convPlan.session), "reopen")
                            }
                          >
                            {t("reopenPlan")}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          disabled={
                            !canWrite ||
                            busy ||
                            convPlanStatus === "confirmed" ||
                            convPlanStatus === "running" ||
                            convPlanStatus === "finished"
                          }
                          onClick={() =>
                            void changePlanStatus(text(convPlan.folder) || text(convPlan.session), "confirm")
                          }
                        >
                          {t("confirmPlan")}
                        </Button>
                      </div>
                    </>
                  )}
                </div>

                <div className="flex flex-col gap-1 rounded border border-border/60 p-2">
                  <span className="text-xs font-medium text-foreground">{t("costAndMessages")}</span>
                  <span className="text-[11px] text-muted-foreground">{t("costUnavailable")}</span>
                </div>
              </>
            )}
          </div>
        ) : null}
      </Section>
    ),

    plans: (
      <Section title={t("tabPlans")} description={t("plansDesc")}>
        {status.configDir === null ? (
          <Note>{t("plansNeedConfig")}</Note>
        ) : status.plans.length === 0 ? (
          <Note>{t("noPlans")}</Note>
        ) : (
          <>
            {closedPlans.length > 0 ? (
              <ToggleSwitch
                label={`${t("showClosedPlans")} (${closedPlans.length})`}
                value={showClosedPlans}
                onSettingChange={setShowClosedPlans}
              />
            ) : null}
            {visiblePlans.length === 0 ? (
              <Note>{t("noOpenPlans")}</Note>
            ) : (
          <ul className="flex flex-col gap-2">
            {visiblePlans.map((plan, index) => {
              const tasks = Array.isArray(plan.tasks) ? (plan.tasks as PlanTask[]) : [];
              const planStatus = text(plan.status) || "draft";
              const name = text(plan.folder) || text(plan.session);
              const inProgress = planStatus === "confirmed" || planStatus === "running" || planStatus === "finished";
              const running = planStatus === "running";
              const isOpen = openPlans[name] === true;
              const editing = planDraft !== null && planDraft.name === name;
              const planSessionId = text(plan.session) || `ses_${name}`;
              const sessionCtx = isObject(status.sessionContexts[planSessionId])
                ? (status.sessionContexts[planSessionId] as Record<string, unknown>)
                : {};
              // Planner destination: only for this plan (not the conversation's).
              const convDest = text(sessionCtx.planDestination) || "auto";
              return (
                <li
                  key={index}
                  className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] text-foreground">
                      {name}
                    </span>
                    <Label>
                      {PLAN_STATUS_KEY[planStatus] ? t(PLAN_STATUS_KEY[planStatus]) : planStatus}
                    </Label>
                  </div>
                  {text(plan.summary) ? (
                    <p className="text-xs text-muted-foreground">{text(plan.summary)}</p>
                  ) : null}
                  <label className="flex items-center gap-1.5" title={t("planDestinationHelp")}>
                    <span className="text-[11px] text-muted-foreground">{t("planDestination")}</span>
                    <select
                      className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1 text-xs text-foreground"
                      value={convDest}
                      disabled={!canWrite || busy}
                      title={!canWrite ? t("plansRequireWriting") : undefined}
                      aria-label={`${t("planDestination")} ${name}`}
                      onChange={(event) => void saveSessionDestination(planSessionId, event.target.value)}
                    >
                      {destinationOptionsPanel(status.destinations, convDest).map((option, j) => (
                        <option key={option.value + ":" + j} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {editing && planDraft !== null ? (
                    <div className="flex flex-col gap-1.5">
                      <p className="text-[11px] text-muted-foreground">{t("planReturnsToDraft")}</p>
                      {planDraft.tasks.length === 0 ? (
                        <span className="text-[11px] text-muted-foreground">{t("noTasks")}</span>
                      ) : null}
                      {planDraft.tasks.map((task, i) => (
                        <div key={i} className="flex flex-col gap-1 rounded-md border border-border p-1.5">
                          <div className="flex items-center gap-1">
                            <span className="w-4 text-center font-mono text-[11px] text-muted-foreground">
                              {i + 1}
                            </span>
                            <Label>{task.id || t("newTag")}</Label>
                            <input
                              className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
                              value={task.title}
                              placeholder={t("taskTitlePlaceholder")}
                              aria-label={`${t("taskTitle")} ${i + 1}`}
                              disabled={busy}
                              onChange={(event) => editDraftTask(i, "title", event.target.value)}
                            />
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => removeDraftTask(i)}
                              aria-label={`${t("removeTask")} ${i + 1}`}
                              title={t("removeTask")}
                            >
                              <XIcon className="size-3.5" />
                            </Button>
                          </div>
                          <textarea
                            className="min-h-16 resize-y rounded-md border border-input bg-background px-1.5 py-1 text-xs text-foreground"
                            value={task.prompt}
                            placeholder={t("taskInstructionsPlaceholder")}
                            aria-label={`${t("taskInstructions")} ${i + 1}`}
                            rows={3}
                            disabled={busy}
                            onChange={(event) => editDraftTask(i, "prompt", event.target.value)}
                          />
                          <label className="flex items-center gap-1.5">
                            <span className="text-[11px] text-muted-foreground">{t("taskDestination")}</span>
                            <select
                              className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1 text-xs text-foreground"
                              value={task.destination || "auto"}
                              disabled={busy}
                              aria-label={`${t("taskDestination")} ${i + 1}`}
                              onChange={(event) => editDraftTask(i, "destination", event.target.value)}
                            >
                              {destinationOptionsPanel(status.destinations, task.destination || "auto").map((option, j) => (
                                <option key={option.value + ":" + j} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="flex items-center gap-1.5">
                            <span className="text-[11px] text-muted-foreground">{t("planB")}</span>
                            <select
                              className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1 text-xs text-foreground"
                              value={task.fallback || ""}
                              disabled={busy}
                              aria-label={`${t("planB")} ${i + 1}`}
                              onChange={(event) => editDraftTask(i, "fallback", event.target.value)}
                            >
                              <option value="">{t("planBAutomatic")}</option>
                              {destinationOptionsPanel(status.destinations, task.fallback || "")
                                .filter((option) => option.value !== "auto")
                                .map((option, j) => (
                                  <option key={option.value + ":" + j} value={option.value}>
                                    {option.label}
                                  </option>
                                ))}
                            </select>
                          </label>
                        </div>
                      ))}
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => setPlanDraft(null)}
                        >
                          {t("discard")}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={addDraftTask}
                        >
                          <PlusIcon className="size-3.5" />
                          {t("addTask")}
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => void saveEditedPlan()}
                        >
                          {t("savePlan")}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {tasks.length === 0 ? (
                        <span className="text-[11px] text-muted-foreground">{t("noTasks")}</span>
                      ) : (
                        <ul className="flex flex-col gap-0.5">
                          {tasks.map((task, i) => (
                            <li key={i} className="flex flex-col gap-0.5 text-[11px]">
                              <div className="flex items-center gap-1.5">
                                <Label>{text(task.status) || "pending"}</Label>
                                <span className="min-w-0 flex-1 truncate text-foreground">{text(task.title)}</span>
                                <span className="max-w-32 truncate font-mono text-[10px] text-muted-foreground" title={text(task.destination) || "auto"}>
                                  {text(task.destination) || "auto"}
                                </span>
                              </div>
                              {/* Parallel path: which child session runs (or ran) it. Without this the
                                  plan looks stalled and the same thing tends to get delegated by hand. */}
                              {text(task.childSession) ? (
                                <span
                                  className="pl-1 truncate font-mono text-[10px] text-muted-foreground"
                                  title={text(task.childSession)}
                                >
                                  {childLabel(task, t)}
                                </span>
                              ) : null}
                              {isOpen && typeof task.prompt === "string" && task.prompt.trim() ? (
                                <p className="whitespace-pre-wrap break-words pl-1 text-[11px] text-muted-foreground">
                                  {task.prompt.trim()}
                                </p>
                              ) : null}
                              {isOpen && text(task.file) ? (
                                <span className="pl-1 font-mono text-[10px] text-muted-foreground">
                                  {text(task.file)}
                                </span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      )}
                      {isOpen && Array.isArray(plan.orphans) && plan.orphans.length > 0 ? (
                        <p className="rounded-md border border-border bg-muted/40 p-1.5 text-[11px] text-muted-foreground">
                          {`${t("planOrphans")} ${plan.orphans.join(", ")}`}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setOpenPlans((prior) => ({ ...prior, [name]: !prior[name] }))
                          }
                        >
                          {isOpen ? t("hideDetails") : t("showDetails")}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!canWrite || busy || running}
                          title={
                            !canWrite
                              ? t("plansRequireWriting")
                              : running
                                ? t("planRunning")
                                : undefined
                          }
                          onClick={() => openPlanDraft(plan)}
                        >
                          {t("editTasks")}
                        </Button>
                        {planStatus !== "draft" ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canWrite || busy}
                            title={!canWrite ? t("plansRequireWriting") : undefined}
                            onClick={() => void changePlanStatus(name, "reopen")}
                          >
                            {t("reopenPlan")}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!canWrite || busy || planStatus === "cancelled"}
                          title={!canWrite ? t("plansRequireWriting") : undefined}
                          onClick={() => void changePlanStatus(name, "cancel")}
                        >
                          {t("cancelPlan")}
                        </Button>
                        <Button
                          size="sm"
                          disabled={!canWrite || busy || inProgress}
                          title={!canWrite ? t("plansRequireWriting") : undefined}
                          onClick={() => void changePlanStatus(name, "confirm")}
                        >
                          {t("confirmPlan")}
                        </Button>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
            )}
          </>
        )}
      </Section>
    ),

    web: (
      <Section title={t("tabWeb")} description={t("webDesc")}>
        {status.uiError !== null ? (
          <Note>{`delegations-ui.json: ${status.uiError}`}</Note>
        ) : !status.uiExists ? (
          <Note>{t("webFileMissing")}</Note>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{t("uiStatus")}</span>
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={`min-w-0 text-right ${
                    uiAlive === "yes" ? "text-foreground" : "text-muted-foreground"
                  }`}
                >
                  {uiAlive === "yes"
                    ? `● ${t("uiRunning")}`
                    : uiAlive === "no"
                      ? t("uiNotResponding")
                      : t("uiChecking")}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={uiAlive === "checking"}
                  onClick={() => setUiProbe((n) => n + 1)}
                  aria-label={t("checkAgain")}
                  title={t("checkAgain")}
                >
                  <RotateCwIcon className="size-3.5" />
                </Button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{t("port")}</span>
              {portDraft === null ? (
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-foreground">{text(savedPort(status.uiState))}</span>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canWrite || busy}
                    title={!canWrite ? t("t3RequiresWriting") : undefined}
                    onClick={() => setPortDraft(text(savedPort(status.uiState)) || String(DEFAULT_UI_PORT))}
                  >
                    {t("changePort")}
                  </Button>
                </div>
              ) : (
                <div className="flex items-center gap-1.5">
                  <input
                    className="h-6 w-20 rounded-md border border-input bg-background px-1.5 font-mono text-xs text-foreground"
                    type="number"
                    inputMode="numeric"
                    min={1024}
                    max={65535}
                    value={portDraft}
                    aria-label={t("port")}
                    disabled={busy}
                    onChange={(event) => setPortDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void savePort();
                      if (event.key === "Escape") setPortDraft(null);
                    }}
                  />
                  <Button size="xs" disabled={busy} onClick={() => void savePort()}>
                    {t("savePort")}
                  </Button>
                  <Button size="xs" variant="ghost" disabled={busy} onClick={() => setPortDraft(null)}>
                    {t("cancel")}
                  </Button>
                </div>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{t("token")}</span>
              <div className="flex items-center gap-1.5">
                <span className="max-w-40 truncate font-mono text-foreground">
                  {showToken ? text(status.uiState?.token) : "••••••••••••••••"}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  onClick={() => setShowToken((value) => !value)}
                  aria-label={showToken ? t("hideToken") : t("showToken")}
                >
                  {showToken ? (
                    <EyeOffIcon className="size-3.5" />
                  ) : (
                    <EyeIcon className="size-3.5" />
                  )}
                </Button>
              </div>
            </div>
            {uiUrl ? (
              <div className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">{t("fullUrl")}</span>
                <div className="flex items-center gap-1.5">
                  <span
                    className="min-w-0 flex-1 truncate rounded-md border border-border bg-muted/40 px-1.5 py-1 font-mono text-[11px] text-foreground select-all"
                    title={showToken ? uiUrl : undefined}
                  >
                    {visibleUiUrl}
                  </span>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => void copyUiUrl(uiUrl)}
                    aria-label={t("copyUrl")}
                    title={t("copyUrl")}
                  >
                    <CopyIcon className="size-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => void openUiUrl(uiUrl)}
                    aria-label={t("openUrl")}
                    title={t("openUrl")}
                  >
                    <ExternalLinkIcon className="size-3.5" />
                  </Button>
                </div>
              </div>
            ) : null}
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="outline"
                disabled={!canWrite || busy}
                onClick={() => void regenerateToken()}
              >
                {t("regenerateToken")}
              </Button>
            </div>
          </div>
        )}
      </Section>
    ),

    t3: (
      <Section title={t("tabT3")} description={t("t3Desc")}>
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">{t("t3VersionRunning")}</span>
            <span className="font-mono text-foreground">{runningT3Version ? `v${runningT3Version}` : "—"}</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">{t("t3VersionPanel")}</span>
            <span className="font-mono text-foreground">
              {compiledPanelVersion ? `v${compiledPanelVersion}` : "—"}
            </span>
          </div>
          {text(nativePanel.fingerprint?.builtAt) ? (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{t("t3Built")}</span>
              <span className="text-foreground">
                {new Date(text(nativePanel.fingerprint?.builtAt)).toLocaleString(language === "es" ? "es-ES" : "en-US")}
              </span>
            </div>
          ) : null}

          {jobRunning ? (
            <div className="flex items-center gap-2 text-xs text-foreground" role="status">
              <Spinner />
              <span>{t("t3Rebuilding").replace("{version}", text(nativeJob?.t3Version) || runningT3Version)}</span>
            </div>
          ) : requestPending ? (
            <div className="flex items-center gap-2 text-xs text-foreground" role="status">
              <Spinner />
              <span>{nativePanel.wasRead - requestMs > REQUEST_WAIT_MS ? t("t3NoInterface") : t("t3Sending")}</span>
            </div>
          ) : requestFailed ? (
            <Note>{t("t3RequestFailed").replace("{error}", text(nativeRequest?.error) || requestStatus)}</Note>
          ) : jobStatus === "error" ? (
            <div className="flex flex-col gap-1">
              <Note>{t("t3Failed").replace("{error}", text(nativeJob?.error) || "?")}</Note>
              {text(nativeJob?.hint) ? (
                <p className="text-xs text-muted-foreground">
                  {`${t("t3WhatToDo")} ${text(nativeJob?.hint)}`}
                </p>
              ) : null}
            </div>
          ) : jobStatus === "ok" &&
            text(nativeJob?.t3Version) !== "" &&
            text(nativeJob?.t3Version) === compiledPanelVersion &&
            !nativeOutdated ? (
            <p className="text-xs text-foreground" role="status">
              {t("t3Ok").replace("{version}", text(nativeJob?.t3Version))}
            </p>
          ) : null}

          {!jobRunning && !requestPending ? (
            nativeOutdated ? (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-foreground">
                {t("t3Outdated").replace("{new}", runningT3Version).replace("{old}", compiledPanelVersion)}
              </div>
            ) : nativeImprovements ? (
              <Note>{t("t3PanelUpdate")}</Note>
            ) : nativeNoFingerprint ? (
              <Note>{t("t3NoFingerprint")}</Note>
            ) : runningT3Version !== "" ? (
              <p className="text-xs text-muted-foreground">{t("t3UpToDate")}</p>
            ) : null
          ) : null}

          {nativePanel.log && (jobRunning || jobStatus === "error") ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">{t("t3BuildLog")}</span>
              <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-[10px] leading-snug whitespace-pre-wrap text-foreground">
                {nativePanel.log}
              </pre>
            </div>
          ) : null}

          {nativeNoPackage ? (
            <Note>{t("t3PackageMissing")}</Note>
          ) : !canWrite ? (
            <Note>{t("t3RequiresWriting")}</Note>
          ) : confirmingRebuild ? (
            <div className="flex flex-col gap-2 rounded-md border border-border p-2">
              <p className="text-xs text-foreground">
                {t("t3ConfirmText").replace("{version}", runningT3Version || "?")}
              </p>
              <div className="flex items-center gap-2">
                <Button size="sm" disabled={busy} onClick={() => void requestRebuild()}>
                  {t("t3YesRebuild")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setConfirmingRebuild(false)}
                >
                  {t("cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex justify-end">
              <Button
                size="sm"
                variant={nativeOutdated || nativeImprovements ? "default" : "outline"}
                disabled={busy || jobRunning || requestPending}
                onClick={() => setConfirmingRebuild(true)}
              >
                {t("t3Rebuild")}
              </Button>
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">{t("t3Restore")}</p>
        </div>
      </Section>
    ),

    writing: (
      <Section title={t("tabWriting")} description={t("writingDesc")}>
        {status.configDir === null ? (
          <Note>{t("configFolderNotFound")}</Note>
        ) : registered ? (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs text-foreground">{t("writingEnabled")}</p>
            <span className="truncate font-mono text-[11px] text-muted-foreground">
              {status.configDir}
            </span>
          </div>
        ) : confirmingRegistration ? (
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={busy} onClick={() => void enableWriting()}>
              {t("registerAsProject")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmingRegistration(false)}
            >
              {t("cancel")}
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setConfirmingRegistration(true)}>
            {t("enableWriting")}
          </Button>
        )}
      </Section>
    ),
  };

  const setupSection = (
    <Section title={t("setupTitle")} description={t("setupDesc")}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (setupStep === "key") void sendKey();
          else setSetupStep("key");
        }}
      >
        {setupStep === "key" ? (
          <>
            <span className="text-xs font-medium text-foreground">
              {fill(t("setupKey"), { provider: SETUP_PROVIDERS.find((p) => p.value === setupProvider)?.label ?? setupProvider })}
            </span>
            <p className="text-[11px] text-muted-foreground">{t("keyHelp")}</p>
            <input
              type="password"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className="h-6 min-w-0 rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
              value={keyDraft}
              disabled={!canWrite || busy || keyChecking}
              onChange={(event) => setKeyDraft(event.target.value)}
              aria-label={t("keyTitle")}
            />
            {canWrite ? null : <Note>{t("setupWrite")}</Note>}
            <p role="status" className={`text-[11px] ${keyOutcome?.phase === "error" ? "text-destructive" : "text-muted-foreground"}`}>
              {keyOutcome?.message ?? ""}
            </p>
          </>
        ) : (
          <>
            <span className="text-xs font-medium text-foreground">{t("setupProvider")}</span>
            <Dropdown
              value={setupProvider}
              options={SETUP_PROVIDERS}
              ariaLabel={t("setupProvider")}
              className="w-64"
              onSettingChange={setSetupProvider}
            />
            <p className="text-[11px] text-muted-foreground">{t("setupProviderHelp")}</p>
          </>
        )}
        <div className="flex items-center gap-1">
          {setupStep === "provider" ? (
            <Button key="next" type="submit" size="sm">
              {t("setupNext")}
            </Button>
          ) : canWrite ? (
            <Button key="save" type="submit" size="sm" disabled={busy || keyChecking || keyDraft.trim() === ""}>
              {t("keySave")}
            </Button>
          ) : (
            <Button key="write" type="button" size="sm" onClick={() => setTab("writing")}>
              {t("tabWriting")}
            </Button>
          )}
          {setupStep === "key" ? (
            <Button type="button" size="sm" variant="outline" disabled={keyChecking} onClick={() => setSetupStep("provider")}>
              {t("setupBack")}
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" disabled={keyChecking} onClick={() => setSetupStep("later")}>
            {t("setupLater")}
          </Button>
        </div>
      </form>
    </Section>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-slot="delegations-panel">
      {notice ? (
        <div
          className={`mx-4 mt-3 rounded-md border px-3 py-2 text-xs ${
            notice.type === "ok"
              ? "border-primary/40 bg-primary/10 text-foreground"
              : "border-destructive/40 bg-destructive/10 text-foreground"
          }`}
          role="status"
        >
          {notice.text}
        </div>
      ) : null}

      {restartStep !== null ? (
        <div
          className="mx-4 mt-3 flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
          role="status"
        >
          <span>{t(restartStep === "ask" ? "restartAsk" : restartStep === "running" ? "restartRunning" : "restartFailed")}</span>
          {restartStep === "ask" ? (
            <div className="flex items-center gap-1">
              <Button size="sm" disabled={busy} onClick={() => void restartT3()}>
                {t("restartYes")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setRestartStep(null)}>
                {t("restartLater")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {t3Updated ? (
        <div
          className="mx-4 mt-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-foreground"
          role="status"
        >
          <div className="flex items-start justify-between gap-2">
            <span>{t("t3UpdatedBanner").replace("{new}", serverAppVersion).replace("{old}", APP_VERSION)}</span>
            {tab !== "t3" ? (
              <Button size="xs" variant="outline" onClick={() => setTab("t3")}>
                {t("t3Open")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Header: configuration state and refresh */}
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-mono text-xs text-foreground">
            {status.configDir ?? `${CONFIG_RELATIVE} — ${t("readOnly")}`}
          </span>
          <span className="text-xs text-muted-foreground">
            {canWrite ? t("readingAndWriting") : t("readOnlyUntilEnabled")}
          </span>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void load()}
          aria-label={t("refresh")}
        >
          <RotateCwIcon className="size-3.5" />
        </Button>
      </div>

      {/* Tabs: only the active one is drawn (less scrolling than a column with everything stacked) */}
      <nav
        className="flex items-center gap-0.5 overflow-x-auto border-b border-border px-2 py-1"
        role="tablist"
        aria-label={t("sections")}
      >
        {TABS.map((item, index) => {
          const active = tab === item.id;
          // The «Enable writing» tab draws attention while there is still something to register.
          const attn = item.id === "writing" && !canWrite;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`tab-deleg-${item.id}`}
              aria-selected={active}
              aria-controls={`panel-deleg-${item.id}`}
              tabIndex={active ? 0 : -1}
              className={`flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors ${
                active
                  ? "bg-muted font-medium text-foreground"
                  : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
              }`}
              onClick={() => setTab(item.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              {t(item.key)}
              {attn ? <span className="size-1.5 rounded-full bg-destructive" aria-hidden /> : null}
            </button>
          );
        })}
      </nav>

      <section
        role="tabpanel"
        id={`panel-deleg-${tab}`}
        aria-labelledby={`tab-deleg-${tab}`}
        tabIndex={0}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        {keyStored === false && setupStep !== "later" && tab !== "writing" ? setupSection : sections[tab]}
      </section>

      {/* Fields' suggestions (same datalists as the web interface). */}
      <datalist id="deleg-list-models">
        {status.catalog.models.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      <datalist id="deleg-list-agents">
        {status.catalog.agents.map((a) => (
          <option key={a.name} value={a.name} label={a.model || a.mode} />
        ))}
      </datalist>
      <datalist id="deleg-list-destinations">
        {destinationOptionsPanel(status.destinations, "")
          .filter((o) => o.value !== "auto")
          .map((o) => (
            <option key={o.value} value={o.value} />
          ))}
      </datalist>
    </div>
  );
}