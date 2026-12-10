"use strict";

const { execFile, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createGunzip, createGzip } = require("node:zlib");
const { promisify } = require("node:util");
const { pipeline } = require("node:stream/promises");
const btrfsStore = require("./btrfs-store"); // Compatibilidad con puntos Btrfs heredados.
const { createAuthenticator, createCredentials } = require("./auth");
const {
  downloadJar: downloadModrinthJar,
  checkAddonUpdates,
  findCompatibleInstallChoices,
  findCompatibleInstallPlan,
  resolveMinecraftVersion,
  searchProjects
} = require("./modrinth");
const {
  SERVER_PROPERTIES,
  isServerId,
  validateConsoleCommand,
  addonDirectoryForType,
  validateAddonFileName,
  validateModConfigPath,
  validateCreateInput,
  validatePortMappings,
  validatePlayerName,
  validateServerProperties,
  validateResources,
  validateLaunchSettings,
  validateServerFilePath
} = require("./validation");

const execFileAsync = promisify(execFile);
const ROOT = __dirname;
const STATIC_DIR = path.join(ROOT, "public");
const APP_LABEL = "com.minecraft-docker-manager.managed";
const ID_LABEL = "com.minecraft-docker-manager.id";
const VOLUME_PREFIX = "minecraft-data-";
const INSTALLER_PREFIX = "minecraft-fabric-installer-";
const INSTALLER_VOLUME_PREFIX = "minecraft-fabric-stage-";
const INSTALLER_IMAGE = "minecraft-fabric-installer:2";
const INSTALLER_LABEL = "com.minecraft-docker-manager.fabric-installer";
const INSTALLER_SERVER_ID_LABEL = "com.minecraft-docker-manager.server-id";
const IMAGE = "itzg/minecraft-server:latest";
const MAX_ADDON_SIZE = 100 * 1024 * 1024;
const MAX_MOD_CONFIG_SIZE = 256 * 1024;
const MAX_MOD_CONFIG_REQUEST_SIZE = MAX_MOD_CONFIG_SIZE * 6 + 8192;
const MAX_BACKUP_UPLOAD_SIZE = 5 * 1024 * 1024 * 1024;
const MAX_BACKUP_ARCHIVE_ENTRIES = 100_000;
const MAX_BACKUP_EXPANDED_SIZE = 64 * 1024 ** 3;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const SERVER_DATA_DIR = path.join(DATA_DIR, "servers");
const BACKUP_REMOTE_DIR = process.env.BACKUP_REMOTE_DIR ? path.resolve(process.env.BACKUP_REMOTE_DIR) : "";
const CONFIG_DIR = path.join(DATA_DIR, "configs");
const AUTH_FILE = path.join(DATA_DIR, "auth.json");
const AUTH_CONFIG_FILE = path.join(DATA_DIR, "admin.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const BOOTSTRAP_TOKEN_FILE = path.join(DATA_DIR, "bootstrap-token");
const EVENTS_FILE = path.join(DATA_DIR, "events.json");
const OWNER_USERNAME = "deny";
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3000);
const SUPPORTED_NODE_MAJORS = new Set([22, 24, 26]);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65_535) {
  throw new Error("PORT debe ser un número entero entre 1 y 65535.");
}
let authenticator;
const SERVER_LOCKS = new Set();
let backupSchedulerRunning = false;
let panelSchedulerRunning = false;
let systemDependencyInstallRunning = false;
let eventWriteQueue = Promise.resolve();
const lastServerStates = new Map();

async function saveAuthUsers(users) {
  await fsp.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  const temporaryPath = `${USERS_FILE}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temporaryPath, `${JSON.stringify(users, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(temporaryPath, USERS_FILE);
    await fsp.chmod(USERS_FILE, 0o600);
  } finally {
    await fsp.rm(temporaryPath, { force: true });
  }
}

async function loadBootstrapToken() {
  if (process.env.BOOTSTRAP_TOKEN) {
    if (Buffer.byteLength(process.env.BOOTSTRAP_TOKEN) < 32 ||
        Buffer.byteLength(process.env.BOOTSTRAP_TOKEN) > 256) {
      throw new Error("BOOTSTRAP_TOKEN debe tener entre 32 y 256 bytes.");
    }
    return process.env.BOOTSTRAP_TOKEN;
  }

  try {
    const token = (await fsp.readFile(BOOTSTRAP_TOKEN_FILE, "utf8")).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new Error(`${BOOTSTRAP_TOKEN_FILE} no contiene un token válido.`);
    }
    await fsp.chmod(BOOTSTRAP_TOKEN_FILE, 0o600);
    return token;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const token = crypto.randomBytes(32).toString("base64url");
  try {
    await fsp.writeFile(BOOTSTRAP_TOKEN_FILE, `${token}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return loadBootstrapToken();
  }
  console.warn(`Token de configuración inicial (solo para crear la cuenta deny): ${token}`);
  return token;
}

async function removeBootstrapToken() {
  try {
    await fsp.rm(BOOTSTRAP_TOKEN_FILE, { force: true });
  } catch (error) {
    console.error(`No se pudo eliminar ${BOOTSTRAP_TOKEN_FILE}:`, error);
  }
}

async function loadAuthenticator() {
  try {
    const users = JSON.parse(await fsp.readFile(USERS_FILE, "utf8"));
    if (!Array.isArray(users)) throw new Error(`${USERS_FILE} no contiene una lista válida de cuentas.`);
    await fsp.chmod(USERS_FILE, 0o600);
    if (users.length > 0) {
      await removeBootstrapToken();
      return createAuthenticator(users);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  try {
    const config = JSON.parse(await fsp.readFile(AUTH_CONFIG_FILE, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config) ||
        typeof config.username !== "string" || typeof config.password !== "string") {
      throw new Error(`${AUTH_CONFIG_FILE} no contiene credenciales válidas.`);
    }
    if (config.username && config.password && config.username.toLowerCase() === OWNER_USERNAME) {
      await fsp.chmod(AUTH_CONFIG_FILE, 0o600);
      const credentials = await createCredentials(config.username, config.password);
      await saveAuthUsers([credentials]);
      await fsp.rm(AUTH_CONFIG_FILE);
      await removeBootstrapToken();
      return createAuthenticator([credentials]);
    }
    await fsp.rm(AUTH_CONFIG_FILE);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  try {
    const credentials = JSON.parse(await fsp.readFile(AUTH_FILE, "utf8"));
    const auth = createAuthenticator([credentials]);
    if (credentials.username.toLowerCase() === OWNER_USERNAME) {
      await saveAuthUsers([credentials]);
      await removeBootstrapToken();
      return auth;
    }
    await saveAuthUsers([]);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  if (process.env.ADMIN_PASSWORD) {
    const credentials = await createCredentials(OWNER_USERNAME, process.env.ADMIN_PASSWORD);
    await saveAuthUsers([credentials]);
    await removeBootstrapToken();
    console.warn(`ADMIN_PASSWORD se migró a la cuenta ${OWNER_USERNAME} en data/users.json; puedes quitarla del entorno.`);
    return createAuthenticator([credentials]);
  }

  await saveAuthUsers([]);
  return createAuthenticator([], await loadBootstrapToken());
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function docker(args, options = {}) {
  try {
    const { stdout } = await execFileAsync(process.env.DOCKER_BIN || "docker", args, {
      timeout: options.timeout || 120_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    });
    return stdout.trim();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.code === "ENOENT") {
      throw new HttpError(503, "No se encontró Docker. Instálalo y asegúrate de que está en el PATH.");
    }
    const detail = (error.stderr || error.message || "Error desconocido").trim();
    throw new HttpError(502, `Docker no pudo completar la operación: ${detail}`);
  }
}

function rconCli(containerName, args, options = {}) {
  return docker(["exec", "--env", "RCON_HOST=127.0.0.1", containerName, "rcon-cli", ...args], options);
}

async function executablePath(command) {
  const candidates = command.includes(path.sep)
    ? [path.resolve(command)]
    : (process.env.PATH || "").split(path.delimiter).filter(Boolean).map((directory) => path.join(directory, command));
  for (const candidate of candidates) {
    try {
      await fsp.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return "";
}

async function getHostDependencyStatus() {
  const dockerBinary = await executablePath(process.env.DOCKER_BIN || "docker");
  const tarBinary = await executablePath("tar");
  const aptBinary = await executablePath("apt-get");
  const sudoBinary = await executablePath("sudo");
  let dockerDaemon = false;
  let dockerDetail = dockerBinary ? "Docker CLI instalado; comprobando daemon…" : "No se encontró el comando docker.";
  if (dockerBinary) {
    try {
      const result = await execFileAsync(dockerBinary, ["info", "--format", "{{.ServerVersion}}"], { timeout: 8_000, maxBuffer: 32_000 });
      dockerDaemon = Boolean(result.stdout.trim());
      dockerDetail = dockerDaemon ? `Docker Engine ${result.stdout.trim()} accesible.` : "Docker CLI instalado, pero no respondió el daemon.";
    } catch (error) {
      dockerDetail = `Docker CLI instalado, pero no se pudo acceder al daemon: ${(error.stderr || error.message).trim()}`;
    }
  }
  let osRelease = "";
  try { osRelease = await fsp.readFile("/etc/os-release", "utf8"); } catch {}
  const osValues = Object.fromEntries(osRelease.split(/\r?\n/).map((line) => {
    const match = line.match(/^(ID|ID_LIKE|PRETTY_NAME)=(.*)$/);
    return match ? [match[1], match[2].replace(/^['"]|['"]$/g, "")] : [];
  }).filter((entry) => entry.length));
  const distroIds = [osValues.ID || "", ...(osValues.ID_LIKE || "").split(/\s+/)].filter(Boolean);
  const aptSupported = distroIds.some((id) => ["debian", "ubuntu"].includes(id));
  const packages = [
    { name: "Docker Engine", installed: Boolean(dockerBinary), package: "docker.io", detail: dockerDetail },
    { name: "tar", installed: Boolean(tarBinary), package: "tar", detail: tarBinary ? "Empaquetado y restauración disponibles." : "No se encontró el comando tar." },
    { name: "Node.js", installed: Number(process.versions.node.split(".")[0]) >= 18, package: "", detail: `Versión actual: ${process.versions.node}; se requiere Node.js 18 o posterior.` }
  ];
  const missingPackages = [...new Set(packages.filter((item) => !item.installed && item.package).map((item) => item.package))];
  const runningAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
  let canRunApt = runningAsRoot;
  if (!canRunApt && sudoBinary && aptBinary) {
    try {
      await execFileAsync(sudoBinary, ["-n", aptBinary, "--version"], { timeout: 8_000, maxBuffer: 32_000 });
      canRunApt = true;
    } catch {}
  }
  return {
    distro: osValues.PRETTY_NAME?.replace(/^['"]|['"]$/g, "") || osValues.ID || process.platform,
    packageManager: aptSupported ? "apt-get" : "unsupported",
    packages,
    missingPackages,
    aptSupported,
    canInstall: aptSupported && Boolean(aptBinary) && canRunApt && missingPackages.length > 0
  };
}

async function installHostDependencies() {
  if (systemDependencyInstallRunning) throw new HttpError(409, "Ya hay una instalación de dependencias en curso.");
  systemDependencyInstallRunning = true;
  try {
    const before = await getHostDependencyStatus();
    if (!before.missingPackages.length) return { status: before, installedPackages: [] };
    if (!before.aptSupported) throw new HttpError(409, "La instalación automática está disponible en Debian y Ubuntu mediante apt-get.");
    if (!before.canInstall) throw new HttpError(403, "Falta acceso administrativo sin contraseña para apt-get. Configura sudo de forma explícita; el panel no guarda ni solicita tu contraseña.");
    const aptBinary = await executablePath("apt-get");
    const sudoBinary = await executablePath("sudo");
    const runApt = async (args) => {
      const executable = typeof process.getuid === "function" && process.getuid() === 0 ? aptBinary : sudoBinary;
      const commandArgs = executable === aptBinary ? args : ["-n", aptBinary, ...args];
      try {
        return await execFileAsync(executable, commandArgs, {
          timeout: 900_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" }
        });
      } catch (error) {
        const detail = (error.stderr || error.message || "Error desconocido").trim().slice(-1200);
        throw new HttpError(502, `apt-get no pudo instalar las dependencias: ${detail}`);
      }
    };
    await runApt(["update"]);
    await runApt(["install", "-y", "--no-install-recommends", ...before.missingPackages]);
    const status = await getHostDependencyStatus();
    return { status, installedPackages: before.missingPackages };
  } finally {
    systemDependencyInstallRunning = false;
  }
}

function runDockerStream(args, direction, archivePath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.DOCKER_BIN || "docker", args, { windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8192);
    });
    const exit = new Promise((resolveExit, rejectExit) => {
      child.once("error", (error) => {
        rejectExit(error.code === "ENOENT"
          ? new HttpError(503, "No se encontró Docker.")
          : new HttpError(502, `No se pudo iniciar Docker: ${error.message}`));
      });
      child.once("close", (code) => {
        if (code === 0) resolveExit();
        else rejectExit(new HttpError(502, `Docker no pudo transferir los datos: ${stderr.trim() || `código ${code}`}`));
      });
    });

    const transfer = direction === "out"
      ? pipeline(child.stdout, createGzip(), fs.createWriteStream(archivePath, { flags: "wx", mode: 0o600 }))
      : pipeline(fs.createReadStream(archivePath), createGunzip(), child.stdin);
    Promise.all([transfer, exit]).then(resolve).catch((error) => {
      if (child.exitCode === null) child.kill();
      reject(error instanceof HttpError
        ? error
        : new HttpError(502, `No se pudo transferir el archivo de respaldo: ${error.message}`));
    });
  });
}

async function withServerLock(id, operation) {
  if (SERVER_LOCKS.has(id)) throw new HttpError(409, "Ya hay otra operación en curso para este servidor.");
  SERVER_LOCKS.add(id);
  try {
    return await operation();
  } finally {
    SERVER_LOCKS.delete(id);
  }
}

function configFilePath(id) {
  return path.join(CONFIG_DIR, `${id}.json`);
}

async function loadServerConfig(id) {
  try {
    return JSON.parse(await fsp.readFile(configFilePath(id), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { properties: {} };
    throw error;
  }
}

async function saveServerConfig(id, config) {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  const filePath = configFilePath(id);
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tempPath, JSON.stringify(config), { mode: 0o600 });
    await fsp.rename(tempPath, filePath);
  } finally {
    await fsp.rm(tempPath, { force: true });
  }
}

async function loadPanelEvents() {
  try {
    const events = JSON.parse(await fsp.readFile(EVENTS_FILE, "utf8"));
    return Array.isArray(events) ? events : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function appendPanelEvent(event) {
  eventWriteQueue = eventWriteQueue.then(async () => {
    await fsp.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    const events = await loadPanelEvents();
    events.unshift({ id: crypto.randomUUID(), created: new Date().toISOString(), readBy: [], ...event });
    const temporary = `${EVENTS_FILE}.${crypto.randomUUID()}.tmp`;
    try {
      await fsp.writeFile(temporary, `${JSON.stringify(events.slice(0, 500), null, 2)}\n`, { mode: 0o600 });
      await fsp.rename(temporary, EVENTS_FILE);
      await fsp.chmod(EVENTS_FILE, 0o600);
    } finally { await fsp.rm(temporary, { force: true }); }
  }).catch((error) => console.error("No se pudo guardar un evento del panel:", error));
  return eventWriteQueue;
}

async function acknowledgePanelEvent(eventId, username) {
  const events = await loadPanelEvents();
  const item = events.find((event) => event.id === eventId);
  if (!item) throw new HttpError(404, "No se encontró esa alerta.");
  item.readBy = [...new Set([...(item.readBy || []), username])];
  const temporary = `${EVENTS_FILE}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temporary, `${JSON.stringify(events, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(temporary, EVENTS_FILE);
    await fsp.chmod(EVENTS_FILE, 0o600);
  } finally { await fsp.rm(temporary, { force: true }); }
}

function containerLaunchArgs(container, persistedConfig = {}) {
  const config = container.Config;
  const hostConfig = container.HostConfig;
  const environment = new Map((config.Env || []).map((entry) => {
    const separator = entry.indexOf("=");
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
  for (const [key, value] of Object.entries(persistedConfig.properties || {})) {
    environment.set(SERVER_PROPERTIES[key].env, value);
  }
  if (persistedConfig.runtimeType) environment.set("TYPE", persistedConfig.runtimeType);
  if (persistedConfig.serverJarFile) environment.set("CUSTOM_SERVER", persistedConfig.serverJarFile);

  const labels = { ...(config.Labels || {}) };
  if (persistedConfig.server) {
    for (const [key, value] of Object.entries({
      name: persistedConfig.server.name,
      type: persistedConfig.server.type,
      version: persistedConfig.server.version,
      memory: persistedConfig.server.memory,
      "memory-limit": persistedConfig.server.memoryLimit,
      "cpu-limit": persistedConfig.server.cpuLimit
    })) {
      if (value !== undefined && value !== null && value !== "") labels[`com.minecraft-docker-manager.${key}`] = String(value);
    }
    environment.set("TYPE", persistedConfig.server.type);
    environment.set("VERSION", persistedConfig.server.version);
    environment.set("MEMORY", persistedConfig.server.memory);
    if (!persistedConfig.serverJarFile) environment.delete("CUSTOM_SERVER");
  }
  if (persistedConfig.launch) {
    environment.set("MEMORY", persistedConfig.launch.maxMemory);
    environment.set("INIT_MEMORY", persistedConfig.launch.initialMemory);
    environment.set("MAX_MEMORY", persistedConfig.launch.maxMemory);
    environment.set("JVM_XX_OPTS", persistedConfig.launch.jvmXxOptions || "");
    environment.set("JVM_OPTS", persistedConfig.launch.jvmOptions || "");
    environment.set("EXTRA_ARGS", persistedConfig.launch.extraArgs || "");
    labels["com.minecraft-docker-manager.memory"] = persistedConfig.launch.maxMemory;
  }
  if (persistedConfig.storagePath) labels["com.minecraft-docker-manager.storage"] = "directory";

  const networkPorts = persistedConfig.network?.ports;
  if (Array.isArray(networkPorts)) {
    const currentServerPort = Number(environment.get("SERVER_PORT") || labels["com.minecraft-docker-manager.port"]);
    const isTcp = (mapping) => mapping.protocol === "tcp" || mapping.protocol === "both";
    const gamePortMapping = networkPorts.find((mapping) => isTcp(mapping) && mapping.containerPort === currentServerPort)
      || networkPorts.find(isTcp);
    if (gamePortMapping) {
      environment.set("SERVER_PORT", String(gamePortMapping.containerPort));
      labels["com.minecraft-docker-manager.port"] = String(gamePortMapping.hostPort);
    }
  }

  const args = ["run", "-d", "--name", container.Name.replace(/^\//, "")];
  for (const [key, value] of Object.entries(labels)) args.push("--label", `${key}=${value}`);
  for (const [key, value] of environment) args.push("--env", `${key}=${value}`);
  if (hostConfig.RestartPolicy?.Name) args.push("--restart", hostConfig.RestartPolicy.Name);
  const memoryBytes = persistedConfig.resources?.memoryLimit
    ? Number(persistedConfig.resources.memoryLimit.slice(0, -1)) * 1024 ** 3
    : hostConfig.Memory;
  const cpuCount = persistedConfig.resources?.cpuLimit
    ?? (hostConfig.NanoCpus ? hostConfig.NanoCpus / 1e9 : null);
  if (memoryBytes) args.push("--memory", String(memoryBytes));
  if (cpuCount) args.push("--cpus", String(cpuCount));
  for (const bind of hostConfig.Binds || []) {
    if (persistedConfig.storagePath && /:\/data(?::|$)/.test(bind)) continue;
    args.push("--volume", bind);
  }
  if (persistedConfig.storagePath) args.push("--mount", `type=bind,source=${persistedConfig.storagePath},target=/data`);
  const portBindings = hostConfig.PortBindings || {};
  if (Array.isArray(persistedConfig.network?.ports)) {
    for (const mapping of persistedConfig.network.ports) {
      const protocols = mapping.protocol === "both" ? ["tcp", "udp"] : [mapping.protocol];
      const hostAddress = mapping.hostIp
        ? `${mapping.hostIp.includes(":") ? `[${mapping.hostIp}]` : mapping.hostIp}:`
        : "";
      for (const protocol of protocols) {
        args.push("--publish", `${hostAddress}${mapping.hostPort}:${mapping.containerPort}/${protocol}`);
      }
    }
  } else {
    for (const [containerPort, bindings] of Object.entries(portBindings)) {
      for (const binding of bindings || []) {
        const hostAddress = binding.HostIp && binding.HostIp !== "0.0.0.0"
          ? `${binding.HostIp.includes(":") ? `[${binding.HostIp}]` : binding.HostIp}:`
          : "";
        args.push("--publish", `${hostAddress}${binding.HostPort}:${containerPort}`);
      }
    }
  }
  for (const containerPort of Object.keys(config.ExposedPorts || {})) {
    if (!portBindings[containerPort]?.length) args.push("--expose", containerPort);
  }
  args.push(persistedConfig.image || config.Image || IMAGE);
  return args;
}

async function replaceManagedContainer(container, id, updatedConfig, options = {}) {
  const name = container.Name.replace(/^\//, "");
  const previousConfig = await loadServerConfig(id);
  const wasRunning = container.State.Running;
  const startAfter = options.startAfter ?? wasRunning;

  await saveServerConfig(id, updatedConfig);
  try {
    if (wasRunning) await docker(["stop", name]);
    await docker(["rm", name]);
    await docker(containerLaunchArgs(container, updatedConfig));
    if (!startAfter) await docker(["stop", name]);
    else await waitForMinecraft(name);
  } catch (error) {
    try {
      try {
        await docker(["inspect", name]);
        await docker(["rm", "-f", name]);
      } catch (inspectError) {
        if (!/no such object|no such container/i.test(inspectError.message)) throw inspectError;
      }
      await docker(containerLaunchArgs(container, previousConfig));
      if (!wasRunning) await docker(["stop", name]);
      else await waitForMinecraft(name);
      await saveServerConfig(id, previousConfig);
    } catch (recoveryError) {
      throw new HttpError(502, `${error.message} No se pudo recuperar el contenedor anterior: ${recoveryError.message}`);
    }
    throw error;
  }
}

async function replaceContainerForProperties(container, id, properties) {
  const previousConfig = await loadServerConfig(id);
  return replaceManagedContainer(container, id, {
    ...previousConfig,
    properties: { ...previousConfig.properties, ...properties }
  });
}

async function inspectManagedServer(id) {
  const output = await docker(["inspect", `minecraft-${id}`]);
  const [container] = JSON.parse(output);
  if (!container || container.Config.Labels?.[APP_LABEL] !== "true" ||
      container.Config.Labels?.[ID_LABEL] !== id) {
    throw new HttpError(404, "No se encontró ese servidor gestionado por este panel.");
  }
  return container;
}

function serverDataPath(container) {
  const mount = (container.Mounts || []).find((entry) => entry.Destination === "/data" && entry.Type === "bind");
  if (!mount?.Source) return "";
  const source = path.resolve(mount.Source);
  const expectedParent = path.resolve(SERVER_DATA_DIR);
  const expectedLive = path.join(expectedParent, container.Config.Labels?.[ID_LABEL] || "", "live");
  return source === expectedLive ? source : "";
}

async function waitForMinecraft(containerName, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      await rconCli(containerName, ["list"], { timeout: 8_000 });
      return;
    } catch (error) {
      lastError = error.message;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  throw new HttpError(502, `Minecraft no quedó listo antes del límite de espera. ${lastError}`.trim());
}

async function updateServerVersion(id, input) {
  const container = await inspectManagedServer(id);
  const body = requireObject(input, "Indica el software y la versión del servidor.");
  const type = typeof body.type === "string" ? body.type.toUpperCase() : "";
  const version = typeof body.version === "string" ? body.version.trim() : "";
  const supportedTypes = new Set(["VANILLA", "PAPER", "FABRIC", "FORGE"]);
  if (!supportedTypes.has(type)) throw new HttpError(400, "El software debe ser Vanilla, Paper, Fabric o Forge.");
  if (!/^(?:LATEST|[0-9]+(?:\.[0-9]+){1,2}(?:[-+][A-Za-z0-9.-]+)?)$/i.test(version)) {
    throw new HttpError(400, "Indica una versión válida de Minecraft o LATEST.");
  }
  const safety = await createBackup(id, container, "safety");
  const previous = await loadServerConfig(id);
  const selectedImage = previous.image || container.Config.Image || IMAGE;
  await docker(["pull", selectedImage], { timeout: 600_000 });
  const memoryLimit = container.HostConfig?.Memory
    ? `${Math.ceil(container.HostConfig.Memory / (1024 ** 3))}G`
    : `${Math.max(2, Number(container.Config.Labels?.["com.minecraft-docker-manager.memory"]?.replace(/G$/i, "") || 2) + 1)}G`;
  const cpuLimit = container.HostConfig?.NanoCpus ? container.HostConfig.NanoCpus / 1e9 : 2;
  const next = {
    ...previous,
    image: selectedImage,
    resources: { memoryLimit, cpuLimit },
    server: {
      name: container.Config.Labels?.["com.minecraft-docker-manager.name"] || "Minecraft",
      type,
      version: version.toUpperCase() === "LATEST" ? "LATEST" : version,
      memory: container.Config.Labels?.["com.minecraft-docker-manager.memory"] || "2G",
      memoryLimit,
      cpuLimit
    },
    ...(serverDataPath(container) ? { storagePath: serverDataPath(container) } : {})
  };
  delete next.runtimeType;
  delete next.serverJarFile;
  await saveServerConfig(id, { ...previous, image: container.Image });
  try {
    await replaceManagedContainer(container, id, next);
  } catch (error) {
    try {
      let current;
      try { current = await inspectManagedServer(id); }
      catch {
        const oldConfig = { ...previous, image: container.Image };
        await docker(containerLaunchArgs(container, oldConfig));
        if (!container.State.Running) await docker(["stop", container.Name.replace(/^\//, "")]);
        else await waitForMinecraft(container.Name.replace(/^\//, ""));
        current = await inspectManagedServer(id);
      }
      const safetyPath = backupFilePath(id, safety.id);
      await restoreBackup(id, current, safetyPath);
    } catch (rollbackError) {
      throw new HttpError(502, `${error.message} El rollback automático del mundo también falló: ${rollbackError.message}`);
    }
    throw new HttpError(502, `${error.message} Se restauraron los datos previos desde ${safety.id}.`);
  }
  const updated = await inspectManagedServer(id);
  const persisted = await loadServerConfig(id);
  await saveServerConfig(id, { ...persisted, image: updated.Image });
  return { server: serverFromContainer(updated), backup: safety.id, updated: true };
}

function readPortMappings(container) {
  const grouped = new Map();
  for (const [containerPortKey, bindings] of Object.entries(container.HostConfig?.PortBindings || {})) {
    const match = containerPortKey.match(/^(\d+)\/(tcp|udp)$/i);
    if (!match) continue;
    const containerPort = Number(match[1]);
    const protocol = match[2].toLowerCase();
    for (const binding of bindings || []) {
      const hostPort = Number(binding?.HostPort);
      if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65_535) continue;
      const hostIp = binding.HostIp || "";
      const key = JSON.stringify([hostPort, containerPort, hostIp]);
      if (!grouped.has(key)) grouped.set(key, { hostPort, containerPort, hostIp, protocols: new Set() });
      grouped.get(key).protocols.add(protocol);
    }
  }
  return [...grouped.values()].map(({ hostPort, containerPort, hostIp, protocols }) => ({
    hostPort,
    containerPort,
    hostIp,
    protocol: protocols.has("tcp") && protocols.has("udp") ? "both" : [...protocols][0]
  })).sort((a, b) => a.hostPort - b.hostPort || a.containerPort - b.containerPort || a.protocol.localeCompare(b.protocol));
}

function serverFromContainer(container) {
  const labels = container.Config.Labels || {};
  const configuredPort = labels["com.minecraft-docker-manager.port"];
  const portBindings = container.NetworkSettings.Ports || {};
  const portBinding = Object.values(portBindings)
    .flat()
    .find((binding) => binding?.HostPort === configuredPort)
    || portBindings[`${configuredPort}/tcp`]?.[0]
    || portBindings["25565/tcp"]?.[0];
  return {
    id: labels[ID_LABEL],
    name: labels["com.minecraft-docker-manager.name"],
    type: labels["com.minecraft-docker-manager.type"],
    version: labels["com.minecraft-docker-manager.version"],
    memory: labels["com.minecraft-docker-manager.memory"],
    memoryLimit: Number(container.HostConfig?.Memory || 0) || null,
    cpuLimit: container.HostConfig?.NanoCpus ? container.HostConfig.NanoCpus / 1e9 : null,
    storage: serverDataPath(container) ? "directory" : "docker",
    port: configuredPort,
    hostPort: portBinding?.HostPort || configuredPort,
    status: container.State.Status,
    health: container.State.Health?.Status || null,
    created: container.Created
  };
}

async function listServers() {
  const output = await docker([
    "ps", "-aq", "--filter", `label=${APP_LABEL}=true`, "--no-trunc"
  ]);
  if (!output) return [];
  const ids = output.split(/\r?\n/).filter(Boolean);
  const containers = await Promise.all(ids.map(async (containerId) => {
    const result = await docker(["inspect", containerId]);
    return JSON.parse(result)[0];
  }));
  return containers
    .filter((container) => container.Config.Labels?.[APP_LABEL] === "true")
    .map(serverFromContainer)
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
}

async function createServer(input) {
  const config = validateCreateInput(input);
  const protocol = config.protocol || "tcp";
  const id = crypto.randomUUID();
  const volume = `${VOLUME_PREFIX}${id}`;
  const labels = [
    "--label", `${APP_LABEL}=true`,
    "--label", `${ID_LABEL}=${id}`,
    "--label", `com.minecraft-docker-manager.name=${config.name}`,
    "--label", `com.minecraft-docker-manager.type=${config.type}`,
    "--label", `com.minecraft-docker-manager.version=${config.version}`,
    "--label", `com.minecraft-docker-manager.memory=${config.memory}`,
    "--label", `com.minecraft-docker-manager.memory-limit=${config.memoryLimit}`,
    "--label", `com.minecraft-docker-manager.cpu-limit=${config.cpuLimit}`,
    "--label", `com.minecraft-docker-manager.port=${config.port}`
  ];
  try {
    const args = [
      "run", "-d",
      "--name", `minecraft-${id}`,
      ...labels,
      "--restart", "unless-stopped",
      "--memory", `${Number(config.memoryLimit.slice(0, -1))}g`,
      "--cpus", String(config.cpuLimit),
      ...(protocol === "both"
        ? ["-p", `${config.port}:${config.port}/tcp`, "-p", `${config.port}:${config.port}/udp`]
        : ["-p", `${config.port}:${config.port}/${protocol}`]),
      "-e", "EULA=TRUE",
      "-e", `TYPE=${config.type}`,
      "-e", `VERSION=${config.version}`,
      "-e", `MEMORY=${config.memory}`,
      "-e", `SERVER_PORT=${config.port}`,
      "-e", "ENABLE_RCON=true",
    ];
    await docker([
      "volume", "create",
      "--label", `${APP_LABEL}=true`,
      "--label", `${ID_LABEL}=${id}`,
      volume
    ]);
    args.push("-v", `${volume}:/data`);
    args.push(config.image);
    await docker(args, { timeout: 600_000 });
    await saveServerConfig(id, {
      properties: {},
      network: {
        ports: [{ hostPort: Number(config.port), containerPort: Number(config.port), protocol, hostIp: "" }]
      },
      resources: { memoryLimit: config.memoryLimit, cpuLimit: config.cpuLimit }
    });
  } catch (error) {
    try {
      await docker(["volume", "rm", volume]);
    } catch (cleanupError) {
      if (!/no such volume/i.test(cleanupError.message)) {
        throw new HttpError(502, `${error.message} Además, no se pudo limpiar el volumen ${volume}: ${cleanupError.message}`);
      }
    }
    throw error;
  }

  const createdContainer = await inspectManagedServer(id);
  const savedConfig = await loadServerConfig(id);
  await saveServerConfig(id, { ...savedConfig, image: createdContainer.Image });
  return serverFromContainer(createdContainer);
}

async function deleteServer(id) {
  const container = await inspectManagedServer(id);
  await removeFabricInstaller(id);
  await docker(["rm", "-f", container.Name.replace(/^\//, "")]);

  const storagePath = serverDataPath(container);
  if (storagePath) {
    const serverDirectory = path.dirname(storagePath);
    const snapshotsDirectory = path.join(serverDirectory, "snapshots");
    for (const entry of await fsp.readdir(snapshotsDirectory).catch(() => [])) {
      const snapshotPath = path.join(snapshotsDirectory, entry);
      if (await btrfsStore.isSubvolume(snapshotPath)) await btrfsStore.deleteSubvolume(snapshotPath);
    }
    for (const entry of await fsp.readdir(serverDirectory).catch(() => [])) {
      const childPath = path.join(serverDirectory, entry);
      if (await btrfsStore.isSubvolume(childPath)) await btrfsStore.deleteSubvolume(childPath);
    }
    await fsp.rm(serverDirectory, { recursive: true, force: true });
    const legacyVolume = `${VOLUME_PREFIX}${id}`;
    try {
      const [details] = JSON.parse(await docker(["volume", "inspect", legacyVolume]));
      if (details.Labels?.[APP_LABEL] === "true" && details.Labels?.[ID_LABEL] === id) await docker(["volume", "rm", legacyVolume]);
    } catch (error) {
      if (!(error instanceof HttpError) || !/no such volume/i.test(error.message)) throw error;
    }
  } else {
    const volume = `${VOLUME_PREFIX}${id}`;
    try {
      const output = await docker(["volume", "inspect", volume]);
      const [details] = JSON.parse(output);
      if (details.Labels?.[APP_LABEL] === "true" && details.Labels?.[ID_LABEL] === id) {
        await docker(["volume", "rm", volume]);
      }
    } catch (error) {
      if (!(error instanceof HttpError) || !/no such volume/i.test(error.message)) throw error;
    }
  }
  await fsp.rm(path.join(BACKUP_DIR, id), { recursive: true, force: true });
  await fsp.rm(configFilePath(id), { force: true });
}

async function readJson(req, maxBytes = 16_384) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "La solicitud es demasiado grande.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "El cuerpo de la solicitud debe ser JSON válido.");
  }
}

async function saveAddonUpload(req, filePath) {
  const handle = await fsp.open(filePath, "wx+", 0o600);
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_ADDON_SIZE) throw new HttpError(413, "El archivo no puede superar los 100 MB.");
      await handle.writeFile(chunk);
    }
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (size < 4 || bytesRead < 4 || header.toString("hex") !== "504b0304") {
      throw new HttpError(400, "El archivo no parece ser un archivo JAR válido.");
    }
  } catch (error) {
    await handle.close();
    await fsp.rm(filePath, { force: true });
    throw error;
  }
  await handle.close();
  await fsp.chmod(filePath, 0o644);
  return size;
}

async function scanAddonFiles(containerName, image, dataDirectory) {
  await docker(["run", "--rm", "--volumes-from", containerName, "--entrypoint", "mkdir", image, "-p", dataDirectory]);
  const [fileOutput, hashOutput] = await Promise.all([
    docker([
      "run", "--rm", "--volumes-from", containerName, "--entrypoint", "find", image,
      dataDirectory, "-maxdepth", "1", "-type", "f", "-name", "*.jar", "-printf", "%f\\t%s\\n"
    ]),
    docker([
      "run", "--rm", "--volumes-from", containerName, "--entrypoint", "find", image,
      dataDirectory, "-maxdepth", "1", "-type", "f", "-name", "*.jar", "-exec", "sha512sum", "{}", "+"
    ])
  ]);
  const hashes = new Map();
  for (const line of hashOutput.split(/\r?\n/)) {
    const match = line.match(/^([a-f0-9]{128})\s+(.+)$/i);
    if (!match || !match[2].startsWith(`${dataDirectory}/`)) continue;
    try {
      const fileName = validateAddonFileName(path.posix.basename(match[2]));
      if (match[2] === `${dataDirectory}/${fileName}`) hashes.set(fileName, match[1].toLowerCase());
    } catch { /* Ignore files that are not valid managed add-ons. */ }
  }
  return fileOutput.split(/\r?\n/).map((line) => {
    const [rawName, size] = line.split("\t");
    if (!rawName || !/^[0-9]+$/.test(size || "")) return null;
    try {
      const fileName = validateAddonFileName(rawName);
      return { name: fileName, size: Number(size), sha512: hashes.get(fileName) || "" };
    } catch { return null; }
  }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name, "en"));
}

async function canonicalDataPath(containerName, image, relativePath, allowEmpty = false) {
  const safePath = validateServerFilePath(relativePath, allowEmpty);
  const requested = safePath ? `/data/${safePath}` : "/data";
  const canonical = await docker([
    "run", "--rm", "--volumes-from", containerName,
    "--entrypoint", "realpath", image, "-m", requested
  ]);
  if (canonical !== "/data" && !canonical.startsWith("/data/")) {
    throw new HttpError(400, "No se permite acceder fuera de /data.");
  }
  return { safePath, canonical };
}

async function saveRawUpload(req, filePath, maxSize = 512 * 1024 * 1024) {
  const handle = await fsp.open(filePath, "wx", 0o600);
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxSize) throw new HttpError(413, "El archivo supera el límite de 512 MB.");
      await handle.writeFile(chunk);
    }
  } catch (error) {
    await handle.close();
    await fsp.rm(filePath, { force: true });
    throw error;
  }
  await handle.close();
  return size;
}

function validateImportedBackupArchive(entries, details) {
  if (!entries.length || entries.length > MAX_BACKUP_ARCHIVE_ENTRIES || !details.length) {
    throw new HttpError(413, "La copia debe contener entre 1 y 100000 archivos o carpetas.");
  }

  let expandedSize = 0;
  for (const entry of details) {
    const fields = entry.trimStart().split(/\s+/, 4);
    if (!["-", "d"].includes(entry[0]) || !/^\d+$/.test(fields[2] || "")) {
      throw new HttpError(400, "La copia contiene enlaces o tipos de archivo especiales no permitidos.");
    }
    if (/[sStT]/.test(entry.slice(0, 10))) {
      throw new HttpError(400, "La copia contiene permisos especiales no permitidos.");
    }

    const size = Number(fields[2]);
    if (!Number.isSafeInteger(size) || size < 0 || expandedSize > MAX_BACKUP_EXPANDED_SIZE - size) {
      throw new HttpError(413, "El contenido descomprimido de la copia supera el límite de 64 GB.");
    }
    expandedSize += size;
  }
}

function streamDockerFile(res, containerName, image, filePath, downloadName) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.DOCKER_BIN || "docker", [
      "run", "--rm", "--volumes-from", containerName,
      "--entrypoint", "cat", image, filePath
    ], { windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-8192); });
    child.once("error", (error) => reject(new HttpError(502, `No se pudo descargar el archivo: ${error.message}`)));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else if (!res.headersSent) reject(new HttpError(404, stderr.trim() || "No se encontró el archivo."));
      else res.destroy(new Error(stderr.trim() || `Docker finalizó con código ${code}`));
    });
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    child.stdout.pipe(res);
    res.once("close", () => { if (child.exitCode === null) child.kill(); });
  });
}

function streamBtrfsArchive(res, snapshotPath, downloadName) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["--numeric-owner", "-czf", "-", "-C", snapshotPath, "."], { windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-8192); });
    child.once("error", (error) => reject(new HttpError(502, `No se pudo empaquetar el snapshot: ${error.message}`)));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else if (!res.headersSent) reject(new HttpError(502, stderr.trim() || `tar finalizó con código ${code}`));
      else res.destroy(new Error(stderr.trim() || `tar finalizó con código ${code}`));
    });
    res.writeHead(200, {
      "Content-Type": "application/gzip",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    child.stdout.pipe(res);
    res.once("close", () => { if (child.exitCode === null) child.kill(); });
  });
}

async function getContainerMetrics(container) {
  const name = container.Name.replace(/^\//, "");
  let metrics = null;
  let onlinePlayers = null;
  if (container.State.Running) {
    const output = await docker(["stats", "--no-stream", "--format", "{{json .}}", name]);
    try { metrics = JSON.parse(output); } catch { throw new HttpError(502, "Docker devolvió métricas con un formato no válido."); }
    try {
      const playerOutput = await rconCli(name, ["list"]);
      const match = playerOutput.match(/(\d+)\s+of\s+(?:a max of\s+)?(\d+)\s+players online/i);
      if (match) onlinePlayers = { online: Number(match[1]), maximum: Number(match[2]) };
    } catch {}
  }
  let disk = null;
  try {
    const output = await execFileAsync("df", ["-Pk", DATA_DIR], { timeout: 10_000, maxBuffer: 32_000 });
    const fields = output.stdout.trim().split(/\r?\n/).at(-1).trim().split(/\s+/);
    disk = { totalBytes: Number(fields[1]) * 1024, usedBytes: Number(fields[2]) * 1024, availableBytes: Number(fields[3]) * 1024 };
  } catch {}
  const parseDockerBytes = (value) => {
    if (typeof value !== "string") return null;
    const match = value.trim().match(/^([\d.]+)\s*(B|kB|KB|KiB|MB|MiB|GB|GiB|TB|TiB)?$/i);
    if (!match) return null;
    const amount = Number(match[1]);
    const unit = (match[2] || "B").toLowerCase();
    const powers = { b: 0, kb: 1, kib: 1, mb: 2, mib: 2, gb: 3, gib: 3, tb: 4, tib: 4 };
    return Number.isFinite(amount) ? Math.round(amount * 1024 ** (powers[unit] || 0)) : null;
  };
  const memoryParts = metrics?.MemUsage?.split("/").map((part) => part.trim()) || [];
  const cpuPercentValue = metrics ? Number.parseFloat(metrics.CPUPerc) : null;
  const memoryPercentValue = metrics ? Number.parseFloat(metrics.MemPerc) : null;
  let memoryAvailable = os.freemem();
  if (process.platform === "linux") {
    try {
      const meminfo = await fsp.readFile("/proc/meminfo", "utf8");
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      if (match) memoryAvailable = Number(match[1]) * 1024;
    } catch {}
  }
  return {
    running: container.State.Running,
    players: onlinePlayers,
    docker: metrics ? {
      cpuPercent: metrics.CPUPerc,
      cpuPercentValue: Number.isFinite(cpuPercentValue) ? cpuPercentValue : null,
      memoryUsage: metrics.MemUsage,
      memoryPercent: metrics.MemPerc,
      memoryUsageBytes: parseDockerBytes(memoryParts[0]),
      memoryLimitBytes: parseDockerBytes(memoryParts[1]),
      memoryPercentValue: Number.isFinite(memoryPercentValue) ? memoryPercentValue : null,
      networkIO: metrics.NetIO,
      blockIO: metrics.BlockIO,
      pids: metrics.PIDs
    } : null,
    limits: {
      memoryBytes: Number(container.HostConfig?.Memory || 0) || null,
      cpuCount: container.HostConfig?.NanoCpus ? container.HostConfig.NanoCpus / 1e9 : null
    },
    host: { cpuCount: os.cpus().length, loadAverage: os.loadavg(), memoryTotal: os.totalmem(), memoryFree: os.freemem(), memoryAvailable, disk }
  };
}

function requireObject(input, message) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, message);
  return input;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(data));
}

function canManageAccounts(user) {
  return user?.role === "owner" || user?.role === "admin";
}

function requireAccountAdmin(user) {
  if (!canManageAccounts(user)) throw new HttpError(403, "Se requiere el rol administrador.");
}

function requireServerAccess(user, id) {
  if (canManageAccounts(user) || user?.serverIds?.includes(id)) return;
  throw new HttpError(403, "Tu cuenta no tiene acceso a este servidor.");
}

function requireServerOperator(user) {
  if (canManageAccounts(user) || user?.role === "operator") return;
  throw new HttpError(403, "Tu cuenta tiene acceso de solo lectura.");
}

function requireServerAdmin(user) {
  requireAccountAdmin(user);
}

function isSecureRequest(req) {
  return Boolean(req.socket.encrypted) ||
    (process.env.TRUST_PROXY === "1" && req.headers["x-forwarded-proto"] === "https");
}

function parseProperties(contents) {
  const values = {};
  for (const line of contents.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator > 0 && !line.startsWith("#")) {
      values[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  return Object.fromEntries(Object.keys(SERVER_PROPERTIES)
    .filter((key) => Object.hasOwn(values, key))
    .map((key) => [key, values[key]]));
}

async function readContainerProperties(containerName) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-properties-"));
  const filePath = path.join(tempDir, "server.properties");
  try {
    await docker(["cp", `${containerName}:/data/server.properties`, filePath]);
    return parseProperties(await fsp.readFile(filePath, "utf8"));
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
}

function backupFilePath(id, backupId) {
  if (typeof backupId !== "string" || !/^(?:auto|manual|safety)-[0-9]+-[0-9a-f-]{36}\.tar\.gz$/.test(backupId)) {
    throw new HttpError(400, "Identificador de respaldo no válido.");
  }
  const directory = path.join(BACKUP_DIR, id);
  const filePath = path.resolve(directory, backupId);
  if (!filePath.startsWith(`${directory}${path.sep}`)) throw new HttpError(400, "Identificador de respaldo no válido.");
  return filePath;
}

function remoteBackupDirectory(id) {
  return BACKUP_REMOTE_DIR ? path.join(BACKUP_REMOTE_DIR, id) : "";
}

function remoteBackupFilePath(id, backupId) {
  const directory = remoteBackupDirectory(id);
  if (!directory || typeof backupId !== "string" || !/^(?:auto|manual|safety)-[0-9]+-[0-9a-f-]{36}\.tar\.gz$/.test(backupId)) {
    throw new HttpError(404, "No se encontró la copia remota.");
  }
  const filePath = path.resolve(directory, backupId);
  if (!filePath.startsWith(`${directory}${path.sep}`)) throw new HttpError(400, "Identificador remoto no válido.");
  return filePath;
}

async function resolveArchiveBackupPath(id, backupId) {
  const localPath = backupFilePath(id, backupId);
  try { await fsp.access(localPath); return localPath; } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const remotePath = remoteBackupFilePath(id, backupId);
  await fsp.access(remotePath).catch((error) => {
    if (error.code === "ENOENT") throw new HttpError(404, "No se encontró esa copia local ni remota.");
    throw error;
  });
  return remotePath;
}

async function mirrorBackup(id, sourcePath, backupName, isSnapshot = false) {
  if (!BACKUP_REMOTE_DIR) return false;
  const directory = remoteBackupDirectory(id);
  const target = remoteBackupFilePath(id, backupName);
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    if (!isSnapshot) await fsp.copyFile(sourcePath, temporary, fs.constants.COPYFILE_EXCL);
    else {
      const child = spawn("tar", ["--numeric-owner", "-czf", "-", "-C", sourcePath, "."], { windowsHide: true });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-8192); });
      const output = pipeline(child.stdout, fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
      const exit = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `tar finalizó con código ${code}`)));
      });
      await Promise.all([output, exit]);
    }
    await fsp.rename(temporary, target);
    await fsp.chmod(target, 0o600);
    return true;
  } catch (error) {
    await fsp.rm(temporary, { force: true });
    throw error;
  }
}

function snapshotNameIsValid(backupId) {
  return typeof backupId === "string" && /^(?:auto|manual|safety)-[0-9]+-[0-9a-f-]{36}\.btrfs$/.test(backupId);
}

function btrfsSnapshotPath(id, backupId, container) {
  if (!snapshotNameIsValid(backupId)) throw new HttpError(400, "Identificador de snapshot no válido.");
  const livePath = serverDataPath(container);
  if (!livePath) throw new HttpError(409, "El punto Btrfs heredado no corresponde al almacenamiento actual de este servidor.");
  const directory = path.join(path.dirname(livePath), "snapshots");
  const filePath = path.resolve(directory, backupId);
  if (!filePath.startsWith(`${directory}${path.sep}`)) throw new HttpError(400, "Identificador de snapshot no válido.");
  return filePath;
}

async function listBackups(id) {
  const directory = path.join(BACKUP_DIR, id);
  let names;
  try {
    names = await fsp.readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") names = [];
    else throw error;
  }
  const backups = await Promise.all(names
    .filter((name) => /^(?:auto|manual|safety)-[0-9]+-[0-9a-f-]{36}\.tar\.gz$/.test(name))
    .map(async (name) => {
      const details = await fsp.stat(path.join(directory, name));
      return {
        id: name,
        created: details.mtime.toISOString(),
        size: details.size,
        automatic: name.startsWith("auto-")
      };
    }));
  const container = await inspectManagedServer(id);
  const livePath = serverDataPath(container);
  if (livePath) {
    const snapshotsDirectory = path.join(path.dirname(livePath), "snapshots");
    const snapshotNames = await fsp.readdir(snapshotsDirectory).catch(() => []);
    for (const name of snapshotNames.filter(snapshotNameIsValid)) {
      const snapshotPath = path.join(snapshotsDirectory, name);
      if (!(await btrfsStore.isSubvolume(snapshotPath)) || !(await btrfsStore.isReadOnlySubvolume(snapshotPath))) continue;
      backups.push({
        id: name,
        created: new Date(Number(name.split("-")[1])).toISOString(),
        size: null,
        automatic: name.startsWith("auto-"),
        backend: "btrfs"
      });
    }
  }
  const remoteDirectory = remoteBackupDirectory(id);
  if (remoteDirectory) {
    const remoteNames = await fsp.readdir(remoteDirectory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const known = new Set(backups.map((backup) => backup.id));
    for (const name of remoteNames.filter((entry) => /^(?:auto|manual|safety)-[0-9]+-[0-9a-f-]{36}\.tar\.gz$/.test(entry))) {
      if (known.has(name) || known.has(name.replace(/\.tar\.gz$/, ".btrfs"))) continue;
      const details = await fsp.stat(path.join(remoteDirectory, name));
      if (!details.isFile()) continue;
      backups.push({ id: name, created: details.mtime.toISOString(), size: details.size, automatic: name.startsWith("auto-"), backend: "remote" });
    }
  }
  return backups.sort((a, b) => b.created.localeCompare(a.created));
}

async function pruneAutomaticBackups(id, requestedKeep = null) {
  const config = await loadServerConfig(id);
  const keep = requestedKeep ?? config.backups?.retention ?? 7;
  const automaticBackups = (await listBackups(id)).filter((backup) => backup.automatic);
  for (const backup of automaticBackups.slice(keep)) {
    await deleteBackup(id, backup.id);
  }
}

async function saveWorld(containerName) {
  await rconCli(containerName, ["save-off"]);
  try {
    await rconCli(containerName, ["save-all", "flush"]);
  } finally {
    await rconCli(containerName, ["save-on"]);
  }
}

async function createBackup(id, container, kind = "manual") {
  const directory = path.join(BACKUP_DIR, id);
  await fsp.mkdir(directory, { recursive: true });
  const fileName = `${kind}-${Date.now()}-${crypto.randomUUID()}.tar.gz`;
  const filePath = backupFilePath(id, fileName);
  const name = container.Name.replace(/^\//, "");
  try {
    let saveDisabled = false;
    try {
      if (container.State.Running) {
        await rconCli(name, ["save-off"]);
        saveDisabled = true;
        await rconCli(name, ["save-all", "flush"]);
      }
      await runDockerStream(["cp", `${name}:/data`, "-"], "out", filePath);
    } finally {
      if (saveDisabled) await rconCli(name, ["save-on"]);
    }
  } catch (error) {
    await fsp.rm(filePath, { force: true });
    throw error;
  }
  if (kind === "auto") await pruneAutomaticBackups(id);
  let remoteMirrored = false;
  if (BACKUP_REMOTE_DIR) {
    try { remoteMirrored = await mirrorBackup(id, filePath, fileName); }
    catch (error) {
      await appendPanelEvent({ serverId: id, kind: "remote_backup_failed", title: "Falló la copia externa", message: error.message });
    }
  }
  return { id: fileName, created: new Date().toISOString(), automatic: kind === "auto", backend: "archive", remoteMirrored };
}

async function deleteBackup(id, backupId) {
  if (snapshotNameIsValid(backupId)) {
    const container = await inspectManagedServer(id);
    const filePath = btrfsSnapshotPath(id, backupId, container);
    if (!(await btrfsStore.isSubvolume(filePath)) || !(await btrfsStore.isReadOnlySubvolume(filePath))) {
      throw new HttpError(404, "No se encontró un snapshot Btrfs válido de solo lectura.");
    }
    await btrfsStore.deleteSubvolume(filePath);
    if (BACKUP_REMOTE_DIR) await fsp.rm(remoteBackupFilePath(id, backupId.replace(/\.btrfs$/, ".tar.gz")), { force: true });
    return;
  }
  const filePath = backupFilePath(id, backupId);
  const remotePath = BACKUP_REMOTE_DIR ? remoteBackupFilePath(id, backupId) : "";
  let deleted = false;
  for (const candidate of [filePath, remotePath].filter(Boolean)) {
    await fsp.unlink(candidate).then(() => { deleted = true; }).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  if (!deleted) throw new HttpError(404, "No se encontró esa copia.");
}

async function clearDataDirectory(container) {
  const name = container.Name.replace(/^\//, "");
  await docker([
    "run", "--rm",
    "--volumes-from", name,
    "--user", "0:0",
    "--entrypoint", "sh",
    container.Config.Image || IMAGE,
    "-c", "find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +"
  ]);
}

async function restoreBackup(id, container, filePath) {
  const name = container.Name.replace(/^\//, "");
  const wasRunning = container.State.Running;
  if (filePath.endsWith(".btrfs")) {
    const livePath = serverDataPath(container);
    if (!livePath || path.dirname(path.dirname(filePath)) !== path.dirname(livePath)) {
      throw new HttpError(400, "El snapshot no pertenece al almacén Btrfs de este servidor.");
    }
    if (!(await btrfsStore.isSubvolume(filePath)) || !(await btrfsStore.isReadOnlySubvolume(filePath))) {
      throw new HttpError(404, "No se encontró un snapshot Btrfs válido de solo lectura.");
    }
    const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-legacy-restore-"));
    const archivePath = path.join(temporaryDirectory, "legacy.tar.gz");
    try {
      await execFileAsync("tar", ["--numeric-owner", "-czf", archivePath, "-C", filePath, "."], {
        timeout: 900_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      });
      return await restoreBackup(id, container, archivePath);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `No se pudo convertir el punto de restauración Btrfs heredado: ${(error.stderr || error.message).trim()}`);
    } finally {
      await fsp.rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
  if (wasRunning) {
    await saveWorld(name);
    await docker(["stop", name]);
  }

  let safeToRestart = true;
  try {
    const stoppedContainer = wasRunning ? await inspectManagedServer(id) : container;
    const safety = await createBackup(id, stoppedContainer, "safety");
    const fallbackPath = await resolveArchiveBackupPath(id, safety.id);
    try {
      await clearDataDirectory(container);
      await runDockerStream(["cp", "-", `${name}:/data`], "in", filePath);
      if (wasRunning) {
        await docker(["start", name]);
        await waitForMinecraft(name);
      }
    } catch (error) {
      try {
        const current = await inspectManagedServer(id);
        if (current.State.Running) await docker(["stop", name]);
        await clearDataDirectory(container);
        await runDockerStream(["cp", "-", `${name}:/data`], "in", fallbackPath);
      } catch (rollbackError) {
        safeToRestart = false;
        throw new HttpError(502, `${error.message} También falló el rollback del respaldo previo: ${rollbackError.message}`);
      }
      throw new HttpError(502, `${error.message} El panel restauró la copia previa como rollback.`);
    }
  } finally {
    if (safeToRestart && wasRunning) {
      const current = await inspectManagedServer(id);
      if (!current.State.Running) await docker(["start", name]);
      await waitForMinecraft(name);
    }
  }
}

function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function runDailyBackups() {
  if (backupSchedulerRunning || new Date().getHours() < 3) return;
  backupSchedulerRunning = true;
  try {
    for (const server of await listServers()) {
      const backups = (await listBackups(server.id)).filter((backup) => backup.automatic);
      if (backups.some((backup) => localDateKey(new Date(backup.created)) === localDateKey())) continue;
      try {
        const container = await inspectManagedServer(server.id);
        await withServerLock(server.id, () => createBackup(server.id, container, "auto"));
      } catch (error) {
        console.error(`No se pudo respaldar automáticamente ${server.name}:`, error);
        await appendPanelEvent({ serverId: server.id, kind: "backup_failed", title: `Falló la copia automática: ${server.name}`, message: error.message });
      }
    }
  } catch (error) {
    console.error("No se pudieron comprobar los respaldos automáticos:", error);
  } finally {
    backupSchedulerRunning = false;
  }
}

async function runPanelScheduler() {
  if (panelSchedulerRunning) return;
  panelSchedulerRunning = true;
  try {
    const now = new Date();
    const today = localDateKey(now);
    const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    for (const server of await listServers()) {
      const stateKey = `${server.status}:${server.health || ""}`;
      const previous = lastServerStates.get(server.id);
      if (previous && previous !== stateKey && (server.status !== "running" || server.health === "unhealthy")) {
        await appendPanelEvent({
          serverId: server.id,
          kind: "server_unhealthy",
          title: `Servidor sin respuesta: ${server.name}`,
          message: `Estado del contenedor: ${server.status}${server.health ? ` · salud: ${server.health}` : ""}.`
        });
      } else if (previous && previous !== stateKey && server.status === "running") {
        await appendPanelEvent({ serverId: server.id, kind: "server_started", title: `Servidor activo: ${server.name}`, message: "El contenedor volvió a ejecutarse." });
      }
      lastServerStates.set(server.id, stateKey);

      const config = await loadServerConfig(server.id);
      const restartAt = config.schedule?.restartAt;
      if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(restartAt || "") || restartAt !== currentTime || config.schedule?.lastRestartDate === today) continue;
      config.schedule.lastRestartDate = today;
      await saveServerConfig(server.id, config);
      if (server.status !== "running") continue;
      try {
        const container = await inspectManagedServer(server.id);
        await docker(["restart", container.Name.replace(/^\//, "")]);
        await appendPanelEvent({ serverId: server.id, kind: "scheduled_restart", title: `Reinicio programado: ${server.name}`, message: `Se reinició a las ${currentTime}.` });
      } catch (error) {
        await appendPanelEvent({ serverId: server.id, kind: "scheduled_restart_failed", title: `Falló el reinicio: ${server.name}`, message: error.message });
      }
    }
  } catch (error) {
    console.error("No se pudo ejecutar la automatización del panel:", error);
  } finally {
    panelSchedulerRunning = false;
  }
}

function parseCommandList(output) {
  const separator = output.indexOf(":");
  if (separator < 0) return [];
  const names = output.slice(separator + 1).trim();
  return names ? names.split(",").map((name) => name.trim()).filter(Boolean) : [];
}

async function getPlayerLists(containerName) {
  const [online, whitelist, banned] = await Promise.all([
    rconCli(containerName, ["list"]),
    rconCli(containerName, ["whitelist", "list"]),
    rconCli(containerName, ["banlist", "players"])
  ]);
  let operators = "[]";
  try {
    operators = await docker(["exec", containerName, "cat", "/data/ops.json"]);
  } catch (error) {
    if (!/no such file/i.test(error.message)) throw error;
  }
  let parsedOperators;
  try {
    parsedOperators = JSON.parse(operators);
  } catch {
    throw new HttpError(502, "No se pudo interpretar la lista de operadores del servidor.");
  }
  if (!Array.isArray(parsedOperators)) throw new HttpError(502, "La lista de operadores del servidor tiene un formato no válido.");
  return {
    online: parseCommandList(online),
    whitelist: parseCommandList(whitelist),
    banned: parseCommandList(banned),
    operators: parsedOperators.map((operator) => operator.name).filter(Boolean)
  };
}

async function streamLogs(req, res, container, sessionToken) {
  const name = container.Name.replace(/^\//, "");
  const child = spawn(process.env.DOCKER_BIN || "docker", ["logs", "--follow", "--tail", "150", name], {
    windowsHide: true
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-8192);
  });
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  const keepalive = setInterval(() => {
    if (!authenticator.isAuthenticated(sessionToken)) {
      child.kill();
      res.end();
      return;
    }
    res.write(": keepalive\n\n");
  }, 15_000);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`));
  child.once("error", (error) => {
    if (!res.destroyed) {
      res.write(`event: error\ndata: ${JSON.stringify(error.message)}\n\n`);
      res.end();
    }
  });
  child.once("close", (code) => {
    clearInterval(keepalive);
    if (!res.destroyed) {
      if (code !== 0) res.write(`event: error\ndata: ${JSON.stringify(stderr.trim() || `Docker finalizó con código ${code}`)}\n\n`);
      res.end();
    }
  });
  res.once("close", () => {
    clearInterval(keepalive);
    if (child.exitCode === null) child.kill();
  });
  req.once("aborted", () => {
    if (child.exitCode === null) child.kill();
  });
}

function installerContainerName(id) {
  return `${INSTALLER_PREFIX}${id}`;
}

function installerVolumeName(id) {
  return `${INSTALLER_VOLUME_PREFIX}${id}`;
}

async function inspectFabricInstaller(id, optional = false) {
  const name = installerContainerName(id);
  try {
    const [container] = JSON.parse(await docker(["inspect", name]));
    if (container.Config.Labels?.[INSTALLER_LABEL] !== "true" ||
        container.Config.Labels?.[INSTALLER_SERVER_ID_LABEL] !== id) {
      throw new HttpError(404, "No se encontró una sesión de instalación Fabric para este servidor.");
    }
    return container;
  } catch (error) {
    if (optional && error instanceof HttpError && /no such object|no such container/i.test(error.message)) return null;
    throw error;
  }
}

async function fabricInstallerStatus(id) {
  const container = await inspectFabricInstaller(id, true);
  if (!container) return { active: false };
  const environment = new Map((container.Config.Env || []).map((entry) => {
    const separator = entry.indexOf("=");
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
  let installerExited = false;
  let installerResult = "";
  let installerLog = "";
  if (container.State.Running) {
    const name = container.Name.replace(/^\//, "");
    installerResult = await docker(["exec", name, "sh", "-c",
      "if [ -f /tmp/fabric-installer-exited ]; then cat /tmp/fabric-installer-result; else printf running; fi"]);
    installerLog = await docker(["exec", name, "sh", "-c",
      "tail -c 12000 /tmp/fabric-installer.log 2>/dev/null || true"]);
    installerExited = installerResult !== "running";
  }
  return {
    active: true,
    running: container.State.Running,
    installerExited,
    installerResult,
    installerLog,
    minecraftVersion: environment.get("MINECRAFT_VERSION") || "LATEST",
    loaderVersion: environment.get("FABRIC_LOADER_VERSION") || ""
  };
}

async function resolveFabricInstallerUrl() {
  let response;
  try {
    response = await fetch("https://meta.fabricmc.net/v2/versions/installer", {
      signal: AbortSignal.timeout(15_000)
    });
  } catch (error) {
    throw new HttpError(502, `No se pudieron consultar las versiones oficiales del instalador Fabric: ${error.message}`);
  }
  if (!response.ok) throw new HttpError(502, `Fabric respondió con el estado HTTP ${response.status} al consultar el instalador.`);
  const versions = await response.json();
  if (!Array.isArray(versions)) throw new HttpError(502, "La lista de versiones del instalador Fabric tiene un formato inesperado.");
  const latest = versions.find((version) => version.stable === true && typeof version.version === "string")
    || versions.find((version) => typeof version.version === "string");
  if (!latest || !/^[0-9A-Za-z.+-]{1,40}$/.test(latest.version)) {
    throw new HttpError(502, "No se encontró una versión válida del instalador Fabric.");
  }
  return `https://maven.fabricmc.net/net/fabricmc/fabric-installer/${latest.version}/fabric-installer-${latest.version}.jar`;
}

async function ensureFabricInstallerImage() {
  try {
    await docker(["image", "inspect", INSTALLER_IMAGE]);
  } catch (error) {
    if (!/no such image|image not found/i.test(error.message)) throw error;
    await docker(["build", "--tag", INSTALLER_IMAGE, path.join(ROOT, "installer")], { timeout: 600_000, maxBuffer: 8 * 1024 * 1024 });
  }
}

async function startFabricInstaller(id, input) {
  const managed = await inspectManagedServer(id);
  if (managed.Config.Labels?.["com.minecraft-docker-manager.type"] !== "FABRIC") {
    throw new HttpError(400, "El instalador CLI está disponible para servidores creados con software Fabric.");
  }
  const { loaderVersion = "" } = requireObject(input, "Indica una versión válida del cargador Fabric.");
  if (typeof loaderVersion !== "string" || loaderVersion.length > 40 ||
      (loaderVersion && !/^[0-9][0-9A-Za-z.+-]{0,39}$/.test(loaderVersion))) {
    throw new HttpError(400, "La versión del cargador debe ser una versión válida o quedar vacía para usar la última.");
  }
  const minecraftVersion = managed.Config.Labels["com.minecraft-docker-manager.version"];
  if (typeof minecraftVersion !== "string" || !/^(LATEST|[0-9][0-9A-Za-z.+-]{0,39})$/.test(minecraftVersion)) {
    throw new HttpError(400, "No se pudo determinar una versión de Minecraft válida para este servidor.");
  }

  const existing = await inspectFabricInstaller(id, true);
  if (existing?.State.Running) throw new HttpError(409, "Ya hay una sesión del instalador Fabric abierta.");
  if (existing) {
    await docker(["rm", "-f", installerContainerName(id)]);
    await docker(["volume", "rm", installerVolumeName(id)]);
  }

  const installerUrl = await resolveFabricInstallerUrl();
  await ensureFabricInstallerImage();
  const volume = installerVolumeName(id);
  await docker([
    "volume", "create",
    "--label", `${APP_LABEL}=true`,
    "--label", `${INSTALLER_SERVER_ID_LABEL}=${id}`,
    volume
  ]);
  try {
    await docker([
      "run", "-d",
      "--name", installerContainerName(id),
      "--label", `${INSTALLER_LABEL}=true`,
      "--label", `${INSTALLER_SERVER_ID_LABEL}=${id}`,
      "--volume", `${volume}:/workspace`,
      "--memory", "2g",
      "--cpus", "2",
      "--pids-limit", "512",
      "--security-opt", "no-new-privileges",
      "--env", `FABRIC_INSTALLER_URL=${installerUrl}`,
      "--env", `MINECRAFT_VERSION=${minecraftVersion}`,
      "--env", `FABRIC_LOADER_VERSION=${loaderVersion}`,
      INSTALLER_IMAGE
    ], { timeout: 600_000 });
  } catch (error) {
    try {
      await docker(["volume", "rm", volume]);
    } catch (cleanupError) {
      throw new HttpError(502, `${error.message} No se pudo limpiar el volumen temporal: ${cleanupError.message}`);
    }
    throw error;
  }
  return fabricInstallerStatus(id);
}

async function removeFabricInstaller(id) {
  const container = await inspectFabricInstaller(id, true);
  if (container) await docker(["rm", "-f", installerContainerName(id)]);
  try {
    await docker(["volume", "rm", installerVolumeName(id)]);
  } catch (error) {
    if (!/no such volume/i.test(error.message)) throw error;
  }
}

async function finishFabricInstaller(id) {
  const managed = await inspectManagedServer(id);
  if (managed.Config.Labels?.["com.minecraft-docker-manager.type"] !== "FABRIC") {
    throw new HttpError(400, "Este servidor no está configurado con Fabric.");
  }
  const installer = await inspectFabricInstaller(id);
  if (!installer.State.Running) throw new HttpError(409, "La sesión del instalador ya no está en ejecución.");

  const name = installer.Name.replace(/^\//, "");
  const installerResult = await docker([
    "exec", name, "sh", "-c",
    "if [ -f /tmp/fabric-installer-exited ]; then cat /tmp/fabric-installer-result; else printf running; fi"
  ]);
  if (installerResult === "running") {
    throw new HttpError(409, "Espera a que termine el instalador CLI antes de aplicar Fabric.");
  }
  if (installerResult !== "success") {
    throw new HttpError(409, `El instalador Fabric terminó con error (${installerResult}). Cancela la sesión y vuelve a intentarlo.`);
  }

  await docker([
    "run", "--rm",
    "--volumes-from", managed.Name.replace(/^\//, ""),
    "--volumes-from", name,
    "--entrypoint", "sh",
    INSTALLER_IMAGE,
    "-c",
    "set -eu; test -s /workspace/fabric-server-launch.jar; test -s /workspace/server.jar; test -d /workspace/libraries; cp -a /workspace/fabric-server-launch.jar /workspace/server.jar /data/; cp -a /workspace/libraries /data/"
  ], { timeout: 120_000 });

  const previousConfig = await loadServerConfig(id);
  await replaceManagedContainer(managed, id, {
    ...previousConfig,
    runtimeType: "CUSTOM",
    serverJarFile: "/data/fabric-server-launch.jar"
  });
  await removeFabricInstaller(id);
  return serverFromContainer(await inspectManagedServer(id));
}

async function handleServerFeature(req, res, id, feature, suffix = "", sessionToken) {
  if (!isServerId(id)) throw new HttpError(400, "Identificador de servidor no válido.");
  const container = await inspectManagedServer(id);
  const name = container.Name.replace(/^\//, "");

  if (feature === "launch" && req.method === "GET") {
    const config = await loadServerConfig(id);
    const environment = new Map((container.Config.Env || []).map((entry) => {
      const separator = entry.indexOf("=");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }));
    const saved = config.launch || {};
    const defaultHeap = container.Config.Labels?.["com.minecraft-docker-manager.memory"] || environment.get("MEMORY") || "2G";
    return sendJson(res, 200, {
      launch: {
        profile: saved.profile || "custom",
        initialMemory: saved.initialMemory || environment.get("INIT_MEMORY") || defaultHeap,
        maxMemory: saved.maxMemory || environment.get("MAX_MEMORY") || defaultHeap,
        jvmXxOptions: saved.jvmXxOptions ?? environment.get("JVM_XX_OPTS") ?? "",
        jvmOptions: saved.jvmOptions ?? environment.get("JVM_OPTS") ?? "",
        extraArgs: saved.extraArgs ?? environment.get("EXTRA_ARGS") ?? "",
        jar: path.basename(config.serverJarFile || environment.get("CUSTOM_SERVER") || "JAR_ELEGIDO_POR_ITZG")
      }
    });
  }
  if (feature === "launch" && req.method === "PUT") {
    const body = requireObject(await readJson(req), "Indica una configuración de arranque válida.");
    const launch = validateLaunchSettings(body.launch);
    const previous = await loadServerConfig(id);
    const memoryLimitBytes = previous.resources?.memoryLimit
      ? Number(previous.resources.memoryLimit.slice(0, -1)) * 1024 ** 3
      : container.HostConfig.Memory;
    const maxHeapBytes = Number(launch.maxMemory.slice(0, -1)) * 1024 ** 3;
    if (memoryLimitBytes && maxHeapBytes + 1024 ** 3 > memoryLimitBytes) {
      throw new HttpError(400, "El heap máximo debe dejar al menos 1 GB libre dentro del límite Docker.");
    }
    const next = {
      ...previous,
      launch,
      ...(previous.server ? { server: { ...previous.server, memory: launch.maxMemory } } : {})
    };
    await withServerLock(id, () => replaceManagedContainer(container, id, next));
    const environment = new Map((container.Config.Env || []).map((entry) => {
      const separator = entry.indexOf("=");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }));
    return sendJson(res, 200, {
      server: serverFromContainer(await inspectManagedServer(id)),
      launch: {
        ...launch,
        jar: path.basename(previous.serverJarFile || environment.get("CUSTOM_SERVER") || "JAR_ELEGIDO_POR_ITZG")
      }
    });
  }

  if (feature === "addons") {
    const type = container.Config.Labels?.["com.minecraft-docker-manager.type"];
    const directory = addonDirectoryForType(type);
    const image = container.Config.Image || IMAGE;
    const dataDirectory = `/data/${directory}`;
    const gameVersion = container.Config.Labels?.["com.minecraft-docker-manager.version"];
    if (suffix === "search" && req.method !== "GET") throw new HttpError(405, "La búsqueda de Modrinth solo admite GET.");
    if (suffix === "versions" && req.method !== "GET") throw new HttpError(405, "La consulta de versiones solo admite GET.");
    if (suffix === "install" && req.method !== "POST") throw new HttpError(405, "La instalación desde Modrinth solo admite POST.");
    if (suffix === "updates" && req.method !== "GET") throw new HttpError(405, "La verificación de versiones solo admite GET.");
    if (suffix === "update" && req.method !== "POST") throw new HttpError(405, "La actualización de un mod solo admite POST.");
    if (req.method === "GET" && suffix === "updates") {
      const installed = await withServerLock(id, () => scanAddonFiles(name, image, dataDirectory));
      const resolvedVersion = await resolveMinecraftVersion(gameVersion);
      const checked = await checkAddonUpdates(installed, type, resolvedVersion);
      return sendJson(res, 200, {
        addons: checked.map(({ latestFile, ...addon }) => addon),
        minecraftVersion: resolvedVersion
      });
    }
    if (req.method === "POST" && suffix === "update") {
      const body = requireObject(await readJson(req), "Indica el mod que quieres actualizar.");
      const fileName = validateAddonFileName(body.name);
      if (typeof body.sha512 !== "string" || !/^[a-f0-9]{128}$/i.test(body.sha512)) {
        throw new HttpError(400, "La huella del archivo no es válida.");
      }
      const expectedHash = body.sha512.toLowerCase();
      const installed = await withServerLock(id, () => scanAddonFiles(name, image, dataDirectory));
      const current = installed.find((addon) => addon.name === fileName);
      if (!current || current.sha512 !== expectedHash) {
        throw new HttpError(409, "El archivo cambió desde la última comprobación. Actualiza la lista y vuelve a intentar.");
      }
      const resolvedVersion = await resolveMinecraftVersion(gameVersion);
      const [update] = await checkAddonUpdates([current], type, resolvedVersion);
      if (!update || update.status !== "update-available" || !update.latestFile) {
        throw new HttpError(409, "No se encontró una versión estable más reciente compatible con este servidor.");
      }
      const tempDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-mod-update-"));
      const tempPath = path.join(tempDirectory, validateAddonFileName(update.latestFile.filename));
      const stagedPath = `${dataDirectory}/.modrinth-update-${crypto.randomUUID()}.jar`;
      try {
        const downloaded = await downloadModrinthJar(update.latestFile, tempPath);
        await withServerLock(id, async () => {
          const latestInstalled = await scanAddonFiles(name, image, dataDirectory);
          const stillCurrent = latestInstalled.find((addon) => addon.name === fileName);
          if (!stillCurrent || stillCurrent.sha512 !== expectedHash) {
            throw new HttpError(409, "El mod cambió mientras se descargaba la actualización. No se reemplazó ningún archivo.");
          }
          const destination = `${dataDirectory}/${downloaded.name}`;
          if (downloaded.name !== fileName && latestInstalled.some((addon) => addon.name === downloaded.name)) {
            throw new HttpError(409, `Ya existe un archivo llamado "${downloaded.name}". Elimina ese archivo antes de actualizar.`);
          }
          await docker(["cp", tempPath, `${name}:${stagedPath}`]);
          await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "mv", image, "-f", stagedPath, destination]);
          if (downloaded.name !== fileName) {
            await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "rm", image, "--", `${dataDirectory}/${fileName}`]);
          }
        });
        return sendJson(res, 200, {
          addon: { name: downloaded.name, size: downloaded.size },
          previousName: fileName,
          version: update.latestVersion,
          projectTitle: update.projectTitle,
          restartRequired: true
        });
      } finally {
        try {
          await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "rm", image, "-f", "--", stagedPath]);
        } catch { /* Keep the original error if a temporary upload could not be cleaned up. */ }
        await fsp.rm(tempDirectory, { recursive: true, force: true });
      }
    }
    if (req.method === "GET" && suffix === "search") {
      const query = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams.get("q")?.trim() || "";
      if ((query.length > 0 && query.length < 2) || query.length > 80 || /[\u0000-\u001f\u007f]/.test(query)) {
        throw new HttpError(400, "La búsqueda debe estar vacía para explorar o tener entre 2 y 80 caracteres.");
      }
      const resolvedVersion = await resolveMinecraftVersion(gameVersion);
      const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
      const openSource = params.get("openSource");
      if (openSource !== null && openSource !== "true" && openSource !== "false") {
        throw new HttpError(400, "El filtro de código abierto no es válido.");
      }
      const result = await searchProjects(query, type, resolvedVersion, {
        category: params.get("category") || "",
        index: params.get("index") || "downloads",
        minimumDownloads: params.get("minimumDownloads") || "",
        offset: params.has("offset") ? Number(params.get("offset")) : 0,
        openSource: openSource === "true"
      });
      return sendJson(res, 200, { ...result, minecraftVersion: resolvedVersion });
    }
    if (req.method === "GET" && suffix === "versions") {
      const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
      const projectId = params.get("projectId") || "";
      const resolvedVersion = await resolveMinecraftVersion(gameVersion);
      const versions = await findCompatibleInstallChoices(projectId, type, resolvedVersion);
      return sendJson(res, 200, { versions, choiceRequired: versions.length > 1, minecraftVersion: resolvedVersion });
    }
    if (req.method === "POST" && suffix === "install") {
      const body = requireObject(await readJson(req), "Indica un proyecto de Modrinth válido.");
      const { projectId } = body;
      if (body.installDependencies !== undefined && typeof body.installDependencies !== "boolean") {
        throw new HttpError(400, "La opción de dependencias debe ser true o false.");
      }
      const versionId = body.versionId === undefined ? "" : body.versionId;
      if (versionId !== "" && (typeof versionId !== "string" || !/^[A-Za-z0-9]{8}$/.test(versionId))) {
        throw new HttpError(400, "La versión elegida de Modrinth no es válida.");
      }
      const installDependencies = body.installDependencies === true;
      const resolvedVersion = await resolveMinecraftVersion(gameVersion);
      const plan = await findCompatibleInstallPlan(projectId, type, resolvedVersion, installDependencies, versionId);
      const plannedFiles = plan.projects.map((item) => item.file.filename);
      if (new Set(plannedFiles).size !== plannedFiles.length) {
        throw new HttpError(409, "Dos proyectos del conjunto usan el mismo nombre de archivo JAR; instálalos manualmente para evitar sobrescribir uno.");
      }
      const installedBefore = await withServerLock(id, () => scanAddonFiles(name, image, dataDirectory));
      let checkedInstalled;
      let updateCheckFailed = false;
      try {
        checkedInstalled = await checkAddonUpdates(installedBefore, type, resolvedVersion);
      } catch {
        checkedInstalled = installedBefore.map((addon) => ({ ...addon, status: "unidentified" }));
        updateCheckFailed = true;
      }
      const installedByProject = new Map();
      for (const addon of checkedInstalled) {
        if (typeof addon.projectId !== "string") continue;
        const matches = installedByProject.get(addon.projectId) || [];
        matches.push(addon);
        installedByProject.set(addon.projectId, matches);
      }
      const toInstall = [];
      const alreadyInstalledAddons = [];
      for (const item of plan.projects) {
        const matches = installedByProject.get(item.projectId) || [];
        const exactMatch = installedBefore.find((addon) =>
          addon.sha512 && addon.sha512.toLowerCase() === item.file.hashes.sha512.toLowerCase()
        );
        const updateCandidate = matches.find((addon) => addon.status === "update-available");
        const existing = updateCandidate || matches.find((addon) => addon.status === "current") || matches[0] || exactMatch;
        if (!existing) {
          toInstall.push(item);
          continue;
        }
        alreadyInstalledAddons.push({
          name: existing.name,
          projectId: item.projectId,
          projectTitle: item.projectTitle,
          version: existing.currentVersion || item.version,
          latestVersion: updateCandidate?.latestVersion || "",
          updateAvailable: Boolean(updateCandidate),
          dependency: !item.root
        });
      }
      const totalSize = toInstall.reduce((total, item) => total + item.file.size, 0);
      if (totalSize > 512 * 1024 * 1024) throw new HttpError(413, "El conjunto de mods supera el límite de 512 MB por instalación.");
      const tempDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-modrinth-"));
      try {
        const downloaded = [];
        for (const item of toInstall) {
          const filePath = path.join(tempDirectory, validateAddonFileName(item.file.filename));
          const addon = await downloadModrinthJar(item.file, filePath);
          downloaded.push({ ...item, addon, filePath });
        }
        if (downloaded.length) {
          await withServerLock(id, async () => {
            await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "mkdir", image, "-p", dataDirectory]);
            const existingOutput = await docker([
              "run", "--rm", "--volumes-from", name, "--entrypoint", "find", image,
              dataDirectory, "-maxdepth", "1", "-type", "f", "-name", "*.jar", "-printf", "%f\\n"
            ]);
            const existingNames = new Set(existingOutput.split(/\r?\n/).filter(Boolean));
            const collisions = downloaded.filter((item) => existingNames.has(item.addon.name)).map((item) => item.addon.name);
            if (collisions.length) {
              throw new HttpError(409, `Ya existen estos archivos: ${collisions.join(", ")}. Elimina el archivo o actualiza la lista antes de instalar.`);
            }
            const staged = downloaded.map((item) => ({
              ...item,
              stagePath: `${dataDirectory}/.modrinth-stage-${crypto.randomUUID()}.jar`,
              destination: `${dataDirectory}/${item.addon.name}`
            }));
            try {
              for (const item of staged) await docker(["cp", item.filePath, `${name}:${item.stagePath}`]);
              for (const item of staged) {
                await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "mv", image, item.stagePath, item.destination]);
              }
            } catch (error) {
              for (const item of staged) {
                const filePath = item.destination;
                try { await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "rm", image, "-f", "--", filePath]); }
                catch { /* Preserve the original installation error. */ }
              }
              for (const item of staged) {
                try { await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "rm", image, "-f", "--", item.stagePath]); }
                catch { /* Preserve the original installation error. */ }
              }
              throw error;
            }
          });
        }
        const installedAddons = downloaded.map((item) => ({
          name: item.addon.name,
          size: item.addon.size,
          projectId: item.projectId,
          projectTitle: item.projectTitle,
          version: item.version,
          dependency: !item.root
        }));
        const rootAddon = installedAddons.find((item) => !item.dependency)
          || alreadyInstalledAddons.find((item) => !item.dependency)
          || null;
        return sendJson(res, downloaded.length ? 201 : 200, {
          addon: rootAddon,
          installedAddons,
          alreadyInstalledAddons,
          externalDependencies: plan.externalDependencies,
          minecraftVersion: resolvedVersion,
          restartRequired: downloaded.length > 0,
          updateCheckFailed
        });
      } finally {
        await fsp.rm(tempDirectory, { recursive: true, force: true });
      }
    }
    if (req.method === "GET") {
      const addons = await withServerLock(id, async () => {
        await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "mkdir", image, "-p", dataDirectory]);
        const output = await docker([
          "run", "--rm", "--volumes-from", name, "--entrypoint", "find", image,
          dataDirectory, "-maxdepth", "1", "-type", "f", "-name", "*.jar", "-printf", "%f\\t%s\\n"
        ]);
        return output.split(/\r?\n/)
          .map((line) => {
            const [fileName, size] = line.split("\t");
            if (!fileName || !/^[0-9]+$/.test(size || "")) return null;
            try {
              return { name: validateAddonFileName(fileName), size: Number(size) };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => a.name.localeCompare(b.name, "en"));
      });
      return sendJson(res, 200, { addons, directory });
    }
    if (req.method === "POST") {
      if ((req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase() !== "application/java-archive") {
        throw new HttpError(415, "Envía un archivo JAR con el tipo de contenido application/java-archive.");
      }
      const fileName = validateAddonFileName(new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams.get("filename"));
      const tempDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-addon-"));
      const filePath = path.join(tempDirectory, fileName);
      try {
        const size = await saveAddonUpload(req, filePath);
        await withServerLock(id, async () => {
          await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "mkdir", image, "-p", dataDirectory]);
          const existing = await docker([
            "run", "--rm", "--volumes-from", name, "--entrypoint", "find", image,
            dataDirectory, "-maxdepth", "1", "-type", "f", "-name", fileName, "-print"
          ]);
          if (existing.split(/\r?\n/).some((entry) => path.posix.basename(entry) === fileName)) {
            throw new HttpError(409, `Ya existe un archivo llamado "${fileName}". Elimínalo o cambia su nombre antes de subirlo.`);
          }
          await docker(["cp", filePath, `${name}:${dataDirectory}/${fileName}`]);
        });
        return sendJson(res, 201, { addon: { name: fileName, size }, restartRequired: true });
      } finally {
        await fsp.rm(tempDirectory, { recursive: true, force: true });
      }
    }
    if (req.method === "DELETE") {
      const { name: rawName } = requireObject(await readJson(req), "Indica un archivo JAR válido.");
      const fileName = validateAddonFileName(rawName);
      await withServerLock(id, () => docker([
        "run", "--rm", "--volumes-from", name, "--entrypoint", "rm", image,
        "--", `${dataDirectory}/${fileName}`
      ]));
      return sendJson(res, 200, { removed: fileName, restartRequired: true });
    }
  }

  if (feature === "mod-configs") {
    if (!(["FABRIC", "FORGE"].includes(container.Config.Labels?.["com.minecraft-docker-manager.type"]))) {
      throw new HttpError(400, "El editor de configuración está disponible para servidores Fabric y Forge.");
    }
    const image = container.Config.Image || IMAGE;
    const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
    const readPath = (rawPath) => validateModConfigPath(rawPath);
    if (req.method === "GET" && !suffix) {
      if (!params.has("path")) {
        await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "mkdir", image, "-p", "/data/config"]);
        const output = await docker([
          "run", "--rm", "--volumes-from", name, "--entrypoint", "find", image,
          "/data/config", "-type", "f", "-printf", "%P\\t%s\\n"
        ]);
        const files = output.split(/\r?\n/).map((line) => {
          const [rawPath, size] = line.split("\t");
          if (!rawPath || !/^[0-9]+$/.test(size || "")) return null;
          try {
            return { path: readPath(rawPath), size: Number(size) };
          } catch { return null; }
        }).filter(Boolean).sort((a, b) => a.path.localeCompare(b.path, "en"));
        return sendJson(res, 200, { files });
      }
      const filePath = readPath(params.get("path"));
      const fullPath = `/data/config/${filePath}`;
      const size = Number(await docker([
        "run", "--rm", "--volumes-from", name, "--entrypoint", "stat", image,
        "-c", "%s", fullPath
      ]));
      if (!Number.isSafeInteger(size) || size > MAX_MOD_CONFIG_SIZE) throw new HttpError(413, "Este archivo supera el límite de edición de 256 KB.");
      const encoded = await docker([
        "run", "--rm", "--volumes-from", name, "--entrypoint", "base64", image,
        "-w", "0", fullPath
      ]);
      const content = Buffer.from(encoded, "base64").toString("utf8");
      return sendJson(res, 200, { path: filePath, content });
    }
    if (req.method === "PUT" && !suffix) {
      const body = requireObject(await readJson(req, MAX_MOD_CONFIG_REQUEST_SIZE), "Indica una configuración válida.");
      const filePath = readPath(body.path);
      if (typeof body.content !== "string" || Buffer.byteLength(body.content, "utf8") > MAX_MOD_CONFIG_SIZE || /\u0000/.test(body.content)) {
        throw new HttpError(400, "El contenido debe ser texto de hasta 256 KB y no incluir bytes nulos.");
      }
      const tempDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-mod-config-"));
      const tempPath = path.join(tempDirectory, "config.txt");
      try {
        await fsp.writeFile(tempPath, body.content, { mode: 0o600 });
        await withServerLock(id, async () => {
          const existing = await docker([
            "run", "--rm", "--volumes-from", name, "--entrypoint", "find", image,
            "/data/config", "-type", "f", "-path", `/data/config/${filePath}`, "-print"
          ]);
          if (!existing.split(/\r?\n/).includes(`/data/config/${filePath}`)) {
            throw new HttpError(404, "El archivo ya no existe; actualiza la lista de configuraciones.");
          }
          await docker(["cp", tempPath, `${name}:/data/config/${filePath}`]);
        });
      } finally {
        await fsp.rm(tempDirectory, { recursive: true, force: true });
      }
      return sendJson(res, 200, { path: filePath, saved: true, restartRequired: true });
    }
    throw new HttpError(405, "Método no permitido para el editor de configuraciones.");
  }

  if (feature === "logs" && req.method === "GET") return streamLogs(req, res, container, sessionToken);
  if (feature === "console" && req.method === "POST") {
    if (!container.State.Running) throw new HttpError(409, "Inicia el servidor para usar la consola.");
    const { command } = requireObject(await readJson(req), "Indica un comando válido.");
    const output = await rconCli(name, [validateConsoleCommand(command)]);
    return sendJson(res, 200, { output });
  }
  if (feature === "players" && req.method === "GET") {
    if (!container.State.Running) throw new HttpError(409, "Inicia el servidor para administrar jugadores.");
    return sendJson(res, 200, { players: await getPlayerLists(name) });
  }
  if (feature === "players" && req.method === "POST") {
    if (!container.State.Running) throw new HttpError(409, "Inicia el servidor para administrar jugadores.");
    const { name: playerName, action } = requireObject(await readJson(req), "Indica una acción de jugador válida.");
    const validName = validatePlayerName(playerName);
    const commands = {
      "whitelist-add": ["whitelist", "add", validName],
      "whitelist-remove": ["whitelist", "remove", validName],
      op: ["op", validName],
      deop: ["deop", validName],
      ban: ["ban", validName],
      pardon: ["pardon", validName]
    };
    if (!Object.hasOwn(commands, action)) throw new HttpError(400, "La acción de jugador no es válida.");
    const output = await rconCli(name, commands[action]);
    return sendJson(res, 200, { output, players: await getPlayerLists(name) });
  }
  if (feature === "properties" && req.method === "GET") {
    const [properties, config] = await Promise.all([
      readContainerProperties(name),
      loadServerConfig(id)
    ]);
    return sendJson(res, 200, { properties: { ...properties, ...config.properties } });
  }
  if (feature === "properties" && req.method === "PUT") {
    const body = requireObject(await readJson(req), "Indica propiedades válidas.");
    const properties = validateServerProperties(body.properties);
    await withServerLock(id, () => replaceContainerForProperties(container, id, properties));
    return sendJson(res, 200, { server: serverFromContainer(await inspectManagedServer(id)) });
  }
  if (feature === "resources" && req.method === "GET") {
    return sendJson(res, 200, await getContainerMetrics(container));
  }
  if (feature === "resources" && req.method === "PUT") {
    const body = requireObject(await readJson(req), "Indica límites de recursos válidos.");
    const resources = validateResources(body.resources);
    const javaMemory = Number(container.Config.Labels?.["com.minecraft-docker-manager.memory"]?.replace(/G$/i, ""));
    if (Number.isFinite(javaMemory) && Number(resources.memoryLimit.slice(0, -1)) < javaMemory + 1) {
      throw new HttpError(400, "El límite Docker debe dejar al menos 1 GB por encima del heap Java actual.");
    }
    await withServerLock(id, async () => {
      await docker(["update", "--memory", resources.memoryLimit, "--cpus", String(resources.cpuLimit), name]);
      const previous = await loadServerConfig(id);
      await saveServerConfig(id, { ...previous, resources });
    });
    return sendJson(res, 200, { server: serverFromContainer(await inspectManagedServer(id)), resources });
  }
  if (feature === "files" && req.method === "GET" && suffix === "download") {
    const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
    const requestedPath = params.get("path") || "";
    const resolved = await canonicalDataPath(name, container.Config.Image || IMAGE, requestedPath);
    const filePath = resolved.canonical;
    const type = await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "stat", container.Config.Image || IMAGE, "-c", "%F", filePath]);
    if (type !== "regular file") throw new HttpError(400, "Solo se pueden descargar archivos normales.");
    return streamDockerFile(res, name, container.Config.Image || IMAGE, filePath, path.basename(filePath));
  }
  if (feature === "files" && req.method === "GET") {
    const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
    const resolved = await canonicalDataPath(name, container.Config.Image || IMAGE, params.get("path") || "", true);
    const output = await docker([
      "run", "--rm", "--volumes-from", name, "--entrypoint", "find", container.Config.Image || IMAGE,
      resolved.canonical, "-mindepth", "1", "-maxdepth", "1", "-printf", "%y\\t%f\\t%s\\n"
    ]);
    const files = output.split(/\r?\n/).map((line) => {
      const [type, fileName, size] = line.split("\t");
      if (!fileName || fileName === "." || fileName === ".." || !/^[A-Za-z0-9._+ -]{1,200}$/.test(fileName) || !/^[0-9]+$/.test(size || "")) return null;
      return { name: fileName, type: type === "d" ? "directory" : type === "l" ? "symlink" : "file", size: Number(size) };
    }).filter(Boolean).sort((a, b) => (a.type === "directory" ? 0 : 1) - (b.type === "directory" ? 0 : 1) || a.name.localeCompare(b.name, "en"));
    return sendJson(res, 200, { path: resolved.safePath, files });
  }
  if (feature === "files" && req.method === "POST") {
    const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
    const requestedPath = validateServerFilePath(params.get("path"));
    const resolved = await canonicalDataPath(name, container.Config.Image || IMAGE, requestedPath);
    const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-file-upload-"));
    const temporaryPath = path.join(temporaryDirectory, "upload.bin");
    try {
      const size = await saveRawUpload(req, temporaryPath);
      await withServerLock(id, async () => {
        const parent = path.posix.dirname(resolved.canonical);
        const fileName = path.posix.basename(resolved.canonical);
        await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "mkdir", container.Config.Image || IMAGE, "-p", parent]);
        const found = await docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "find", container.Config.Image || IMAGE, parent, "-maxdepth", "1", "-path", resolved.canonical, "-print"]);
        if (found.split(/\r?\n/).includes(resolved.canonical)) throw new HttpError(409, `Ya existe "${fileName}"; elimina el archivo antes de subir una versión nueva.`);
        await docker(["cp", temporaryPath, `${name}:${resolved.canonical}`]);
      });
      return sendJson(res, 201, { path: requestedPath, size });
    } finally {
      await fsp.rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
  if (feature === "files" && req.method === "DELETE") {
    const body = requireObject(await readJson(req), "Indica el archivo que quieres borrar.");
    const resolved = await canonicalDataPath(name, container.Config.Image || IMAGE, body.path);
    if (resolved.canonical === "/data") throw new HttpError(400, "No se puede borrar la raíz de datos del servidor.");
    await withServerLock(id, () => docker(["run", "--rm", "--volumes-from", name, "--entrypoint", "rm", container.Config.Image || IMAGE, "-rf", "--", resolved.canonical]));
    return sendJson(res, 200, { removed: resolved.safePath });
  }
  if (feature === "backups" && req.method === "GET" && !suffix) {
    const config = await loadServerConfig(id);
    return sendJson(res, 200, {
      backups: await listBackups(id),
      retention: config.backups?.retention ?? 7,
      storage: "archive",
      remote: Boolean(BACKUP_REMOTE_DIR)
    });
  }
  if (feature === "backups" && req.method === "POST" && !suffix) {
    const backup = await withServerLock(id, () => createBackup(id, container));
    return sendJson(res, 201, { backup });
  }
  if (feature === "backups" && req.method === "POST" && suffix === "import") {
    const contentType = (req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
    if (!["application/gzip", "application/x-gzip", "application/octet-stream"].includes(contentType)) {
      throw new HttpError(415, "Sube una copia .tar.gz con tipo application/gzip.");
    }
    const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "minecraft-backup-import-"));
    const temporaryPath = path.join(temporaryDirectory, "upload.tar.gz");
    try {
      const size = await saveRawUpload(req, temporaryPath, MAX_BACKUP_UPLOAD_SIZE);
      const header = Buffer.alloc(2);
      const handle = await fsp.open(temporaryPath, "r");
      const { bytesRead } = await handle.read(header, 0, 2, 0);
      await handle.close();
      if (size < 32 || bytesRead !== 2 || header[0] !== 0x1f || header[1] !== 0x8b) throw new HttpError(400, "El archivo no parece una copia gzip válida.");
      let archiveEntries;
      let archiveDetails;
      try {
        const [listResult, detailResult] = await Promise.all([
          execFileAsync("tar", ["-tzf", temporaryPath], { timeout: 300_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }),
          execFileAsync("tar", ["--numeric-owner", "-tvzf", temporaryPath], { timeout: 300_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true })
        ]);
        archiveEntries = listResult.stdout.split(/\r?\n/).filter(Boolean);
        archiveDetails = detailResult.stdout.split(/\r?\n/).filter(Boolean);
      } catch (error) {
        throw new HttpError(400, `No se pudo validar la copia tar.gz: ${(error.stderr || error.message).trim()}`);
      }
      if (archiveEntries.some((entry) => entry.startsWith("/") || entry.includes("\\") || /[\u0000-\u001f\u007f]/.test(entry) || entry.split("/").includes(".."))) {
        throw new HttpError(400, "La copia contiene rutas vacías o que salen de la carpeta del servidor.");
      }
      validateImportedBackupArchive(archiveEntries, archiveDetails);
      await withServerLock(id, async () => {
        const backupDirectory = path.join(BACKUP_DIR, id);
        await fsp.mkdir(backupDirectory, { recursive: true, mode: 0o700 });
        const backupId = `manual-${Date.now()}-${crypto.randomUUID()}.tar.gz`;
        const destination = backupFilePath(id, backupId);
        await fsp.copyFile(temporaryPath, destination, fs.constants.COPYFILE_EXCL);
        await fsp.chmod(destination, 0o600);
        let remoteMirrored = false;
        if (BACKUP_REMOTE_DIR) {
          try { remoteMirrored = await mirrorBackup(id, destination, backupId); }
          catch (error) { await appendPanelEvent({ serverId: id, kind: "remote_backup_failed", title: "Falló la copia externa", message: error.message }); }
        }
        return sendJson(res, 201, { backup: { id: backupId, created: new Date().toISOString(), size, automatic: false, backend: "archive", remoteMirrored } });
      });
    } finally {
      await fsp.rm(temporaryDirectory, { recursive: true, force: true });
    }
    return;
  }
  if (feature === "backups" && req.method === "PUT" && suffix === "retention") {
    const body = requireObject(await readJson(req), "Indica una retención válida.");
    const retention = Number(body.retention);
    if (!Number.isInteger(retention) || retention < 1 || retention > 90) throw new HttpError(400, "La retención automática debe estar entre 1 y 90 copias.");
    const previous = await loadServerConfig(id);
    await saveServerConfig(id, { ...previous, backups: { ...(previous.backups || {}), retention } });
    await pruneAutomaticBackups(id, retention);
    return sendJson(res, 200, { retention });
  }
  if (feature === "backups" && req.method === "DELETE" && suffix === "delete") {
    const body = requireObject(await readJson(req), "Indica la copia que quieres borrar.");
    await withServerLock(id, () => deleteBackup(id, body.backupId));
    return sendJson(res, 200, { deleted: body.backupId });
  }
  if (feature === "backups" && req.method === "GET" && suffix === "download") {
    const params = new URL(req.url, `http://${req.headers.host || "localhost"}`).searchParams;
    const backupId = params.get("id");
    if (snapshotNameIsValid(backupId)) {
      const snapshotPath = btrfsSnapshotPath(id, backupId, container);
      if (!(await btrfsStore.isSubvolume(snapshotPath)) || !(await btrfsStore.isReadOnlySubvolume(snapshotPath))) {
        throw new HttpError(404, "No se encontró un snapshot Btrfs válido de solo lectura.");
      }
      const archiveName = backupId.replace(/\.btrfs$/, ".tar.gz");
      return streamBtrfsArchive(res, snapshotPath, archiveName);
    }
    const filePath = await resolveArchiveBackupPath(id, backupId);
    const stream = fs.createReadStream(filePath);
    await fsp.access(filePath).catch((error) => {
      if (error.code === "ENOENT") throw new HttpError(404, "No se encontró esa copia.");
      throw error;
    });
    res.writeHead(200, {
      "Content-Type": "application/gzip",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(backupId)}`,
      "Cache-Control": "no-store"
    });
    return pipeline(stream, res);
  }
  if (feature === "backups" && req.method === "POST" && suffix === "restore") {
    const { backupId, confirm } = requireObject(await readJson(req), "Indica un respaldo válido.");
    if (typeof backupId !== "string") throw new HttpError(400, "Selecciona un respaldo válido.");
    const filePath = snapshotNameIsValid(backupId)
      ? btrfsSnapshotPath(id, backupId, container)
      : await resolveArchiveBackupPath(id, backupId);
    if (snapshotNameIsValid(backupId)) {
      if (!(await btrfsStore.isSubvolume(filePath)) || !(await btrfsStore.isReadOnlySubvolume(filePath))) {
        throw new HttpError(404, "No se encontró un snapshot Btrfs válido de solo lectura.");
      }
    } else {
      const details = await fsp.stat(filePath).catch((error) => {
        if (error.code === "ENOENT") throw new HttpError(404, "No se encontró ese respaldo.");
        throw error;
      });
      if (!details.isFile()) throw new HttpError(400, "El respaldo seleccionado no es un archivo.");
    }
    if (confirm !== true) throw new HttpError(400, "Confirma explícitamente la restauración del mundo.");
    await withServerLock(id, () => restoreBackup(id, container, filePath));
    return sendJson(res, 200, {
      restored: true,
      server: serverFromContainer(await inspectManagedServer(id))
    });
  }
  throw new HttpError(404, "Ruta no encontrada.");
}

async function handleFabricInstaller(req, res, id, action = "") {
  if (!isServerId(id)) throw new HttpError(400, "Identificador de servidor no válido.");
  if (!action && req.method === "GET") {
    return sendJson(res, 200, await fabricInstallerStatus(id));
  }
  if (!action && req.method === "POST") {
    return sendJson(res, 201, await startFabricInstaller(id, await readJson(req)));
  }
  if (action === "finish" && req.method === "POST") {
    const server = await withServerLock(id, () => finishFabricInstaller(id));
    return sendJson(res, 200, { server });
  }
  if (!action && req.method === "DELETE") {
    await removeFabricInstaller(id);
    return sendJson(res, 200, { cancelled: true });
  }
  throw new HttpError(404, "Ruta del instalador no encontrada.");
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/auth/session") {
    const token = authenticator.readToken(req.headers.cookie);
    const user = authenticator.sessionUser(token);
    return sendJson(res, 200, {
      authenticated: authenticator.isAuthenticated(token),
      canRegister: authenticator.canRegister(),
      user,
      canManageUsers: canManageAccounts(user)
    });
  }
  if (req.method === "POST" && url.pathname === "/api/auth/register") {
    requireSameOrigin(req);
    const { username, password, bootstrapToken } = requireObject(await readJson(req), "Indica el token, usuario y contraseña.");
    const token = await authenticator.register(
      username,
      password,
      bootstrapToken,
      saveAuthUsers,
      req.socket.remoteAddress || "unknown"
    );
    await removeBootstrapToken();
    res.setHeader("Set-Cookie", authenticator.cookie(token, isSecureRequest(req)));
    return sendJson(res, 201, { authenticated: true });
  }
  if (req.method === "POST" && url.pathname === "/api/auth/login") {
    requireSameOrigin(req);
    const { username, password } = requireObject(await readJson(req), "Indica el usuario y la contraseña.");
    const token = await authenticator.login(username, password, req.socket.remoteAddress || "unknown");
    res.setHeader("Set-Cookie", authenticator.cookie(token, isSecureRequest(req)));
    return sendJson(res, 200, { authenticated: true });
  }
  if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    requireSameOrigin(req);
    authenticator.logout(authenticator.readToken(req.headers.cookie));
    res.setHeader("Set-Cookie", authenticator.clearCookie(isSecureRequest(req)));
    return sendJson(res, 200, { authenticated: false });
  }
  const token = authenticator.readToken(req.headers.cookie);
  if (!authenticator.isAuthenticated(token)) throw new HttpError(401, "Inicia sesión para usar el panel.");
  const user = authenticator.sessionUser(token);
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) requireSameOrigin(req);

  if (url.pathname === "/api/users" && req.method === "GET") {
    requireAccountAdmin(user);
    return sendJson(res, 200, { users: authenticator.listUsers() });
  }
  if (url.pathname === "/api/users" && req.method === "POST") {
    requireAccountAdmin(user);
    const body = requireObject(await readJson(req), "Indica los datos de la cuenta.");
    const existingServers = new Set((await listServers()).map((item) => item.id));
    const serverIds = Array.isArray(body.serverIds) ? body.serverIds : [];
    if (serverIds.some((id) => !existingServers.has(id))) throw new HttpError(400, "Selecciona servidores existentes para esta cuenta.");
    const account = await authenticator.addUser(body.username, body.password, body.role, serverIds, saveAuthUsers);
    return sendJson(res, 201, { user: account });
  }
  const userMatch = url.pathname.match(/^\/api\/users\/([A-Za-z0-9._-]{3,32})$/);
  if (userMatch && req.method === "DELETE") {
    requireAccountAdmin(user);
    await authenticator.removeUser(userMatch[1], saveAuthUsers);
    return sendJson(res, 200, { deleted: userMatch[1].toLowerCase() });
  }
  if (url.pathname === "/api/system/dependencies" && req.method === "GET") {
    requireAccountAdmin(user);
    return sendJson(res, 200, await getHostDependencyStatus());
  }
  if (url.pathname === "/api/system/dependencies" && req.method === "POST") {
    requireAccountAdmin(user);
    return sendJson(res, 200, await installHostDependencies());
  }
  if (req.method === "GET" && url.pathname === "/api/events") {
    const events = (await loadPanelEvents()).filter((event) => !event.serverId || canManageAccounts(user) || user.serverIds.includes(event.serverId));
    const unread = events.filter((event) => !(event.readBy || []).includes(user.username)).length;
    return sendJson(res, 200, { events, unread });
  }
  const acknowledgeMatch = url.pathname.match(/^\/api\/events\/([0-9a-f-]{36})\/ack$/);
  if (acknowledgeMatch && req.method === "POST") {
    const [, eventId] = acknowledgeMatch;
    const event = (await loadPanelEvents()).find((item) => item.id === eventId);
    if (!event) throw new HttpError(404, "No se encontró esa alerta.");
    if (event.serverId) requireServerAccess(user, event.serverId);
    await acknowledgePanelEvent(eventId, user.username);
    return sendJson(res, 200, { acknowledged: true });
  }

  if (req.method === "GET" && url.pathname === "/api/servers") {
    const allServers = await listServers();
    const visible = canManageAccounts(user) ? allServers : allServers.filter((item) => user.serverIds.includes(item.id));
    return sendJson(res, 200, { servers: visible });
  }
  if (req.method === "POST" && url.pathname === "/api/servers") {
    requireAccountAdmin(user);
    const server = await createServer(await readJson(req));
    return sendJson(res, 201, { server });
  }

  const scheduleMatch = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})\/schedule$/);
  if (scheduleMatch) {
    const [, id] = scheduleMatch;
    if (!isServerId(id)) throw new HttpError(400, "Identificador de servidor no válido.");
    requireServerAccess(user, id);
    if (req.method === "GET") {
      const config = await loadServerConfig(id);
      return sendJson(res, 200, { restartAt: config.schedule?.restartAt || "" });
    }
    if (req.method === "PUT") {
      requireServerOperator(user);
      const body = requireObject(await readJson(req), "Indica una hora para el reinicio programado.");
      const restartAt = body.restartAt;
      if (restartAt !== "" && (typeof restartAt !== "string" || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(restartAt))) {
        throw new HttpError(400, "La hora debe tener formato HH:MM de 24 horas.");
      }
      const previous = await loadServerConfig(id);
      const schedule = { ...(previous.schedule || {}), restartAt };
      delete schedule.lastRestartDate;
      await saveServerConfig(id, { ...previous, schedule });
      return sendJson(res, 200, { restartAt });
    }
  }

  const serverScope = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})(?:\/|$)/);
  if (serverScope) {
    const [, scopedId] = serverScope;
    requireServerAccess(user, scopedId);
    const adminOnly = req.method === "DELETE" ||
      /\/update$/.test(url.pathname) ||
      (/\/ports$/.test(url.pathname) && req.method === "PUT") ||
      (url.pathname.includes("/backups/") && ["DELETE", "POST", "PUT"].includes(req.method)) ||
      (url.pathname.endsWith("/files") && req.method === "DELETE");
    if (adminOnly) requireServerAdmin(user);
    else if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) requireServerOperator(user);
  }

  const portsMatch = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})\/ports$/);
  if (portsMatch) {
    const [, id] = portsMatch;
    if (!isServerId(id)) throw new HttpError(400, "Identificador de servidor no válido.");
    if (req.method === "GET") {
      const container = await inspectManagedServer(id);
      return sendJson(res, 200, { ports: readPortMappings(container) });
    }
    if (req.method === "PUT") {
      const body = requireObject(await readJson(req), "Indica los puertos que quieres publicar.");
      const ports = validatePortMappings(body.ports);
      const result = await withServerLock(id, async () => {
        const container = await inspectManagedServer(id);
        const previous = await loadServerConfig(id);
        await replaceManagedContainer(container, id, {
          ...previous,
          network: { ...(previous.network || {}), ports }
        }, { startAfter: true });
        const updated = await inspectManagedServer(id);
        return { server: serverFromContainer(updated), ports: readPortMappings(updated) };
      });
      return sendJson(res, 200, result);
    }
  }

  const updateMatch = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})\/update$/);
  if (updateMatch && req.method === "POST") {
    const [, id] = updateMatch;
    if (!isServerId(id)) throw new HttpError(400, "Identificador de servidor no válido.");
    requireServerAccess(user, id);
    requireServerAdmin(user);
    const body = await readJson(req);
    const result = await withServerLock(id, () => updateServerVersion(id, body));
    return sendJson(res, 200, result);
  }

  const installerMatch = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})\/fabric-installer(?:\/(finish))?$/);
  if (installerMatch) {
    const [, id, action = ""] = installerMatch;
    return handleFabricInstaller(req, res, id, action);
  }

  const featureMatch = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})\/(logs|console|players|properties|resources|launch|files|backups|addons|mod-configs)(?:\/(restore|delete|download|retention|import|search|versions|install|updates|update))?$/);
  if (featureMatch) {
    const [, id, feature, suffix = ""] = featureMatch;
    return handleServerFeature(req, res, id, feature, suffix, token);
  }

  const actionMatch = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})\/(start|stop|restart)$/);
  if (req.method === "POST" && actionMatch) {
    const [, id, action] = actionMatch;
    if (!isServerId(id)) throw new HttpError(400, "Identificador de servidor no válido.");
    await withServerLock(id, async () => {
      const container = await inspectManagedServer(id);
      await docker([action, container.Name.replace(/^\//, "")]);
    });
    return sendJson(res, 200, { server: serverFromContainer(await inspectManagedServer(id)) });
  }

  const deleteMatch = url.pathname.match(/^\/api\/servers\/([0-9a-f-]{36})$/);
  if (req.method === "DELETE" && deleteMatch) {
    const [, id] = deleteMatch;
    if (!isServerId(id)) throw new HttpError(400, "Identificador de servidor no válido.");
    await withServerLock(id, () => deleteServer(id));
    return sendJson(res, 200, { deleted: true });
  }

  throw new HttpError(404, "Ruta no encontrada.");
}

function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (typeof origin !== "string") throw new HttpError(403, "La solicitud debe proceder del mismo origen del panel.");
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new HttpError(403, "El origen de la solicitud no es válido.");
  }
  const expectedProtocol = isSecureRequest(req) ? "https:" : "http:";
  if (parsedOrigin.host !== req.headers.host || parsedOrigin.protocol !== expectedProtocol) {
    throw new HttpError(403, "La solicitud debe proceder del mismo origen del panel.");
  }
}

function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Método no permitido.");
  let requested;
  try {
    requested = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, "La ruta solicitada no está codificada correctamente.");
  }
  const filePath = path.resolve(STATIC_DIR, `.${requested}`);
  if (!filePath.startsWith(`${STATIC_DIR}${path.sep}`)) throw new HttpError(404, "Archivo no encontrado.");
  let contents;
  try {
    contents = fs.readFileSync(filePath);
  } catch {
    throw new HttpError(404, "Archivo no encontrado.");
  }
  const contentTypes = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml"
  };
  res.writeHead(200, {
    "Content-Type": contentTypes[path.extname(filePath)] || "application/octet-stream",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(req.method === "HEAD" ? undefined : contents);
}

const server = http.createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://cdn.modrinth.com; connect-src 'self'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  if (isSecureRequest(req)) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
    else serveStatic(req, res, url);
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, error.status || 500, {
        error: error.status ? error.message : "Error interno del servidor."
      });
    } else if (!res.destroyed) {
      res.end(`event: error\ndata: ${JSON.stringify(error.message || "Error interno del servidor.")}\n\n`);
    }
    if (!error.status) console.error(error);
  }
});

async function startPanel() {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!SUPPORTED_NODE_MAJORS.has(nodeMajor)) {
    throw new Error(`Node.js ${process.versions.node} no recibe soporte de seguridad. Usa Node.js 22, 24 o 26 LTS.`);
  }
  authenticator = await loadAuthenticator();
  server.listen(PORT, HOST, () => {
    console.log(`Panel Minecraft disponible en http://${HOST}:${PORT}`);
    runDailyBackups();
    runPanelScheduler();
  });
  setInterval(runDailyBackups, 60_000);
  setInterval(runPanelScheduler, 60_000);
}

startPanel().catch((error) => {
  console.error("No se pudo iniciar el panel:", error);
  process.exitCode = 1;
});
