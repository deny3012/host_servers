"use strict";

const net = require("node:net");

const SERVER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SERVER_TYPES = new Set(["VANILLA", "PAPER", "FABRIC", "FORGE"]);
const SERVER_IMAGES = new Set([
  "itzg/minecraft-server:latest",
  "itzg/minecraft-server:java8",
  "itzg/minecraft-server:java8-alpine",
  "itzg/minecraft-server:java8-graalvm-ce",
  "itzg/minecraft-server:java11",
  "itzg/minecraft-server:java11-alpine",
  "itzg/minecraft-server:java17",
  "itzg/minecraft-server:java17-alpine",
  "itzg/minecraft-server:java17-graalvm",
  "itzg/minecraft-server:java21",
  "itzg/minecraft-server:java21-alpine",
  "itzg/minecraft-server:java21-graalvm",
  "itzg/minecraft-server:java24",
  "itzg/minecraft-server:java24-graalvm",
  "itzg/minecraft-server:java25",
  "itzg/minecraft-server:java25-alpine",
  "itzg/minecraft-server:java25-graalvm"
]);
const SERVER_PROPERTIES = {
  difficulty: { env: "DIFFICULTY", values: new Set(["peaceful", "easy", "normal", "hard"]) },
  "gamemode": { env: "MODE", values: new Set(["survival", "creative", "adventure", "spectator"]) },
  "max-players": { env: "MAX_PLAYERS", min: 1, max: 1000 },
  motd: { env: "MOTD", maxLength: 120 },
  pvp: { env: "PVP", values: new Set(["true", "false"]) },
  "online-mode": { env: "ONLINE_MODE", values: new Set(["true", "false"]) },
  "allow-flight": { env: "ALLOW_FLIGHT", values: new Set(["true", "false"]) },
  "spawn-protection": { env: "SPAWN_PROTECTION", min: 0, max: 128 },
  "view-distance": { env: "VIEW_DISTANCE", min: 2, max: 32 },
  "simulation-distance": { env: "SIMULATION_DISTANCE", min: 2, max: 32 },
  "white-list": { env: "ENABLE_WHITELIST", values: new Set(["true", "false"]) }
};

function validateCreateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw Object.assign(new Error("Los datos del servidor no son válidos."), { status: 400 });
  }

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw Object.assign(new Error("El nombre debe tener entre 1 y 40 caracteres y no incluir caracteres de control."), { status: 400 });
  }

  const type = typeof input.type === "string" ? input.type.toUpperCase() : "";
  if (!SERVER_TYPES.has(type)) {
    throw Object.assign(new Error("El tipo debe ser Vanilla, Paper, Fabric o Forge."), { status: 400 });
  }

  const rawVersion = typeof input.version === "string" ? input.version.trim() : "";
  const version = rawVersion.toUpperCase() === "LATEST" ? "LATEST" : rawVersion;
  if (!/^(LATEST|[0-9]+(?:\.[0-9]+){1,2}(?:[-+][A-Za-z0-9.-]+)?)$/i.test(version)) {
    throw Object.assign(new Error("Indica una versión válida, por ejemplo 1.21.4 o LATEST."), { status: 400 });
  }

  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw Object.assign(new Error("El puerto debe ser un número entre 1 y 65535."), { status: 400 });
  }
  const protocol = input.protocol === undefined
    ? "tcp"
    : typeof input.protocol === "string" ? input.protocol.toLowerCase() : "";
  if (!["tcp", "udp", "both"].includes(protocol)) {
    throw Object.assign(new Error("El protocolo debe ser TCP, UDP o ambos."), { status: 400 });
  }

  const memory = typeof input.memory === "string" ? input.memory.toUpperCase() : "";
  const memoryMatch = memory.match(/^([1-9]|[12][0-9]|3[0-2])G$/);
  if (!memoryMatch) {
    throw Object.assign(new Error("La memoria debe estar entre 1G y 32G."), { status: 400 });
  }

  const memoryLimit = typeof input.memoryLimit === "string" ? input.memoryLimit.toUpperCase() : `${Number(memory.slice(0, -1)) + 1}G`;
  if (!/^(?:[2-9]|[1-5][0-9]|6[0-4])G$/.test(memoryLimit) ||
      Number(memoryLimit.slice(0, -1)) < Number(memory.slice(0, -1)) + 1) {
    throw Object.assign(new Error("El límite de RAM Docker debe ser al menos 1 GB mayor que la memoria Java y no superar 64 GB."), { status: 400 });
  }
  const cpuLimit = Number(input.cpuLimit ?? 2);
  if (!Number.isFinite(cpuLimit) || cpuLimit < 0.25 || cpuLimit > 32 || Math.round(cpuLimit * 4) !== cpuLimit * 4) {
    throw Object.assign(new Error("El límite de CPU debe estar entre 0,25 y 32 núcleos, en incrementos de 0,25."), { status: 400 });
  }

  if (input.eula !== true) {
    throw Object.assign(new Error("Debes aceptar el EULA de Minecraft para crear el servidor."), { status: 400 });
  }

  const image = typeof input.image === "string" && input.image.trim()
    ? input.image.trim()
    : "itzg/minecraft-server:latest";
  if (!SERVER_IMAGES.has(image)) {
    throw Object.assign(new Error("La imagen Java de Docker seleccionada no está disponible."), { status: 400 });
  }

  return {
    name,
    type,
    version,
    port: String(port),
    ...(input.protocol === undefined ? {} : { protocol }),
    memory,
    memoryLimit,
    cpuLimit,
    image
  };
}

function validatePortMappings(input) {
  if (!Array.isArray(input) || input.length > 64) {
    throw Object.assign(new Error("Indica una lista válida de hasta 64 puertos."), { status: 400 });
  }

  const mappings = input.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw Object.assign(new Error("Cada publicación debe incluir los puertos y el protocolo."), { status: 400 });
    }
    const hostPort = Number(entry.hostPort);
    const containerPort = Number(entry.containerPort);
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65_535 ||
        !Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65_535) {
      throw Object.assign(new Error("Los puertos del host y del contenedor deben estar entre 1 y 65535."), { status: 400 });
    }
    const protocol = typeof entry.protocol === "string" ? entry.protocol.toLowerCase() : "";
    if (!["tcp", "udp", "both"].includes(protocol)) {
      throw Object.assign(new Error("El protocolo debe ser TCP, UDP o ambos."), { status: 400 });
    }
    const hostIp = entry.hostIp === undefined ? "" : entry.hostIp;
    if (typeof hostIp !== "string" || (hostIp !== "" && net.isIP(hostIp) === 0)) {
      throw Object.assign(new Error("La dirección de enlace del host no es válida."), { status: 400 });
    }
    return { hostPort, containerPort, protocol, hostIp };
  });

  const claimedBindings = [];
  for (const mapping of mappings) {
    const protocols = mapping.protocol === "both" ? ["tcp", "udp"] : [mapping.protocol];
    for (const protocol of protocols) {
      const wildcard = (hostIp) => hostIp === "" || hostIp === "0.0.0.0" || hostIp === "::";
      const duplicate = claimedBindings.some((claimed) =>
        claimed.hostPort === mapping.hostPort && claimed.protocol === protocol &&
        (claimed.hostIp === mapping.hostIp || wildcard(claimed.hostIp) || wildcard(mapping.hostIp))
      );
      if (duplicate) {
        throw Object.assign(new Error(`El puerto ${mapping.hostPort}/${protocol} del host aparece más de una vez.`), { status: 400 });
      }
      claimedBindings.push({ hostPort: mapping.hostPort, protocol, hostIp: mapping.hostIp });
    }
  }
  return mappings;
}

function validateResources(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw Object.assign(new Error("Indica límites de recursos válidos."), { status: 400 });
  }
  const memoryLimit = typeof input.memoryLimit === "string" ? input.memoryLimit.toUpperCase() : "";
  if (!/^(?:[1-9]|[1-5][0-9]|6[0-4])G$/.test(memoryLimit)) {
    throw Object.assign(new Error("El límite de RAM Docker debe estar entre 1 GB y 64 GB."), { status: 400 });
  }
  const cpuLimit = Number(input.cpuLimit);
  if (!Number.isFinite(cpuLimit) || cpuLimit < 0.25 || cpuLimit > 32 || Math.round(cpuLimit * 4) !== cpuLimit * 4) {
    throw Object.assign(new Error("El límite de CPU debe estar entre 0,25 y 32 núcleos, en incrementos de 0,25."), { status: 400 });
  }
  return { memoryLimit, cpuLimit };
}

function validateLaunchSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw Object.assign(new Error("Indica una configuración de arranque válida."), { status: 400 });
  }

  const initialMemory = typeof input.initialMemory === "string" ? input.initialMemory.toUpperCase() : "";
  const maxMemory = typeof input.maxMemory === "string" ? input.maxMemory.toUpperCase() : "";
  const heapPattern = /^(?:[1-9]|[12][0-9]|3[0-2])G$/;
  if (!heapPattern.test(initialMemory) || !heapPattern.test(maxMemory)) {
    throw Object.assign(new Error("La memoria Java debe estar entre 1G y 32G."), { status: 400 });
  }
  if (Number(initialMemory.slice(0, -1)) > Number(maxMemory.slice(0, -1))) {
    throw Object.assign(new Error("La memoria inicial Java no puede superar la memoria máxima."), { status: 400 });
  }
  const profile = input.profile ?? "custom";
  if (typeof profile !== "string" || !new Set(["custom", "economy", "recommended", "light-mods"]).has(profile)) {
    throw Object.assign(new Error("La plantilla de arranque no es válida."), { status: 400 });
  }

  const normalizeArguments = (raw, field, tokenPattern, allowedToken) => {
    if (typeof raw !== "string" || raw.length > 2048 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) {
      throw Object.assign(new Error(`${field} debe ser texto y no superar 2048 caracteres.`), { status: 400 });
    }
    const value = raw.trim().replace(/\s+/g, " ");
    if (!value) return "";
    const tokens = value.split(" ");
    if (tokens.length > 50 || tokens.some((token) => !tokenPattern.test(token) || !allowedToken(token))) {
      throw Object.assign(new Error(`${field} contiene argumentos no válidos.`), { status: 400 });
    }
    return value;
  };
  const safeArgument = /^[-A-Za-z0-9_.:/=+,%@]+$/;
  const jvmXxOptions = normalizeArguments(
    input.jvmXxOptions ?? "", "Las opciones JVM -XX", /^-XX:[-A-Za-z0-9_.:/=+,%@]+$/,
    () => true
  );
  const jvmOptions = normalizeArguments(
    input.jvmOptions ?? "", "Las opciones JVM", safeArgument,
    (token) => token.startsWith("-") && !/^-X(?:ms|mx)/i.test(token) && token !== "-jar"
  );
  const extraArgs = normalizeArguments(
    input.extraArgs ?? "", "Los argumentos del servidor", safeArgument,
    (token) => !token.startsWith("-") || token.length > 1
  );

  return { profile, initialMemory, maxMemory, jvmXxOptions, jvmOptions, extraArgs };
}

function isServerId(id) {
  return SERVER_ID_PATTERN.test(id);
}

function validatePlayerName(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_]{1,16}$/.test(name)) {
    throw Object.assign(new Error("El nombre debe tener entre 1 y 16 caracteres alfanuméricos o guion bajo."), { status: 400 });
  }
  return name;
}

function validateAddonFileName(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,119}\.jar$/.test(name)) {
    throw Object.assign(new Error("El archivo debe tener un nombre sencillo y terminar en .jar."), { status: 400 });
  }
  return name;
}

function validateModConfigPath(filePath) {
  const allowedExtensions = /\.(json|json5|toml|cfg|properties|ya?ml|conf|ini|txt)$/i;
  if (typeof filePath !== "string" || filePath.length > 240 || filePath.startsWith("/") ||
      filePath.includes("\\") || /[\u0000-\u001f\u007f]/.test(filePath) ||
      filePath.split("/").some((part) => !part || part === "." || part === ".." || !/^[A-Za-z0-9._+-]+$/.test(part)) ||
      !allowedExtensions.test(filePath)) {
    throw Object.assign(new Error("Selecciona un archivo de configuración válido dentro de config/."), { status: 400 });
  }
  return filePath;
}

function validateServerFilePath(filePath, allowEmpty = false) {
  if (allowEmpty && filePath === "") return "";
  if (typeof filePath !== "string" || filePath.length > 500 || filePath.startsWith("/") ||
      filePath.includes("\\") || /[\u0000-\u001f\u007f]/.test(filePath) ||
      filePath.split("/").some((part) => !part || part === "." || part === "..")) {
    throw Object.assign(new Error("La ruta debe quedar dentro de los archivos del servidor."), { status: 400 });
  }
  return filePath;
}

function addonDirectoryForType(type) {
  if (type === "FABRIC" || type === "FORGE") return "mods";
  if (type === "PAPER") return "plugins";
  throw Object.assign(new Error("Los mods requieren Fabric o Forge y los plugins requieren Paper."), { status: 400 });
}

function addonLoaderForType(type) {
  if (type === "FABRIC") return "fabric";
  if (type === "FORGE") return "forge";
  if (type === "PAPER") return "paper";
  throw Object.assign(new Error("Este tipo de servidor no admite mods ni plugins."), { status: 400 });
}

function validateConsoleCommand(command) {
  if (typeof command !== "string" || !command.trim() || command.trim().length > 512 ||
      /[\u0000-\u001f\u007f]/.test(command)) {
    throw Object.assign(new Error("El comando debe tener entre 1 y 512 caracteres y no incluir saltos de línea."), { status: 400 });
  }
  return command.trim().replace(/^\/+/, "");
}

function validateServerProperties(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length === 0 || Object.keys(input).length > Object.keys(SERVER_PROPERTIES).length) {
    throw Object.assign(new Error("Indica al menos una propiedad válida del servidor."), { status: 400 });
  }

  const properties = {};
  for (const [key, rawValue] of Object.entries(input)) {
    const rule = SERVER_PROPERTIES[key];
    if (!rule) {
      throw Object.assign(new Error(`La propiedad "${key}" no se puede modificar desde el panel.`), { status: 400 });
    }

    if (rawValue === null || !["string", "number", "boolean"].includes(typeof rawValue)) {
      throw Object.assign(new Error(`El valor de "${key}" no es válido.`), { status: 400 });
    }
    const value = String(rawValue).trim();
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      throw Object.assign(new Error(`El valor de "${key}" no es válido.`), { status: 400 });
    }

    if (rule.values && !rule.values.has(value.toLowerCase())) {
      throw Object.assign(new Error(`El valor de "${key}" no es válido.`), { status: 400 });
    }
    if (rule.min !== undefined) {
      const number = Number(value);
      if (!Number.isInteger(number) || number < rule.min || number > rule.max) {
        throw Object.assign(new Error(`El valor de "${key}" debe estar entre ${rule.min} y ${rule.max}.`), { status: 400 });
      }
    }
    if (rule.maxLength && value.length > rule.maxLength) {
      throw Object.assign(new Error(`El valor de "${key}" no puede superar ${rule.maxLength} caracteres.`), { status: 400 });
    }
    properties[key] = rule.values ? value.toLowerCase() : value;
  }
  return properties;
}

module.exports = {
  SERVER_PROPERTIES,
  addonDirectoryForType,
  addonLoaderForType,
  isServerId,
  validateAddonFileName,
  validateModConfigPath,
  validateConsoleCommand,
  validateCreateInput,
  validatePortMappings,
  validatePlayerName,
  validateServerProperties,
  validateResources,
  validateLaunchSettings,
  validateServerFilePath
};
