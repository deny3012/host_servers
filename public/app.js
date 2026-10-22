"use strict";

const list = document.querySelector("#server-list");
const emptyState = document.querySelector("#empty-state");
const notice = document.querySelector("#notice");
const modal = document.querySelector("#create-modal");
const form = document.querySelector("#create-form");
const submitButton = document.querySelector("#submit-create");
const formError = document.querySelector("#form-error");
const manageModal = document.querySelector("#manage-modal");
const managementError = document.querySelector("#management-error");
const addonNotification = document.querySelector("#addon-notification");
const consoleOutput = document.querySelector("#console-output");
const playerLists = document.querySelector("#player-lists");
const backupList = document.querySelector("#backup-list");
const addonsTab = document.querySelector("#addons-tab");
const modConfigsTab = document.querySelector("#mod-configs-tab");
const addonList = document.querySelector("#addon-list");
const addonSearchResults = document.querySelector("#addon-search-results");
const addonSearchStatus = document.querySelector("#addon-search-status");
const addonSearchMore = document.querySelector("#addon-search-more");
const fabricInstallerTab = document.querySelector("#fabric-installer-tab");
const fabricInstallerStatus = document.querySelector("#fabric-installer-status");
const fabricInstallerActions = document.querySelector("#fabric-installer-actions");
const fabricInstallerOutput = document.querySelector("#fabric-installer-output");
const loginScreen = document.querySelector("#login-screen");
const loginForm = document.querySelector("#login-form");
const loginError = document.querySelector("#login-error");
const registerForm = document.querySelector("#register-form");
const registerError = document.querySelector("#register-error");
const showRegisterButton = document.querySelector("#show-register");
const mainApp = document.querySelector("#main-app");
const usersModal = document.querySelector("#users-modal");
const manageUsersButton = document.querySelector("#manage-users");
const dependenciesModal = document.querySelector("#dependencies-modal");
const manageDependenciesButton = document.querySelector("#manage-dependencies");
let servers = [];
let currentUser = null;
let managingServer = null;
let logConnection = null;
let installerPoll = null;
let resourcePoll = null;
let fabricInstallerStarting = false;
let serverPoll = null;
let addonSearchTimer = null;
let addonSearchRequestId = 0;
let addonNotificationTimer = null;
let addonNotificationHideTimer = null;
let addonNotificationId = 0;
let currentModConfig = null;
let modConfigMode = "controls";
let currentServerFilePath = "";

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showNotice(message, isError = false) {
  notice.textContent = message;
  notice.classList.toggle("error", isError);
  notice.hidden = !message;
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers }
  });
  const body = await response.json();
  if (response.status === 401) showLoginScreen();
  if (!response.ok) throw new Error(body.error || "No se pudo completar la operación.");
  return body;
}

async function uploadRequest(url, file, contentType = "application/java-archive") {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: file
  });
  const body = await response.json();
  if (response.status === 401) showLoginScreen();
  if (!response.ok) throw new Error(body.error || "No se pudo subir el archivo.");
  return body;
}

function showLoginScreen() {
  if (logConnection) logConnection.close();
  logConnection = null;
  if (installerPoll) window.clearInterval(installerPoll);
  installerPoll = null;
  if (serverPoll) window.clearInterval(serverPoll);
  serverPoll = null;
  manageModal.close();
  usersModal.close();
  document.querySelector("#alerts-modal").close();
  dependenciesModal.close();
  mainApp.hidden = true;
  loginScreen.hidden = false;
  showLoginForm();
}

function showLoginForm() {
  loginForm.hidden = false;
  registerForm.hidden = true;
  loginError.hidden = true;
  document.querySelector("#admin-username").focus();
}

function showRegisterForm() {
  loginForm.hidden = true;
  registerForm.hidden = false;
  registerError.hidden = true;
  document.querySelector("#register-username").focus();
}

async function showPanel() {
  loginScreen.hidden = true;
  mainApp.hidden = false;
  await loadServers();
  startServerPolling();
}

function startServerPolling() {
  if (!serverPoll) serverPoll = window.setInterval(loadServers, 30_000);
}

async function checkAuthentication() {
  const response = await fetch("/api/auth/session", { cache: "no-store" });
  const result = await response.json();
  mainApp.hidden = !result.authenticated;
  loginScreen.hidden = result.authenticated;
  showRegisterButton.hidden = !result.canRegister;
  currentUser = result.user;
  manageUsersButton.hidden = !result.canManageUsers;
  manageDependenciesButton.hidden = !result.canManageUsers;
  if (currentUser) document.querySelector("#admin-username").value = currentUser.username;
  if (result.authenticated) {
    await loadServers();
    startServerPolling();
  } else showLoginForm();
}

function userRoleLabel(role) {
  return role === "owner" ? "Propietario" : role === "admin" ? "Administrador" : role === "operator" ? "Operador" : "Solo lectura";
}

async function loadEvents() {
  const result = await request("/api/events");
  document.querySelector("#alert-count").textContent = String(result.unread);
  const list = document.querySelector("#alert-list");
  if (!result.events.length) {
    list.replaceChildren(element("p", "backup-empty", "No hay alertas guardadas."));
    return;
  }
  list.replaceChildren(...result.events.map((event) => {
    const item = element("article", "alert-item");
    const info = element("div", "backup-item-info");
    info.append(element("strong", "", event.title));
    info.append(element("span", "", `${new Date(event.created).toLocaleString()} · ${event.message}`));
    item.append(info);
    if (!(event.readBy || []).includes(currentUser?.username)) {
      const acknowledge = element("button", "button button-quiet", "Marcar leída");
      acknowledge.type = "button";
      acknowledge.addEventListener("click", async () => {
        try {
          await request(`/api/events/${event.id}/ack`, { method: "POST", body: "{}" });
          await loadEvents();
        } catch (error) { showNotice(error.message, true); }
      });
      item.append(acknowledge);
    }
    return item;
  }));
}

async function loadUsers() {
  const result = await request("/api/users");
  const list = document.querySelector("#user-list");
  const serverOptions = document.querySelector("#user-server-ids");
  serverOptions.replaceChildren(...servers.map((server) => {
    const option = element("option", "", `${server.name} · ${server.type} ${server.version}`);
    option.value = server.id;
    return option;
  }));
  list.replaceChildren(...result.users.map((user) => {
    const item = element("article", "user-item");
    const info = element("div", "backup-item-info");
    const scopes = user.role === "admin" || user.role === "owner"
      ? "Todos los servidores"
      : `${user.serverIds.length} servidor${user.serverIds.length === 1 ? "" : "es"}`;
    info.append(element("strong", "", `${user.username} · ${userRoleLabel(user.role)}`));
    info.append(element("span", "", scopes));
    item.append(info);
    if (user.role !== "owner" && user.username !== currentUser?.username) {
      const remove = element("button", "button button-quiet action-delete", "Eliminar cuenta");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!window.confirm(`¿Eliminar la cuenta "${user.username}"? Sus sesiones activas se cerrarán.`)) return;
        try {
          await request(`/api/users/${encodeURIComponent(user.username)}`, { method: "DELETE" });
          await loadUsers();
        } catch (error) { managementMessage(error.message, true); }
      });
      item.append(remove);
    }
    return item;
  }));
}

function renderHostDependencyStatus(status) {
  document.querySelector("#host-dependency-platform").textContent = status.distro;
  const list = document.querySelector("#host-dependency-list");
  list.replaceChildren(...status.packages.map((dependency) => {
    const item = element("article", "dependency-item");
    item.append(element("strong", "", dependency.name));
    item.append(element("span", "", `${dependency.installed ? "Disponible" : "Falta"} · ${dependency.detail}`));
    return item;
  }));

  const note = document.querySelector("#host-dependency-note");
  if (!status.missingPackages.length) {
    note.textContent = "Todas las dependencias de paquetes están instaladas.";
  } else if (!status.aptSupported) {
    note.textContent = `Faltan ${status.missingPackages.join(", ")}. La instalación automática solo está disponible en Debian y Ubuntu.`;
  } else if (!status.canInstall) {
    note.textContent = `Faltan ${status.missingPackages.join(", ")}. Se requiere acceso administrativo no interactivo a apt-get; el panel no solicita ni guarda contraseñas.`;
  } else {
    note.textContent = `Se instalarán desde los repositorios configurados: ${status.missingPackages.join(", ")}.`;
  }
  const button = document.querySelector("#install-host-dependencies");
  button.disabled = !status.canInstall || !status.missingPackages.length;
  button.textContent = status.missingPackages.length ? "Instalar dependencias faltantes" : "Todo instalado";
}

async function loadHostDependencyStatus() {
  const status = await request("/api/system/dependencies");
  renderHostDependencyStatus(status);
}

function detail(label, value) {
  const wrapper = element("div");
  wrapper.append(element("span", "detail-label", label));
  wrapper.append(element("span", "detail-value", value));
  return wrapper;
}

function createServerCard(server) {
  const card = element("article", "server-card");
  const header = element("div", "server-card-top");
  header.append(element("div", "server-cube", "▦"));

  const title = element("div", "server-title");
  title.append(element("h3", "", server.name));
  title.append(element("p", "", `${server.type} · ${server.version}`));
  header.append(title);

  const status = element("span", `status-pill ${server.status === "running" ? "" : server.status === "exited" || server.status === "created" ? "stopped" : "error"}`.trim());
  status.append(element("span", "pulse-dot"));
  status.append(document.createTextNode(server.status === "running" ? "En línea" : server.status === "exited" || server.status === "created" ? "Detenido" : server.status));
  header.append(status);
  card.append(header);

  const details = element("div", "server-details");
  details.append(detail("PUERTO", `:${server.hostPort}`));
  const dockerMemory = server.memoryLimit ? `${humanFileSize(server.memoryLimit)} límite` : "sin límite Docker";
  details.append(detail("RAM", `${server.memory} heap · ${dockerMemory}`));
  details.append(detail("ALMACENAMIENTO", server.storage === "directory" ? "Directorio local" : "Volumen Docker"));
  details.append(detail("ESTADO", server.status === "running" ? "Activo" : server.status === "exited" ? "En pausa" : server.status));
  card.append(details);

  const actions = element("div", "server-actions");
  const actionButton = (label, action, className) => {
    const button = element("button", `button ${className}`, label);
    button.type = "button";
    button.addEventListener("click", () => performAction(server, action, button));
    actions.append(button);
  };
  if (server.status === "running") {
    actionButton("Ⅱ  Detener", "stop", "button-quiet action-stop");
    actionButton("↻  Reiniciar", "restart", "button-quiet");
  } else {
    actionButton("▶  Iniciar", "start", "action-start");
  }
  const manageButton = element("button", "button button-quiet action-manage", "Administrar");
  manageButton.type = "button";
  manageButton.addEventListener("click", () => openManageModal(server));
  actions.append(manageButton);
  actionButton("Eliminar", "delete", "button-quiet action-delete");
  card.append(actions);
  return card;
}

function render() {
  list.replaceChildren(...servers.map(createServerCard));
  const running = servers.filter((server) => server.status === "running").length;
  const stopped = servers.filter((server) => server.status !== "running").length;
  document.querySelector("#total-count").textContent = String(servers.length);
  document.querySelector("#running-count").textContent = String(running);
  document.querySelector("#stopped-count").textContent = String(stopped);
  document.querySelector("#list-count").textContent = String(servers.length);
  document.querySelector("#nav-count").textContent = String(servers.length);
  emptyState.hidden = servers.length > 0;
  list.hidden = servers.length === 0;
}

async function loadServers() {
  const dockerStatus = document.querySelector("#docker-status");
  try {
    const result = await request("/api/servers");
    servers = result.servers;
    render();
    dockerStatus.classList.remove("disconnected");
    dockerStatus.lastChild.textContent = " Docker conectado";
    showNotice("");
    if (currentUser) loadEvents().catch(() => {});
  } catch (error) {
    dockerStatus.classList.add("disconnected");
    dockerStatus.lastChild.textContent = " Docker sin conexión";
    showNotice(error.message, true);
  }
}

async function performAction(server, action, button) {
  if (action === "delete" &&
      !window.confirm(`¿Eliminar "${server.name}"? Se borrarán el contenedor, el mundo guardado y todas sus copias locales. Esta acción no se puede deshacer.`)) {
    return;
  }
  button.disabled = true;
  try {
    if (action === "delete") {
      await request(`/api/servers/${server.id}`, { method: "DELETE" });
      showNotice(`Se eliminó "${server.name}" y sus datos locales, incluidas las copias de seguridad.`);
    } else {
      await request(`/api/servers/${server.id}/${action}`, { method: "POST", body: "{}" });
      showNotice(`Servidor "${server.name}": operación completada.`);
    }
    await loadServers();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
}

function managementMessage(message = "", isError = false) {
  managementError.textContent = message;
  managementError.classList.toggle("success", !isError && Boolean(message));
  managementError.hidden = !message;
}

function dismissAddonNotification() {
  addonNotificationId += 1;
  window.clearTimeout(addonNotificationTimer);
  window.clearTimeout(addonNotificationHideTimer);
  addonNotification.classList.remove("is-visible");
  addonNotificationHideTimer = window.setTimeout(() => {
    if (addonNotification.matches(":popover-open")) addonNotification.hidePopover();
  }, 280);
}

function showAddonNotification(message, isError = false) {
  const notificationId = ++addonNotificationId;
  window.clearTimeout(addonNotificationTimer);
  window.clearTimeout(addonNotificationHideTimer);
  addonNotification.classList.remove("is-visible", "error");
  addonNotification.classList.toggle("error", isError);
  addonNotification.setAttribute("role", isError ? "alert" : "status");
  addonNotification.setAttribute("aria-live", isError ? "assertive" : "polite");
  addonNotification.querySelector(".addon-notification-icon").textContent = isError ? "×" : "✓";
  addonNotification.querySelector(".addon-notification-text").textContent = message;
  if (!addonNotification.matches(":popover-open")) addonNotification.showPopover();
  void addonNotification.offsetWidth;
  window.requestAnimationFrame(() => {
    if (notificationId === addonNotificationId) addonNotification.classList.add("is-visible");
  });

  addonNotificationTimer = window.setTimeout(() => {
    if (notificationId !== addonNotificationId) return;
    addonNotification.classList.remove("is-visible");
    addonNotificationHideTimer = window.setTimeout(() => {
      if (notificationId === addonNotificationId && addonNotification.matches(":popover-open")) {
        addonNotification.hidePopover();
      }
    }, 280);
  }, isError ? 8000 : 5500);
}

function appendConsole(text) {
  consoleOutput.textContent += text;
  if (consoleOutput.textContent.length > 200_000) {
    consoleOutput.textContent = consoleOutput.textContent.slice(-150_000);
  }
  consoleOutput.scrollTop = consoleOutput.scrollHeight;
}

function connectLogs() {
  if (!managingServer || logConnection) return;
  logConnection = new EventSource(`/api/servers/${managingServer.id}/logs`);
  logConnection.addEventListener("message", (event) => {
    try {
      appendConsole(JSON.parse(event.data));
    } catch {
      appendConsole(event.data);
    }
  });
  logConnection.addEventListener("error", (event) => {
    if (event.data) {
      try {
        appendConsole(`\n[Error de logs] ${JSON.parse(event.data)}\n`);
      } catch {
        appendConsole(`\n[Error de logs] ${event.data}\n`);
      }
    } else {
      showAddonNotification("Se perdió la conexión de logs; se intentará reconectar.", true);
    }
  });
}

function selectManageTab(tabName) {
  document.querySelectorAll(".manage-tab").forEach((tab) => {
    const active = tab.dataset.tab === tabName;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".manage-panel").forEach((panel) => {
    panel.hidden = panel.dataset.panel !== tabName;
  });
  if (tabName === "console") connectLogs();
  else if (logConnection) {
    logConnection.close();
    logConnection = null;
  }
  if (tabName === "addons") fetchAddonSearchResults(0, false);
  if (resourcePoll) window.clearInterval(resourcePoll);
  resourcePoll = null;
  if (tabName === "resources") {
    loadResources().catch((error) => managementMessage(error.message, true));
    loadSchedule().catch((error) => managementMessage(error.message, true));
    resourcePoll = window.setInterval(() => loadResources().catch((error) => managementMessage(error.message, true)), 10_000);
  }
  if (tabName === "files") loadServerFiles().catch((error) => managementMessage(error.message, true));
}

function renderPlayerLists(players) {
  const groups = [
    ["En línea", players.online],
    ["Lista blanca", players.whitelist],
    ["Operadores", players.operators],
    ["Baneados", players.banned]
  ];
  playerLists.replaceChildren(...groups.map(([label, names]) => {
    const group = element("div", "player-list");
    group.append(element("h4", "", label));
    group.append(element("p", "", names.length ? names.join(", ") : "Ninguno"));
    return group;
  }));
}

async function loadPlayers() {
  const result = await request(`/api/servers/${managingServer.id}/players`);
  renderPlayerLists(result.players);
}

async function loadProperties() {
  const result = await request(`/api/servers/${managingServer.id}/properties`);
  const defaults = {
    difficulty: "easy",
    gamemode: "survival",
    "max-players": "20",
    motd: "A Minecraft Server",
    pvp: "true",
    "online-mode": "true",
    "allow-flight": "false",
    "spawn-protection": "16",
    "view-distance": "10",
    "simulation-distance": "10",
    "white-list": "false"
  };
  const form = document.querySelector("#properties-form");
  for (const [key, fallback] of Object.entries(defaults)) {
    form.elements.namedItem(key).value = result.properties[key] ?? fallback;
  }
}

function humanFileSize(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / (1024 ** index)).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

async function loadBackups() {
  const result = await request(`/api/servers/${managingServer.id}/backups`);
  document.querySelector("#backup-retention").value = String(result.retention);
  document.querySelector("#backup-storage-note").textContent = `Puntos de restauración comprimidos en .tar.gz. El panel guarda una copia antes de restaurar y vuelve a ella si Minecraft no inicia. No requiere Btrfs.${result.remote ? " También se exportan a la ubicación externa configurada." : ""}`;
  if (!result.backups.length) {
    backupList.replaceChildren(element("p", "backup-empty", "Todavía no hay copias de este mundo."));
    return;
  }
  backupList.replaceChildren(...result.backups.map((backup) => {
    const item = element("article", "backup-item");
    const info = element("div", "backup-item-info");
    const type = backup.backend === "btrfs" ? "Punto heredado" : backup.backend === "remote" ? "Copia externa"
      : backup.automatic ? "Automático" : backup.id.startsWith("safety-") ? "Seguridad previa a restauración" : "Manual";
    info.append(element("strong", "", `${type} · ${new Date(backup.created).toLocaleString()}`));
    info.append(element("span", "", `${backup.size === null ? "Formato anterior" : humanFileSize(backup.size)} · ${backup.id}`));
    item.append(info);
    const download = element("a", "button button-quiet", "Descargar");
    download.href = `/api/servers/${managingServer.id}/backups/download?id=${encodeURIComponent(backup.id)}`;
    download.setAttribute("download", "");
    item.append(download);
    const restore = element("button", "button button-quiet", "Restaurar");
    restore.type = "button";
    restore.addEventListener("click", () => restoreBackup(backup));
    item.append(restore);
    const remove = element("button", "button button-quiet action-delete", "Eliminar");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!window.confirm(`¿Eliminar la copia "${backup.id}"?`)) return;
      try {
        await request(`/api/servers/${managingServer.id}/backups/delete`, { method: "DELETE", body: JSON.stringify({ backupId: backup.id }) });
        await loadBackups();
        managementMessage("Se eliminó la copia.");
      } catch (error) { managementMessage(error.message, true); }
    });
    item.append(remove);
    return item;
  }));
}

async function loadResources() {
  if (!managingServer) return;
  const result = await request(`/api/servers/${managingServer.id}/resources`);
  const values = [];
  if (result.docker) {
    if (result.players) values.push(["Jugadores en línea", `${result.players.online} / ${result.players.maximum}`]);
    values.push(["CPU del servidor", result.docker.cpuPercent]);
    values.push(["RAM del contenedor", `${result.docker.memoryUsage} (${result.docker.memoryPercent})`]);
    values.push(["Red", result.docker.networkIO]);
    values.push(["Disco leído/escrito", result.docker.blockIO]);
    values.push(["Procesos", result.docker.pids]);
  } else values.push(["Servidor", "Detenido"]);
  values.push(["RAM libre del host", `${humanFileSize(result.host.memoryFree)} / ${humanFileSize(result.host.memoryTotal)}`]);
  values.push(["Carga promedio del host", result.host.loadAverage.map((value) => value.toFixed(2)).join(" · ")]);
  if (result.host.disk) values.push(["Disco del host", `${humanFileSize(result.host.disk.availableBytes)} libres de ${humanFileSize(result.host.disk.totalBytes)}`]);
  const metrics = document.querySelector("#resource-metrics");
  metrics.replaceChildren(...values.map(([label, value]) => {
    const card = element("div", "resource-metric");
    card.append(element("span", "detail-label", label), element("strong", "", String(value)));
    return card;
  }));
  const form = document.querySelector("#resource-form");
  const storedLimit = result.limits.memoryBytes ? `${Math.round(result.limits.memoryBytes / 1024 ** 3)}G` : "";
  if ([...form.elements.memoryLimit.options].some((option) => option.value === storedLimit)) form.elements.memoryLimit.value = storedLimit;
  else form.elements.memoryLimit.value = `${Math.max(2, Number((managingServer.memory || "2G").replace(/G$/i, "")) + 1)}G`;
  if (result.limits.cpuCount && [...form.elements.cpuLimit.options].some((option) => Number(option.value) === result.limits.cpuCount)) {
    form.elements.cpuLimit.value = String(result.limits.cpuCount);
  }
}

async function loadSchedule() {
  if (!managingServer) return;
  const result = await request(`/api/servers/${managingServer.id}/schedule`);
  document.querySelector("#schedule-form").elements.restartAt.value = result.restartAt;
}

async function loadServerFiles(nextPath = currentServerFilePath) {
  if (!managingServer) return;
  const params = new URLSearchParams({ path: nextPath });
  const result = await request(`/api/servers/${managingServer.id}/files?${params}`);
  currentServerFilePath = result.path;
  document.querySelector("#server-files-path").value = currentServerFilePath;
  const list = document.querySelector("#server-file-list");
  const entries = result.files.map((file) => {
    const item = element("article", "server-file-item");
    const info = element("div", "backup-item-info");
    info.append(element("strong", "", file.name));
    info.append(element("span", "", `${file.type === "directory" ? "Carpeta" : file.type === "symlink" ? "Enlace" : "Archivo"} · ${humanFileSize(file.size)}`));
    item.append(info);
    if (file.type === "directory") {
      const open = element("button", "button button-quiet", "Abrir");
      open.type = "button";
      open.addEventListener("click", () => loadServerFiles([currentServerFilePath, file.name].filter(Boolean).join("/"))
        .catch((error) => managementMessage(error.message, true)));
      item.append(open);
    } else if (file.type === "file") {
      const download = element("a", "button button-quiet", "Descargar");
      const filePath = [currentServerFilePath, file.name].filter(Boolean).join("/");
      download.href = `/api/servers/${managingServer.id}/files/download?path=${encodeURIComponent(filePath)}`;
      download.setAttribute("download", "");
      item.append(download);
    }
    if (file.type !== "symlink") {
      const remove = element("button", "button button-quiet action-delete", "Eliminar");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!window.confirm(`¿Borrar "${file.name}" del servidor?`)) return;
        try {
          await request(`/api/servers/${managingServer.id}/files`, { method: "DELETE", body: JSON.stringify({ path: [currentServerFilePath, file.name].filter(Boolean).join("/") }) });
          await loadServerFiles();
        } catch (error) { managementMessage(error.message, true); }
      });
      item.append(remove);
    }
    return item;
  });
  list.replaceChildren(...(entries.length ? entries : [element("p", "backup-empty", "Esta carpeta está vacía.")]));
}

async function loadAddons(checkUpdates = false) {
  const endpoint = checkUpdates ? "addons/updates" : "addons";
  const result = await request(`/api/servers/${managingServer.id}/${endpoint}`);
  if (!result.addons.length) {
    addonList.replaceChildren(element("p", "backup-empty", "Todavía no hay archivos .jar instalados."));
    return;
  }
  addonList.replaceChildren(...result.addons.map((addon) => {
    const item = element("article", "backup-item");
    const info = element("div", "backup-item-info");
    const title = addon.projectTitle ? `${addon.projectTitle} · ${addon.name}` : addon.name;
    info.append(element("strong", "", title));
    info.append(element("span", "", humanFileSize(addon.size)));
    if (checkUpdates) {
      const statusText = addon.status === "current"
        ? `Al día · versión ${addon.currentVersion}`
        : addon.status === "update-available"
          ? `Actualización disponible · ${addon.currentVersion} → ${addon.latestVersion}`
          : addon.status === "no-compatible-version"
            ? `Versión ${addon.currentVersion} · no hay una versión estable compatible`
            : "No identificado en Modrinth; no se puede comprobar automáticamente";
      const status = element("span", `addon-version-status${addon.status === "update-available" ? " addon-update-available" : ""}`, statusText);
      info.append(status);
    } else {
      info.append(element("span", "addon-version-status", "Pulsa «Verificar versiones» para comprobar si hay actualizaciones."));
    }
    item.append(info);
    if (checkUpdates && addon.status === "update-available") {
      const update = element("button", "button button-quiet", "Actualizar");
      update.type = "button";
      update.addEventListener("click", () => updateAddon(addon, update));
      item.append(update);
    }
    const remove = element("button", "button button-quiet action-delete", "Eliminar");
    remove.type = "button";
    remove.addEventListener("click", () => removeAddon(addon));
    item.append(remove);
    return item;
  }));
}

async function updateAddon(addon, button) {
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = "Descargando…";
  managementMessage(`Descargando actualización de ${addon.projectTitle || addon.name}…`);
  try {
    const result = await request(`/api/servers/${managingServer.id}/addons/update`, {
      method: "POST",
      body: JSON.stringify({ name: addon.name, sha512: addon.sha512 })
    });
    showAddonNotification("Mod actualizado. Reinicia el servidor para cargar la nueva versión.");
    try {
      await loadAddons(true);
      managementMessage(`${result.projectTitle || result.addon.name} se actualizó a ${result.version}. Reinicia el servidor para aplicar el cambio.`);
    } catch (error) {
      managementMessage(`${result.projectTitle || result.addon.name} se actualizó a ${result.version}; no se pudo volver a verificar la lista: ${error.message}`, true);
    }
  } catch (error) {
    managementMessage(error.message, true);
    button.disabled = false;
    button.textContent = originalText;
  }
}

async function loadModConfigs(selectedPath = "") {
  const select = document.querySelector("#mod-config-file");
  const content = document.querySelector("#mod-config-content");
  const save = document.querySelector("#save-mod-config");
  const status = document.querySelector("#mod-config-status");
  const result = await request(`/api/servers/${managingServer.id}/mod-configs`);
  select.replaceChildren();
  if (!result.files.length) {
    select.append(new Option("No hay archivos de configuración", ""));
    content.value = "";
    content.disabled = true;
    save.disabled = true;
    currentModConfig = null;
    document.querySelector("#mod-config-fields").replaceChildren();
    selectModConfigMode("controls");
    status.textContent = "Los mods aún no han creado archivos en config/.";
    return;
  }
  for (const file of result.files) select.add(new Option(`${file.path} · ${humanFileSize(file.size)}`, file.path));
  const nextPath = result.files.some((file) => file.path === selectedPath) ? selectedPath : result.files[0].path;
  select.value = nextPath;
  await openModConfig(nextPath);
}

async function openModConfig(filePath) {
  const content = document.querySelector("#mod-config-content");
  const save = document.querySelector("#save-mod-config");
  const status = document.querySelector("#mod-config-status");
  if (!filePath) return;
  content.disabled = true;
  save.disabled = true;
  status.textContent = "Cargando archivo…";
  const result = await request(`/api/servers/${managingServer.id}/mod-configs?path=${encodeURIComponent(filePath)}`);
  content.value = result.content;
  content.disabled = false;
  save.disabled = false;
  status.textContent = `${filePath} · ${humanFileSize(new Blob([result.content]).size)}`;
  currentModConfig = parseModConfig(filePath, result.content);
  renderModConfigFields();
  selectModConfigMode(currentModConfig.bindings.length ? "controls" : "source");
}

function parseModConfig(filePath, source) {
  const extension = filePath.split(".").pop().toLowerCase();
  if (["json", "json5"].includes(extension)) {
    try {
      const document = JSON.parse(source);
      const bindings = [];
      const visit = (value, path) => {
        if (value && typeof value === "object") {
          for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
          return;
        }
        if (!path.length || value === null || !["boolean", "number", "string"].includes(typeof value)) return;
        bindings.push({
          label: String(path[path.length - 1]),
          path: path.join(" › "),
          type: typeof value,
          value,
          set(next) {
            let parent = document;
            for (const key of path.slice(0, -1)) parent = parent[key];
            parent[path[path.length - 1]] = next;
          }
        });
      };
      visit(document, []);
      return { bindings, serialize: () => `${JSON.stringify(document, null, 2)}\n` };
    } catch {
      return { bindings: [], serialize: () => source };
    }
  }

  const lines = source.split("\n");
  const bindings = [];
  let section = "";
  for (const [index, line] of lines.entries()) {
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      continue;
    }
    const match = line.match(/^(\s*(?:[A-Za-z0-9_.-]+|"[^"\n]+"|'[^'\n]+')\s*[=:]\s*)(.*)$/);
    const yamlMatch = extension === "yaml" || extension === "yml"
      ? line.match(/^(\s*[A-Za-z0-9_.-]+\s*:\s+)(.*)$/)
      : null;
    const parsedLine = match || yamlMatch;
    if (!parsedLine) continue;
    const prefix = parsedLine[1];
    const raw = parsedLine[2];
    const commentIndex = findInlineConfigComment(raw);
    const tokenAndSpace = commentIndex < 0 ? raw : raw.slice(0, commentIndex);
    const token = tokenAndSpace.trimEnd();
    const suffix = raw.slice(token.length);
    const parsed = parseConfigScalar(token);
    if (!parsed) continue;
    const keyMatch = prefix.match(/(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*[=:]/);
    const key = keyMatch && (keyMatch[1] || keyMatch[2] || keyMatch[3]);
    if (!key) continue;
    const fieldPath = [section, key].filter(Boolean).join(".");
    bindings.push({
      label: key,
      path: fieldPath,
      type: parsed.type,
      value: parsed.value,
      set(next) {
        lines[index] = `${prefix}${formatConfigScalar(next, parsed)}${suffix}`;
      }
    });
  }
  return { bindings, serialize: () => lines.join("\n") };
}

function findInlineConfigComment(value) {
  let quote = "";
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) { escaped = false; continue; }
    if (character === "\\" && quote === '"') { escaped = true; continue; }
    if (quote) {
      if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'") { quote = character; continue; }
    if ((character === "#" || character === ";") && index > 0 && /\s/.test(value[index - 1])) return index;
  }
  return -1;
}

function parseConfigScalar(token) {
  if (/^(true|false)$/i.test(token)) return { type: "boolean", value: token.toLowerCase() === "true" };
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) {
    const value = Number(token);
    if (Number.isFinite(value)) return { type: "number", value };
  }
  if (token.startsWith('"') && token.endsWith('"')) {
    try {
      const value = JSON.parse(token);
      return typeof value === "string" ? { type: "string", value, quote: '"' } : null;
    } catch { return null; }
  }
  if (token.startsWith("'") && token.endsWith("'")) {
    return { type: "string", value: token.slice(1, -1).replace(/''/g, "'"), quote: "'" };
  }
  if (token && !/[\[\]{},]/.test(token)) return { type: "string", value: token, quote: "" };
  return null;
}

function formatConfigScalar(value, parsed) {
  if (parsed.type === "boolean") return String(value);
  if (parsed.type === "number") return String(value);
  if (parsed.quote === "'") return `'${String(value).replace(/'/g, "''")}'`;
  if (parsed.quote === '"' || /[\s#;]/.test(String(value))) return JSON.stringify(String(value));
  return String(value);
}

function renderModConfigFields() {
  const container = document.querySelector("#mod-config-fields");
  const note = document.querySelector("#mod-config-mode-note");
  const content = document.querySelector("#mod-config-content");
  if (!currentModConfig || !currentModConfig.bindings.length) {
    container.replaceChildren(element("p", "backup-empty", "Este archivo usa una estructura que no se puede convertir con seguridad en controles. Puedes editarlo en la vista Archivo."));
    note.textContent = "";
    return;
  }
  note.textContent = "Los valores sencillos se muestran como controles. Las listas y opciones avanzadas se conservan en el archivo.";
  container.replaceChildren(...currentModConfig.bindings.map((binding) => {
    const row = element("label", "mod-config-row");
    const description = element("span", "mod-config-label");
    description.append(element("strong", "", binding.label), element("small", "", binding.path));
    let control;
    if (binding.type === "boolean") {
      control = element("input", "mod-config-toggle");
      control.type = "checkbox";
      control.checked = binding.value;
    } else {
      control = element("input", "text-input mod-config-value");
      control.type = binding.type === "number" ? "number" : "text";
      control.value = String(binding.value);
      if (binding.type === "number") control.step = "any";
    }
    control.setAttribute("aria-label", binding.path);
    control.addEventListener("change", () => {
      if (binding.type === "number" && control.value.trim() === "") return;
      const next = binding.type === "boolean" ? control.checked
        : binding.type === "number" ? Number(control.value) : control.value;
      if (binding.type === "number" && !Number.isFinite(next)) return;
      binding.value = next;
      binding.set(next);
      content.value = currentModConfig.serialize();
      document.querySelector("#mod-config-status").textContent = "Cambios sin guardar.";
    });
    row.append(description, control);
    return row;
  }));
}

function selectModConfigMode(mode) {
  modConfigMode = mode;
  const source = document.querySelector("#mod-config-content");
  const fields = document.querySelector("#mod-config-fields");
  source.hidden = mode !== "source";
  fields.hidden = mode !== "controls";
  document.querySelectorAll("[data-config-mode]").forEach((button) => {
    const active = button.dataset.configMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
}

function renderAddonSearchResults(projects, append = false) {
  if (!projects.length && !append) {
    addonSearchResults.replaceChildren(element("p", "backup-empty", "No se encontraron proyectos compatibles con estos filtros."));
    return;
  }
  const items = projects.map((project) => {
    const item = element("article", "addon-search-result");
    const icon = element("div", "addon-search-result-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = project.title.charAt(0).toUpperCase();
    if (project.iconUrl) {
      const image = element("img");
      image.src = project.iconUrl;
      image.alt = "";
      image.loading = "lazy";
      image.addEventListener("error", () => {
        icon.textContent = project.title.charAt(0).toUpperCase();
      });
      icon.replaceChildren(image);
    }
    const info = element("div", "addon-search-result-info");
    const projectLink = element("a", "", project.title);
    projectLink.href = `https://modrinth.com/${managingServer.type === "PAPER" ? "plugin" : "mod"}/${encodeURIComponent(project.slug)}`;
    projectLink.target = "_blank";
    projectLink.rel = "noopener noreferrer";
    info.append(projectLink);
    info.append(element("p", "", project.description));
    const details = [
      project.author,
      `${new Intl.NumberFormat("es").format(project.downloads)} descargas`,
      ...project.categories
    ];
    info.append(element("span", "", details.join(" · ")));
    item.append(icon, info);
    const install = element("button", "button button-primary", "Instalar");
    install.type = "button";
    install.addEventListener("click", () => installAddon(project, install));
    item.append(install);
    return item;
  });
  if (append) addonSearchResults.append(...items);
  else addonSearchResults.replaceChildren(...items);
}

async function fetchAddonSearchResults(offset, append) {
  const requestId = ++addonSearchRequestId;
  const form = document.querySelector("#addon-search-form");
  const params = new URLSearchParams(new FormData(form));
  params.set("q", (params.get("query") || "").trim());
  params.delete("query");
  params.set("openSource", String(document.querySelector("#addon-search-open-source").checked));
  params.set("offset", String(offset));
  const button = document.querySelector("#search-addons");
  button.disabled = true;
  addonSearchMore.disabled = true;
  addonSearchStatus.textContent = "Buscando proyectos compatibles en Modrinth…";
  if (!append) addonSearchResults.replaceChildren();
  try {
    const result = await request(`/api/servers/${managingServer.id}/addons/search?${params}`);
    if (requestId !== addonSearchRequestId) return;
    renderAddonSearchResults(result.projects, append);
    const shown = Math.min(result.offset + result.projects.length, result.total);
    addonSearchStatus.textContent = `${shown} de ${new Intl.NumberFormat("es").format(result.total)} resultados para Minecraft ${result.minecraftVersion}.`;
    addonSearchMore.hidden = shown >= result.total || shown >= 1000 || result.projects.length === 0;
    addonSearchMore.dataset.offset = String(result.offset + result.projects.length);
  } catch (error) {
    if (requestId !== addonSearchRequestId) return;
    addonSearchStatus.textContent = error.message;
    addonSearchMore.hidden = true;
  } finally {
    if (requestId === addonSearchRequestId) {
      button.disabled = false;
      addonSearchMore.disabled = false;
    }
  }
}

async function searchAddons(event) {
  event.preventDefault();
  window.clearTimeout(addonSearchTimer);
  const query = document.querySelector("#addon-search-query").value.trim();
  if (query.length === 1) {
    addonSearchRequestId += 1;
    addonSearchResults.replaceChildren();
    addonSearchMore.hidden = true;
    addonSearchStatus.textContent = "Escribe al menos 2 caracteres o deja la búsqueda vacía para explorar el catálogo.";
    document.querySelector("#search-addons").disabled = false;
    addonSearchMore.disabled = false;
    return;
  }
  await fetchAddonSearchResults(0, false);
}

function scheduleAddonSearch() {
  window.clearTimeout(addonSearchTimer);
  const query = document.querySelector("#addon-search-query").value.trim();
  if (query.length === 1) {
    addonSearchRequestId += 1;
    addonSearchResults.replaceChildren();
    addonSearchMore.hidden = true;
    addonSearchStatus.textContent = "Escribe al menos 2 caracteres para buscar.";
    document.querySelector("#search-addons").disabled = false;
    addonSearchMore.disabled = false;
    return;
  }
  addonSearchTimer = window.setTimeout(() => fetchAddonSearchResults(0, false), 300);
}

async function loadMoreAddonResults() {
  const offset = Number(addonSearchMore.dataset.offset);
  if (!Number.isInteger(offset) || offset < 1) return;
  await fetchAddonSearchResults(offset, true);
}

async function installAddon(project, button) {
  button.disabled = true;
  try {
    const installDependencies = document.querySelector("#addon-install-dependencies").checked;
    const result = await request(`/api/servers/${managingServer.id}/addons/install`, {
      method: "POST",
      body: JSON.stringify({ projectId: project.id, installDependencies })
    });
    const dependencyCount = (result.installedAddons || []).filter((addon) => addon.dependency).length;
    const dependencyMessage = dependencyCount
      ? ` y ${dependencyCount} dependencia${dependencyCount === 1 ? "" : "s"} obligatoria${dependencyCount === 1 ? "" : "s"}`
      : "";
    const externalMessage = result.externalDependencies?.length
      ? ` Revisa manualmente las dependencias externas: ${result.externalDependencies.join(", ")}.`
      : "";
    const successMessage = `Se instaló ${project.title} ${result.addon.version} (${result.minecraftVersion})${dependencyMessage}.${externalMessage} Reinicia el servidor para cargarlo.`;
    try {
      await loadAddons();
      showAddonNotification(successMessage);
    } catch (error) {
      showAddonNotification(`${successMessage} No se pudo actualizar la lista: ${error.message}`, true);
    }
  } catch (error) {
    showAddonNotification(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function removeAddon(addon) {
  if (!window.confirm(`¿Eliminar "${addon.name}" del servidor?`)) return;
  try {
    await request(`/api/servers/${managingServer.id}/addons`, {
      method: "DELETE",
      body: JSON.stringify({ name: addon.name })
    });
    try {
      await loadAddons();
      managementMessage("Archivo eliminado. Reinicia el servidor para aplicar el cambio.");
    } catch (error) {
      managementMessage(`El archivo se eliminó, pero no se pudo actualizar la lista: ${error.message}`, true);
    }
  } catch (error) {
    managementMessage(error.message, true);
  }
}

function renderFabricInstallerStatus(status) {
  const startButton = document.querySelector("#start-fabric-installer");
  const loaderVersionInput = document.querySelector("#fabric-loader-version");
  startButton.disabled = fabricInstallerStarting || Boolean(status.active);
  startButton.textContent = fabricInstallerStarting
    ? "Instalando…"
    : status.active ? "Instalación en curso" : "Instalar Fabric";
  loaderVersionInput.disabled = Boolean(status.active);
  if (status.active) loaderVersionInput.value = status.loaderVersion || "";
  fabricInstallerActions.hidden = !status.active;
  document.querySelector("#finish-fabric-installer").disabled =
    !status.installerExited || status.installerResult !== "success";
  fabricInstallerOutput.textContent = status.installerLog || (status.active
    ? "Preparando el instalador y esperando su salida…"
    : "La salida del instalador aparecerá aquí.");
  if (!status.active) {
    fabricInstallerStatus.textContent = "El instalador CLI todavía no se ha ejecutado.";
    return;
  }
  if (!status.running) {
    fabricInstallerStatus.textContent = "El contenedor de instalación se detuvo. Cancela y vuelve a intentarlo.";
    return;
  }
  if (status.installerExited) {
    fabricInstallerStatus.textContent = status.installerResult === "success"
      ? "La instalación de Fabric terminó correctamente. Puedes aplicar los archivos al servidor."
      : `El instalador terminó con un error (${status.installerResult}). Revisa la salida y cancela la sesión para volver a intentarlo.`;
  } else {
    const gameVersion = status.minecraftVersion === "LATEST"
      ? "la versión más reciente"
      : `Minecraft ${status.minecraftVersion}`;
    const loader = status.loaderVersion || "la última versión del cargador";
    fabricInstallerStatus.textContent = `Instalando ${gameVersion} con ${loader} en un contenedor temporal…`;
  }
}

async function loadFabricInstallerStatus() {
  const status = await request(`/api/servers/${managingServer.id}/fabric-installer`);
  renderFabricInstallerStatus(status);
  return status;
}

async function openManageModal(server) {
  managingServer = server;
  document.querySelector("#manage-title").textContent = `${server.name}.`;
  document.querySelector("#manage-server-subtitle").textContent = `${server.type} · ${server.version} · ${server.status}`;
  document.querySelector("#fabric-minecraft-version").textContent =
    server.version === "LATEST" ? "Última disponible" : server.version;
  document.querySelector("#fabric-loader-version").value = "";
  document.querySelector("#fabric-loader-version").disabled = false;
  fabricInstallerTab.hidden = server.type !== "FABRIC";
  const supportsMods = ["FABRIC", "FORGE"].includes(server.type);
  modConfigsTab.hidden = !supportsMods;
  addonsTab.hidden = !supportsMods && server.type !== "PAPER";
  addonsTab.textContent = supportsMods ? "Mods" : "Plugins";
  document.querySelector("#addons-title").textContent = supportsMods ? `Mods de ${server.type === "FORGE" ? "Forge" : "Fabric"}` : "Plugins de Paper";
  document.querySelector("#addons-description").textContent = supportsMods
    ? `Sube archivos .jar compatibles con ${server.type === "FORGE" ? "Forge" : "Fabric"} y esta versión de Minecraft.`
    : "Sube plugins .jar compatibles con Paper y esta versión de Minecraft.";
  document.querySelector("#addon-file").value = "";
  document.querySelector("#addon-install-dependencies").checked = true;
  currentServerFilePath = "";
  document.querySelector("#server-files-path").value = "";
  document.querySelector("#server-file-upload").value = "";
  document.querySelector("#update-server-form").elements.type.value = server.type;
  document.querySelector("#update-server-form").elements.version.value = server.version;
  document.querySelector("#addon-search-query").value = "";
  addonSearchResults.replaceChildren();
  addonSearchStatus.textContent = "";
  managementMessage("");
  consoleOutput.textContent = "";
  selectManageTab("console");
  manageModal.showModal();
  if (installerPoll) window.clearInterval(installerPoll);
  installerPoll = server.type === "FABRIC"
    ? window.setInterval(() => loadFabricInstallerStatus().catch((error) => managementMessage(error.message, true)), 5_000)
    : null;

  let tasks;
  if (server.status === "running") {
    tasks = [loadPlayers(), loadProperties(), loadBackups()];
  } else {
    playerLists.replaceChildren(element("p", "backup-empty", "Inicia el servidor para consultar o administrar jugadores."));
    tasks = [loadProperties(), loadBackups()];
  }
  if (supportsMods || server.type === "PAPER") tasks.push(loadAddons());
  if (supportsMods) tasks.push(loadModConfigs());
  if (server.type === "FABRIC") tasks.push(loadFabricInstallerStatus());
  const results = await Promise.allSettled(tasks);
  const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason.message);
  if (errors.length) managementMessage(errors.join(" "), true);
}

async function restoreBackup(backup) {
  if (!window.confirm(`¿Restaurar "${backup.id}"? Se reemplazará el mundo actual. El panel guardará antes una copia de seguridad para recuperación.`)) {
    return;
  }
  managementMessage("Restaurando el mundo…");
  try {
    await request(`/api/servers/${managingServer.id}/backups/restore`, {
      method: "POST",
      body: JSON.stringify({ backupId: backup.id, confirm: true })
    });
    await Promise.all([loadBackups(), loadServers()]);
    managementMessage("El mundo se restauró correctamente.");
  } catch (error) {
    managementMessage(error.message, true);
  }
}

async function startFabricInstaller() {
  const button = document.querySelector("#start-fabric-installer");
  fabricInstallerStarting = true;
  button.disabled = true;
  button.textContent = "Instalando…";
  managementMessage("");
  let active = false;
  try {
    const status = await request(`/api/servers/${managingServer.id}/fabric-installer`, {
      method: "POST",
      body: JSON.stringify({
        loaderVersion: document.querySelector("#fabric-loader-version").value.trim()
      })
    });
    active = status.active;
    renderFabricInstallerStatus(status);
    managementMessage("Se inició el instalador CLI de Fabric.");
  } catch (error) {
    managementMessage(error.message, true);
  } finally {
    fabricInstallerStarting = false;
    button.disabled = active;
    button.textContent = active ? "Instalación en curso" : "Instalar Fabric";
  }
}

async function finishFabricInstaller() {
  const button = document.querySelector("#finish-fabric-installer");
  button.disabled = true;
  managementMessage("Aplicando Fabric al contenedor del servidor…");
  try {
    const result = await request(`/api/servers/${managingServer.id}/fabric-installer/finish`, {
      method: "POST"
    });
    managingServer = result.server;
    await loadServers();
    renderFabricInstallerStatus({ active: false });
    managementMessage("Fabric quedó instalado y el contenedor está preparado para iniciar.");
  } catch (error) {
    managementMessage(error.message, true);
    button.disabled = false;
  }
}

async function cancelFabricInstaller() {
  if (!window.confirm("¿Cancelar la sesión del instalador Fabric? Los archivos temporales no se aplicarán al mundo.")) return;
  const button = document.querySelector("#cancel-fabric-installer");
  button.disabled = true;
  try {
    await request(`/api/servers/${managingServer.id}/fabric-installer`, { method: "DELETE" });
    renderFabricInstallerStatus({ active: false });
    managementMessage("Se canceló la instalación y se eliminaron sus archivos temporales.");
  } catch (error) {
    managementMessage(error.message, true);
  } finally {
    button.disabled = false;
  }
}

function openModal() {
  form.reset();
  document.querySelector("#server-type").value = "PAPER";
  document.querySelector("#server-version").value = "LATEST";
  document.querySelector("#server-port").value = "25565";
  document.querySelector("#server-memory").value = "2G";
  document.querySelector("#server-memory-limit").value = "3G";
  document.querySelector("#server-cpu-limit").value = "2";
  formError.hidden = true;
  formError.textContent = "";
  modal.showModal();
  document.querySelector("#server-name").focus();
}

document.querySelector("#open-create").addEventListener("click", openModal);
document.querySelector("#empty-create").addEventListener("click", openModal);
document.querySelector("#close-modal").addEventListener("click", () => modal.close());
document.querySelector("#cancel-create").addEventListener("click", () => modal.close());
document.querySelector("#refresh").addEventListener("click", loadServers);
document.querySelector("#server-memory").addEventListener("change", (event) => {
  const heap = Number(event.currentTarget.value.replace(/G$/i, ""));
  const limit = document.querySelector("#server-memory-limit");
  const minimum = heap + 1;
  if (Number(limit.value.replace(/G$/i, "")) < minimum) {
    const option = [...limit.options].find((item) => Number(item.value.replace(/G$/i, "")) >= minimum);
    if (option) limit.value = option.value;
  }
});
document.querySelector("#close-manage-modal").addEventListener("click", () => manageModal.close());
manageUsersButton.addEventListener("click", async () => {
  try {
    await loadUsers();
    usersModal.showModal();
  } catch (error) { showNotice(error.message, true); }
});
document.querySelector("#close-users-modal").addEventListener("click", () => usersModal.close());
manageDependenciesButton.addEventListener("click", async () => {
  document.querySelector("#host-dependency-error").hidden = true;
  try {
    await loadHostDependencyStatus();
    dependenciesModal.showModal();
  } catch (error) { showNotice(error.message, true); }
});
document.querySelector("#close-dependencies-modal").addEventListener("click", () => dependenciesModal.close());
document.querySelector("#install-host-dependencies").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const errorBox = document.querySelector("#host-dependency-error");
  errorBox.hidden = true;
  button.disabled = true;
  button.textContent = "Instalando paquetes…";
  try {
    const result = await request("/api/system/dependencies", { method: "POST", body: "{}" });
    renderHostDependencyStatus(result.status);
    document.querySelector("#host-dependency-note").textContent = result.installedPackages.length
      ? `Instalación completada: ${result.installedPackages.join(", ")}.`
      : "No faltaban paquetes por instalar.";
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    try { await loadHostDependencyStatus(); } catch {}
  } finally {
    if (button.isConnected) {
      const status = await request("/api/system/dependencies").catch(() => null);
      if (status) renderHostDependencyStatus(status);
    }
  }
});
document.querySelector("#open-alerts").addEventListener("click", async () => {
  try {
    await loadEvents();
    document.querySelector("#alerts-modal").showModal();
  } catch (error) { showNotice(error.message, true); }
});
document.querySelector("#close-alerts-modal").addEventListener("click", () => document.querySelector("#alerts-modal").close());
document.querySelector("#user-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = document.querySelector("#user-form-error");
  const button = form.querySelector("button[type=submit]");
  errorBox.hidden = true;
  button.disabled = true;
  try {
    const data = Object.fromEntries(new FormData(form));
    data.serverIds = [...document.querySelector("#user-server-ids").selectedOptions].map((option) => option.value);
    const result = await request("/api/users", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    await loadUsers();
    showNotice(`Se creó la cuenta ${result.user.username}.`);
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  } finally { button.disabled = false; }
});
manageModal.addEventListener("close", () => {
  dismissAddonNotification();
  if (logConnection) logConnection.close();
  logConnection = null;
  if (installerPoll) window.clearInterval(installerPoll);
  installerPoll = null;
  if (resourcePoll) window.clearInterval(resourcePoll);
  resourcePoll = null;
  managingServer = null;
});
document.querySelectorAll(".manage-tab").forEach((tab) => {
  tab.addEventListener("click", () => selectManageTab(tab.dataset.tab));
});
document.querySelector("#refresh-players").addEventListener("click", async () => {
  try {
    await loadPlayers();
    managementMessage("");
  } catch (error) {
    managementMessage(error.message, true);
  }
});
document.querySelector("#player-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const data = Object.fromEntries(new FormData(form));
    const result = await request(`/api/servers/${managingServer.id}/players`, {
      method: "POST",
      body: JSON.stringify(data)
    });
    renderPlayerLists(result.players);
    managementMessage(result.output || "Se actualizó la lista de jugadores.");
  } catch (error) {
    managementMessage(error.message, true);
  } finally {
    button.disabled = false;
  }
});
document.querySelector("#properties-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = document.querySelector("#save-properties");
  const error = document.querySelector("#properties-error");
  error.hidden = true;
  button.disabled = true;
  try {
    const properties = Object.fromEntries(new FormData(event.currentTarget));
    const result = await request(`/api/servers/${managingServer.id}/properties`, {
      method: "PUT",
      body: JSON.stringify({ properties })
    });
    managingServer.status = result.server.status;
    await loadServers();
    managementMessage("Propiedades guardadas. El contenedor se reinició para aplicar los cambios.");
  } catch (caught) {
    error.textContent = caught.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});
document.querySelector("#console-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const input = form.elements.command;
  const command = input.value;
  try {
    const result = await request(`/api/servers/${managingServer.id}/console`, {
      method: "POST",
      body: JSON.stringify({ command })
    });
    appendConsole(`\n> ${command}\n${result.output}\n`);
    input.value = "";
  } catch (error) {
    managementMessage(error.message, true);
  }
});
document.querySelector("#create-backup").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await request(`/api/servers/${managingServer.id}/backups`, { method: "POST", body: "{}" });
    await loadBackups();
    managementMessage("Se creó el punto de restauración.");
  } catch (error) {
    managementMessage(error.message, true);
  } finally {
    button.disabled = false;
  }
});
document.querySelector("#save-backup-retention").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await request(`/api/servers/${managingServer.id}/backups/retention`, {
      method: "PUT",
      body: JSON.stringify({ retention: Number(document.querySelector("#backup-retention").value) })
    });
    await loadBackups();
    managementMessage("Se guardó la retención automática.");
  } catch (error) { managementMessage(error.message, true); }
  finally { button.disabled = false; }
});
document.querySelector("#backup-import-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const fileInput = document.querySelector("#backup-import-file");
  const file = fileInput.files[0];
  if (!file) return;
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  button.textContent = "Validando y subiendo…";
  try {
    const result = await uploadRequest(`/api/servers/${managingServer.id}/backups/import`, file, "application/gzip");
    fileInput.value = "";
    await loadBackups();
    managementMessage(`Se importó la copia ${result.backup.id}. Selecciónala para restaurar el mundo.`);
  } catch (error) { managementMessage(error.message, true); }
  finally { button.disabled = false; button.textContent = "Subir copia"; }
});
document.querySelector("#refresh-resources").addEventListener("click", () => loadResources().catch((error) => managementMessage(error.message, true)));
document.querySelector("#resource-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    await request(`/api/servers/${managingServer.id}/resources`, {
      method: "PUT",
      body: JSON.stringify({ resources: Object.fromEntries(new FormData(form)) })
    });
    await loadResources();
    managementMessage("Se aplicaron los límites de CPU y RAM Docker.");
  } catch (error) { managementMessage(error.message, true); }
  finally { button.disabled = false; }
});
document.querySelector("#update-server-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button[type=submit]");
  if (!window.confirm("Se guardará un punto de restauración, se actualizará Minecraft y el servidor se reiniciará. Si no inicia, el panel restaurará el mundo y la configuración anteriores. ¿Continuar?")) return;
  button.disabled = true;
  button.textContent = "Creando punto y actualizando…";
  try {
    const result = await request(`/api/servers/${managingServer.id}/update`, {
      method: "POST",
      body: JSON.stringify(Object.fromEntries(new FormData(form)))
    });
    managingServer = result.server;
    await Promise.all([loadServers(), loadBackups(), loadResources()]);
    managementMessage(`Minecraft quedó actualizado. Punto previo: ${result.backup}.`);
  } catch (error) { managementMessage(error.message, true); }
  finally { button.disabled = false; button.textContent = "Actualizar servidor"; }
});
document.querySelector("#schedule-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const result = await request(`/api/servers/${managingServer.id}/schedule`, {
      method: "PUT",
      body: JSON.stringify({ restartAt: form.elements.restartAt.value })
    });
    form.elements.restartAt.value = result.restartAt;
    managementMessage(result.restartAt ? `Reinicio diario programado a las ${result.restartAt}.` : "Se desactivó el reinicio programado.");
  } catch (error) { managementMessage(error.message, true); }
  finally { button.disabled = false; }
});
document.querySelector("#refresh-server-files").addEventListener("click", () => loadServerFiles().catch((error) => managementMessage(error.message, true)));
document.querySelector("#server-files-go").addEventListener("click", () => {
  loadServerFiles(document.querySelector("#server-files-path").value.trim().replace(/^\/+|\/+$/g, ""))
    .catch((error) => managementMessage(error.message, true));
});
document.querySelector("#server-files-path").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    document.querySelector("#server-files-go").click();
  }
});
document.querySelector("#server-files-up").addEventListener("click", () => {
  currentServerFilePath = currentServerFilePath.split("/").slice(0, -1).join("/");
  loadServerFiles().catch((error) => managementMessage(error.message, true));
});
document.querySelector("#server-file-upload-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = document.querySelector("#server-file-upload").files[0];
  if (!file) return;
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  button.textContent = "Subiendo…";
  try {
    const filePath = [currentServerFilePath, file.name].filter(Boolean).join("/");
    await uploadRequest(`/api/servers/${managingServer.id}/files?path=${encodeURIComponent(filePath)}`, file);
    document.querySelector("#server-file-upload").value = "";
    await loadServerFiles();
    managementMessage(`Se subió ${file.name}.`);
  } catch (error) { managementMessage(error.message, true); }
  finally { button.disabled = false; button.textContent = "Subir"; }
});
document.querySelector("#refresh-addons").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Verificando…";
  try {
    await loadAddons(true);
    managementMessage("Se verificaron las versiones de los archivos instalados.");
  } catch (error) {
    managementMessage(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Verificar versiones";
  }
});
document.querySelector("#refresh-mod-configs").addEventListener("click", async () => {
  try {
    await loadModConfigs(document.querySelector("#mod-config-file").value);
  } catch (error) {
    managementMessage(error.message, true);
  }
});
document.querySelector("#mod-config-file").addEventListener("change", async (event) => {
  try {
    await openModConfig(event.currentTarget.value);
  } catch (error) {
    managementMessage(error.message, true);
  }
});
document.querySelectorAll("[data-config-mode]").forEach((button) => {
  button.addEventListener("click", () => selectModConfigMode(button.dataset.configMode));
});
document.querySelector("#mod-config-content").addEventListener("input", (event) => {
  const filePath = document.querySelector("#mod-config-file").value;
  if (!filePath) return;
  currentModConfig = parseModConfig(filePath, event.currentTarget.value);
  renderModConfigFields();
  document.querySelector("#mod-config-status").textContent = "Cambios sin guardar.";
});
document.querySelector("#save-mod-config").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const filePath = document.querySelector("#mod-config-file").value;
  const status = document.querySelector("#mod-config-status");
  button.disabled = true;
  status.textContent = "Guardando…";
  try {
    await request(`/api/servers/${managingServer.id}/mod-configs`, {
      method: "PUT",
      body: JSON.stringify({ path: filePath, content: document.querySelector("#mod-config-content").value })
    });
    status.textContent = "Guardado. Reinicia el servidor para aplicar los cambios.";
    showAddonNotification("Configuración guardada. Reinicia el servidor para aplicar los cambios.");
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
document.querySelector("#restart-addons-server").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await request(`/api/servers/${managingServer.id}/restart`, { method: "POST", body: "{}" });
    await loadServers();
    managementMessage("Se reinició el servidor para aplicar los mods/plugins.");
  } catch (error) {
    managementMessage(error.message, true);
  } finally {
    button.disabled = false;
  }
});
document.querySelector("#addon-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const fileInput = document.querySelector("#addon-file");
  const files = [...fileInput.files];
  const button = document.querySelector("#upload-addon");
  if (!files.length) return;
  const originalButtonText = button.textContent;
  button.disabled = true;
  let uploaded = 0;
  const errors = [];
  try {
    for (const [index, file] of files.entries()) {
      button.textContent = `Subiendo ${index + 1}/${files.length}…`;
      const url = `/api/servers/${managingServer.id}/addons?filename=${encodeURIComponent(file.name)}`;
      try {
        await uploadRequest(url, file);
        uploaded += 1;
      } catch (error) {
        errors.push(`${file.name}: ${error.message}`);
      }
    }
    fileInput.value = "";
    try {
      await loadAddons();
    } catch (error) {
      errors.push(`No se pudo actualizar la lista: ${error.message}`);
    }
    if (errors.length) {
      showAddonNotification(
        `Se subieron ${uploaded} de ${files.length} archivos. ${errors.join(" · ")}`,
        true
      );
    } else {
      showAddonNotification(`${uploaded} archivo(s) subido(s). Reinicia el servidor para cargar los cambios.`);
    }
  } catch (error) {
    showAddonNotification(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = originalButtonText;
  }
});
addonNotification.addEventListener("click", dismissAddonNotification);
document.querySelector("#addon-search-form").addEventListener("submit", searchAddons);
document.querySelector("#addon-search-query").addEventListener("input", scheduleAddonSearch);
document.querySelectorAll("#addon-search-category, #addon-search-index, #addon-search-minimum-downloads, #addon-search-open-source")
  .forEach((filter) => filter.addEventListener("change", () => fetchAddonSearchResults(0, false)));
addonSearchMore.addEventListener("click", loadMoreAddonResults);
document.querySelector("#start-fabric-installer").addEventListener("click", startFabricInstaller);
document.querySelector("#finish-fabric-installer").addEventListener("click", finishFabricInstaller);
document.querySelector("#cancel-fabric-installer").addEventListener("click", cancelFabricInstaller);

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = document.querySelector("#login-submit");
  button.disabled = true;
  loginError.hidden = true;
  try {
    await request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(Object.fromEntries(new FormData(loginForm)))
    });
    loginForm.reset();
    await showPanel();
  } catch (error) {
    loginError.textContent = error.message;
    loginError.hidden = false;
  } finally {
    button.disabled = false;
    document.querySelector("#admin-username").focus();
  }
});

registerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = document.querySelector("#register-submit");
  registerError.hidden = true;
  button.disabled = true;
  try {
    const data = Object.fromEntries(new FormData(registerForm));
    if (data.password !== data.passwordConfirm) throw new Error("Las contraseñas no coinciden.");
    const { passwordConfirm, ...credentials } = data;
    await request("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(credentials)
    });
    showRegisterButton.hidden = true;
    registerForm.reset();
    await showPanel();
  } catch (error) {
    registerError.textContent = error.message;
    registerError.hidden = false;
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#show-register").addEventListener("click", showRegisterForm);
document.querySelector("#show-login").addEventListener("click", showLoginForm);

document.querySelector("#logout").addEventListener("click", async () => {
  try {
    await request("/api/auth/logout", { method: "POST", body: "{}" });
  } finally {
    showLoginScreen();
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  formError.hidden = true;
  submitButton.disabled = true;
  submitButton.textContent = "Creando servidor…";
  const data = Object.fromEntries(new FormData(form));
  data.port = Number(data.port);
  data.eula = data.eula === "on";
  try {
    const { server } = await request("/api/servers", {
      method: "POST",
      body: JSON.stringify(data)
    });
    servers.push(server);
    render();
    modal.close();
    showNotice(`Se creó "${server.name}". Docker está preparando el servidor.`);
  } catch (error) {
    formError.textContent = error.message;
    formError.hidden = false;
  } finally {
    submitButton.disabled = false;
    submitButton.innerHTML = '<span class="button-plus" aria-hidden="true">+</span> Crear servidor';
  }
});

checkAuthentication().catch((error) => {
  loginError.textContent = error.message;
  loginError.hidden = false;
});
