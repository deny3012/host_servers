"use strict";

const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const { addonLoaderForType, validateAddonFileName } = require("./validation");

const API_URL = "https://api.modrinth.com/v2";
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const MOD_ENVIRONMENTS = [
  "server_only",
  "dedicated_server_only",
  "client_and_server",
  "client_only_server_optional",
  "server_only_client_optional",
  "client_or_server",
  "client_or_server_prefers_both"
];
const SEARCH_INDEXES = new Set(["relevance", "downloads", "follows", "newest", "updated"]);
const SEARCH_LIMIT = 100;
const MAX_SEARCH_OFFSET = 1000;

class ModrinthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function requestJson(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      method: options.method || "GET",
      ...(options.body === undefined ? {} : {
        body: JSON.stringify(options.body)
      }),
      headers: {
        "User-Agent": "MinecraftDockerManager/1.0 (local server management panel)",
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" })
      },
      signal: AbortSignal.timeout(15_000)
    });
  } catch (error) {
    throw new ModrinthError(502, `No se pudo conectar con Modrinth: ${error.message}`);
  }
  if (!response.ok) {
    if (response.status === 404) throw new ModrinthError(404, "Modrinth no encontró el proyecto solicitado.");
    if (response.status === 429) throw new ModrinthError(503, "Modrinth limitó temporalmente las solicitudes. Inténtalo de nuevo en unos minutos.");
    throw new ModrinthError(502, `Modrinth respondió con el estado HTTP ${response.status}.`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new ModrinthError(502, `Modrinth devolvió una respuesta JSON no válida: ${error.message}`);
  }
}

async function resolveMinecraftVersion(version) {
  if (version !== "LATEST") return version;
  const versions = await requestJson(`${API_URL}/tag/game_version`);
  const latest = Array.isArray(versions)
    ? versions.find((entry) => entry.version_type === "release" && typeof entry.version === "string")
    : null;
  if (!latest) throw new ModrinthError(502, "No se pudo resolver la última versión estable de Minecraft.");
  return latest.version;
}

function searchFacets(type, minecraftVersion, options = {}) {
  const facets = [
    [type === "PAPER" ? "all_project_types:plugin" : "project_type:mod"],
    [`versions:${minecraftVersion}`],
    [`categories:${addonLoaderForType(type)}`]
  ];
  if (options.category) facets.push([`categories:${options.category}`]);
  if (options.openSource) facets.push(["open_source:true"]);
  if (options.minimumDownloads) facets.push([`downloads>=${options.minimumDownloads}`]);
  return facets;
}

function isModrinthIconUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const icon = new URL(value);
    return icon.protocol === "https:" && icon.hostname === "cdn.modrinth.com" &&
      !icon.username && !icon.password && (!icon.port || icon.port === "443");
  } catch {
    return false;
  }
}

function validateSearchOptions(options = {}) {
  const index = options.index || "downloads";
  if (!SEARCH_INDEXES.has(index)) {
    throw new ModrinthError(400, "El orden de búsqueda de Modrinth no es válido.");
  }
  const category = options.category || "";
  if (category && !/^[a-z0-9_-]{1,40}$/.test(category)) {
    throw new ModrinthError(400, "La categoría de Modrinth no es válida.");
  }
  const minimumDownloads = options.minimumDownloads || "";
  if (minimumDownloads && !["1000", "10000", "100000", "1000000"].includes(String(minimumDownloads))) {
    throw new ModrinthError(400, "El mínimo de descargas de Modrinth no es válido.");
  }
  const offset = options.offset === undefined ? 0 : Number(options.offset);
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_SEARCH_OFFSET) {
    throw new ModrinthError(400, "La página de resultados de Modrinth no es válida.");
  }
  if (options.openSource !== undefined && typeof options.openSource !== "boolean") {
    throw new ModrinthError(400, "El filtro de código abierto de Modrinth no es válido.");
  }
  return { category, index, minimumDownloads, offset, openSource: options.openSource === true };
}

async function searchProjects(query, type, minecraftVersion, rawOptions = {}) {
  const options = validateSearchOptions(rawOptions);
  const url = new URL(`${API_URL}/search`);
  url.searchParams.set("query", query);
  url.searchParams.set("facets", JSON.stringify(searchFacets(type, minecraftVersion, options)));
  url.searchParams.set("limit", String(SEARCH_LIMIT));
  url.searchParams.set("offset", String(options.offset));
  url.searchParams.set("index", options.index);
  const result = await requestJson(url);
  if (!Array.isArray(result.hits) || !Number.isSafeInteger(result.total_hits)) {
    throw new ModrinthError(502, "Modrinth devolvió una lista de proyectos no válida.");
  }
  const projects = result.hits.map((project) => ({
    id: project.project_id,
    title: project.title,
    author: project.author,
    description: project.description,
    downloads: project.downloads,
    slug: project.slug,
    iconUrl: isModrinthIconUrl(project.icon_url) ? project.icon_url : "",
    categories: Array.isArray(project.categories)
      ? project.categories.filter((category) => typeof category === "string")
      : []
  })).filter((project) =>
    /^[A-Za-z0-9]{8}$/.test(project.id || "") &&
    typeof project.title === "string" &&
    typeof project.author === "string" &&
    typeof project.description === "string" &&
    typeof project.slug === "string" &&
    Number.isSafeInteger(project.downloads)
  );
  return {
    projects,
    total: result.total_hits,
    offset: options.offset,
    limit: SEARCH_LIMIT
  };
}

function isServerCompatible(version, type, projectServerSide) {
  if (type === "PAPER") return true;
  if (MOD_ENVIRONMENTS.includes(version.environment)) return true;
  return version.environment === "unknown" &&
    (projectServerSide === "required" || projectServerSide === "optional");
}

function selectCompatibleVersion(versions, type, minecraftVersion, projectServerSide = "unknown", allowPrerelease = false) {
  if (!Array.isArray(versions)) return null;
  const loader = addonLoaderForType(type);
  const priorities = allowPrerelease
    ? [["release", "beta", "alpha"]]
    : [["release"], ["beta"], ["alpha"]];

  for (const allowedTypes of priorities) {
    for (const version of versions) {
      if (!version || version.status !== "listed" || !allowedTypes.includes(version.version_type) ||
          !Array.isArray(version.loaders) || !version.loaders.includes(loader) ||
          !Array.isArray(version.game_versions) || !version.game_versions.includes(minecraftVersion) ||
          !isServerCompatible(version, type, projectServerSide)) continue;
      const files = Array.isArray(version.files) ? version.files : [];
      const file = files.find((item) => item.primary && typeof item.filename === "string" && /\.jar$/i.test(item.filename))
        || files.find((item) => typeof item.filename === "string" && /\.jar$/i.test(item.filename));
      if (!file || !/^[a-f0-9]{128}$/i.test(file.hashes?.sha512 || "") ||
          !Number.isSafeInteger(file.size) || file.size < 4 || file.size > MAX_FILE_SIZE) continue;
      try {
        validateAddonFileName(file.filename);
      } catch {
        continue;
      }
      return { version, file };
    }
  }
  return null;
}

async function findCompatibleVersion(projectId, type, minecraftVersion) {
  if (typeof projectId !== "string" || !/^[A-Za-z0-9]{8}$/.test(projectId)) {
    throw new ModrinthError(400, "Identificador de proyecto Modrinth no válido.");
  }
  const projectUrl = new URL(`${API_URL}/project/${projectId}`);
  const versionsUrl = new URL(`${API_URL}/project/${projectId}/version`);
  versionsUrl.searchParams.set("loaders", JSON.stringify([addonLoaderForType(type)]));
  versionsUrl.searchParams.set("game_versions", JSON.stringify([minecraftVersion]));
  const [project, versions] = await Promise.all([
    requestJson(projectUrl),
    requestJson(versionsUrl)
  ]);
  const compatible = selectCompatibleVersion(versions, type, minecraftVersion, project.server_side);
  if (!compatible) {
    throw new ModrinthError(404, "No se encontró una versión compatible con este servidor.");
  }
  return compatible;
}

async function findCompatibleInstallChoices(projectId, type, minecraftVersion) {
  if (typeof projectId !== "string" || !/^[A-Za-z0-9]{8}$/.test(projectId)) {
    throw new ModrinthError(400, "Identificador de proyecto Modrinth no válido.");
  }
  const projectUrl = new URL(`${API_URL}/project/${projectId}`);
  const versionsUrl = new URL(`${API_URL}/project/${projectId}/version`);
  versionsUrl.searchParams.set("loaders", JSON.stringify([addonLoaderForType(type)]));
  versionsUrl.searchParams.set("game_versions", JSON.stringify([minecraftVersion]));
  const [project, versions] = await Promise.all([requestJson(projectUrl), requestJson(versionsUrl)]);
  if (!Array.isArray(versions)) throw new ModrinthError(502, "Modrinth devolvió una lista de versiones no válida.");

  const orderedVersions = versions.slice().sort((a, b) => {
    const aPublished = Date.parse(a?.date_published || "");
    const bPublished = Date.parse(b?.date_published || "");
    return Number.isFinite(aPublished) && Number.isFinite(bPublished) ? bPublished - aPublished : 0;
  });
  const choices = [];
  for (const version of orderedVersions) {
    if (!version || !["release", "beta", "alpha"].includes(version.version_type) ||
        !/^[A-Za-z0-9]{8}$/.test(version.id || "")) continue;
    const compatible = selectCompatibleVersion([version], type, minecraftVersion, project.server_side, true);
    if (!compatible) continue;
    choices.push({
      versionId: version.id,
      version: version.version_number || version.name || "Desconocida",
      name: typeof version.name === "string" ? version.name : "",
      type: version.version_type,
      published: typeof version.date_published === "string" ? version.date_published : "",
      fileName: compatible.file.filename,
      size: compatible.file.size
    });
  }
  if (!choices.length) throw new ModrinthError(404, "No se encontró una versión compatible con este servidor.");
  return choices;
}

async function findPinnedCompatibleVersion(versionId, expectedProjectId, type, minecraftVersion) {
  if (typeof versionId !== "string" || !/^[A-Za-z0-9]{8}$/.test(versionId)) {
    throw new ModrinthError(502, "Modrinth declaró un identificador de versión de dependencia no válido.");
  }
  const version = await requestJson(`${API_URL}/version/${versionId}`);
  const projectId = version?.project_id;
  if (typeof projectId !== "string" || !/^[A-Za-z0-9]{8}$/.test(projectId) ||
      (expectedProjectId && projectId !== expectedProjectId)) {
    throw new ModrinthError(502, "La versión de dependencia no coincide con su proyecto en Modrinth.");
  }
  const project = await requestJson(`${API_URL}/project/${projectId}`);
  const compatible = selectCompatibleVersion([version], type, minecraftVersion, project.server_side, true);
  if (!compatible) {
    throw new ModrinthError(409, `La dependencia ${project.title || projectId} no tiene una versión fijada compatible con ${minecraftVersion} y ${addonLoaderForType(type)}.`);
  }
  return { ...compatible, project };
}

async function findCompatibleInstallPlan(projectId, type, minecraftVersion, includeDependencies = false, rootVersionId = "") {
  if (typeof projectId !== "string" || !/^[A-Za-z0-9]{8}$/.test(projectId)) {
    throw new ModrinthError(400, "Identificador de proyecto Modrinth no válido.");
  }
  if (rootVersionId && (typeof rootVersionId !== "string" || !/^[A-Za-z0-9]{8}$/.test(rootVersionId))) {
    throw new ModrinthError(400, "Identificador de versión Modrinth no válido.");
  }
  const selected = new Map();
  const resolving = new Set();
  const ordered = [];
  const externalDependencies = [];

  async function visit(currentProjectId, pinnedVersionId = "", isRoot = false) {
    if (!/^[A-Za-z0-9]{8}$/.test(currentProjectId)) {
      throw new ModrinthError(502, "Modrinth declaró un identificador de proyecto de dependencia no válido.");
    }
    if (pinnedVersionId && !/^[A-Za-z0-9]{8}$/.test(pinnedVersionId)) {
      throw new ModrinthError(502, "Modrinth declaró un identificador de versión de dependencia no válido.");
    }
    const prior = selected.get(currentProjectId);
    if (prior) {
      if (pinnedVersionId && prior.version.id !== pinnedVersionId) {
        throw new ModrinthError(409, `Dos mods requieren versiones incompatibles de ${prior.project.title || currentProjectId}.`);
      }
      return;
    }
    if (resolving.has(currentProjectId)) return;
    if (selected.size >= 50) {
      throw new ModrinthError(413, "El proyecto declara más de 50 proyectos requeridos; no se puede resolver como una sola instalación.");
    }
    resolving.add(currentProjectId);

    const compatible = pinnedVersionId
      ? await findPinnedCompatibleVersion(pinnedVersionId, currentProjectId, type, minecraftVersion)
      : isRoot && rootVersionId
        ? await findPinnedCompatibleVersion(rootVersionId, currentProjectId, type, minecraftVersion)
        : await findCompatibleVersion(currentProjectId, type, minecraftVersion).then(async (result) => ({
          ...result,
          project: await requestJson(`${API_URL}/project/${currentProjectId}`)
        }));
    const item = {
      projectId: currentProjectId,
      projectTitle: typeof compatible.project.title === "string" ? compatible.project.title : currentProjectId,
      versionId: compatible.version.id,
      version: compatible.version.version_number || compatible.version.name || "Desconocida",
      file: compatible.file,
      root: isRoot
    };
    selected.set(currentProjectId, item);

    if (includeDependencies) {
      const dependencies = Array.isArray(compatible.version.dependencies) ? compatible.version.dependencies : [];
      for (const dependency of dependencies.filter((entry) => entry?.dependency_type === "required")) {
        let dependencyProjectId = dependency.project_id || "";
        if (!dependencyProjectId && dependency.version_id) {
          const pinned = await requestJson(`${API_URL}/version/${dependency.version_id}`);
          dependencyProjectId = pinned?.project_id || "";
        }
        if (!dependencyProjectId) {
          const name = typeof dependency.file_name === "string" ? dependency.file_name : "Dependencia externa";
          externalDependencies.push(name);
          continue;
        }
        await visit(dependencyProjectId, dependency.version_id || "", false);
      }
    }

    resolving.delete(currentProjectId);
    ordered.push(item);
  }

  await visit(projectId, "", true);
  return {
    projects: ordered,
    externalDependencies: [...new Set(externalDependencies)]
  };
}

async function versionMapFromHashes(hashes, pathName, bodyForBatch = () => ({})) {
  const result = {};
  const batchSize = 100;
  for (let offset = 0; offset < hashes.length; offset += batchSize) {
    const batch = hashes.slice(offset, offset + batchSize);
    const response = await requestJson(`${API_URL}/${pathName}`, {
      method: "POST",
      body: { hashes: batch, algorithm: "sha512", ...bodyForBatch() }
    });
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw new ModrinthError(502, "Modrinth devolvió una respuesta de versiones no válida.");
    }
    Object.assign(result, response);
  }
  return result;
}

async function projectMapFromIds(projectIds) {
  const result = {};
  const batchSize = 100;
  for (let offset = 0; offset < projectIds.length; offset += batchSize) {
    const url = new URL(`${API_URL}/projects`);
    url.searchParams.set("ids", JSON.stringify(projectIds.slice(offset, offset + batchSize)));
    const projects = await requestJson(url);
    if (!Array.isArray(projects)) throw new ModrinthError(502, "Modrinth devolvió una lista de mods no válida.");
    for (const project of projects) {
      if (project && typeof project.id === "string") result[project.id] = project;
    }
  }
  return result;
}

async function checkAddonUpdates(addons, type, minecraftVersion) {
  const files = Array.isArray(addons) ? addons.filter((addon) => addon && typeof addon.name === "string") : [];
  const hashFiles = files.filter((addon) => /^[a-f0-9]{128}$/i.test(addon.sha512 || ""));
  if (!hashFiles.length) return files.map((file) => ({ ...file, status: "unidentified" }));
  const hashes = [...new Set(hashFiles.map((file) => file.sha512.toLowerCase()))];
  const latestFilters = () => ({
    loaders: [addonLoaderForType(type)],
    game_versions: [minecraftVersion],
    version_types: ["release"]
  });
  const prereleaseFilters = () => ({
    loaders: [addonLoaderForType(type)],
    game_versions: [minecraftVersion],
    version_types: ["beta", "alpha"]
  });
  const [installedVersions, latestVersions] = await Promise.all([
    versionMapFromHashes(hashes, "version_files"),
    versionMapFromHashes(hashes, "version_files/update", latestFilters)
  ]);
  const projectIds = [...new Set(Object.values(installedVersions)
    .map((version) => version?.project_id)
    .filter((projectId) => typeof projectId === "string" && /^[A-Za-z0-9]{8}$/.test(projectId)))];
  const projects = await projectMapFromIds(projectIds);
  const prereleaseHashes = hashes.filter((hash) => {
    const current = installedVersions[hash];
    if (!current) return false;
    const latest = latestVersions[hash];
    return !latest || !selectCompatibleVersion(
      [latest], type, minecraftVersion, projects[current.project_id]?.server_side || "unknown"
    );
  });
  const prereleaseVersions = prereleaseHashes.length
    ? await versionMapFromHashes(prereleaseHashes, "version_files/update", prereleaseFilters)
    : {};

  return files.map((file) => {
    if (!/^[a-f0-9]{128}$/i.test(file.sha512 || "")) return { ...file, status: "unidentified" };
    const hash = file.sha512.toLowerCase();
    const current = installedVersions[hash];
    if (!current) return { ...file, status: "unidentified" };
    const project = projects[current.project_id];
    const stableLatest = latestVersions[hash];
    const stableCompatible = stableLatest && selectCompatibleVersion(
      [stableLatest], type, minecraftVersion, project?.server_side || "unknown"
    );
    const prereleaseLatest = prereleaseVersions[hash];
    const prereleaseCompatible = prereleaseLatest && selectCompatibleVersion(
      [prereleaseLatest], type, minecraftVersion, project?.server_side || "unknown"
    );
    const latestCompatible = stableCompatible || prereleaseCompatible;
    const currentFile = current.files?.find((candidate) => candidate.hashes?.sha512?.toLowerCase() === hash);
    const details = {
      ...file,
      projectId: current.project_id,
      projectTitle: typeof project?.title === "string" ? project.title : "",
      projectSlug: typeof project?.slug === "string" ? project.slug : "",
      currentVersion: current.version_number || current.name || "Desconocida",
      currentFileName: currentFile?.filename || file.name
    };
    if (!latestCompatible) return { ...details, status: "no-compatible-version" };
    const latestHash = latestCompatible.file.hashes.sha512.toLowerCase();
    return {
      ...details,
      status: latestHash === hash ? "current" : "update-available",
      latestVersion: latestCompatible.version.version_number || latestCompatible.version.name || "Desconocida",
      latestFileName: latestCompatible.file.filename,
      latestFile: latestCompatible.file
    };
  });
}

async function downloadJar(file, filePath) {
  const expectedName = validateAddonFileName(file.filename);
  const expectedHash = file.hashes.sha512.toLowerCase();
  let currentUrl;
  try {
    currentUrl = new URL(file.url);
  } catch {
    throw new ModrinthError(502, "Modrinth proporcionó una URL de descarga no válida.");
  }

  let response;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (currentUrl.protocol !== "https:" || currentUrl.hostname !== "cdn.modrinth.com" ||
        currentUrl.username || currentUrl.password) {
      throw new ModrinthError(502, "La descarga no procede del CDN oficial de Modrinth.");
    }
    try {
      response = await fetch(currentUrl, {
        redirect: "manual",
        headers: { "User-Agent": "MinecraftDockerManager/1.0 (local server management panel)" },
        signal: AbortSignal.timeout(120_000)
      });
    } catch (error) {
      throw new ModrinthError(502, `No se pudo descargar el archivo desde Modrinth: ${error.message}`);
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location || redirects === 3) throw new ModrinthError(502, "La descarga de Modrinth excedió el límite de redirecciones.");
    await response.body?.cancel();
    try {
      currentUrl = new URL(location, currentUrl);
    } catch {
      throw new ModrinthError(502, "Modrinth proporcionó una redirección no válida.");
    }
  }
  if (!response?.ok || !response.body) {
    throw new ModrinthError(502, `El CDN de Modrinth respondió con el estado HTTP ${response?.status || "desconocido"}.`);
  }

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_FILE_SIZE) {
    throw new ModrinthError(413, "El archivo supera el límite de 100 MB.");
  }

  const handle = await fsp.open(filePath, "wx", 0o600);
  const hash = crypto.createHash("sha512");
  let size = 0;
  let header = Buffer.alloc(0);
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_FILE_SIZE) throw new ModrinthError(413, "El archivo supera el límite de 100 MB.");
      if (header.length < 4) header = Buffer.concat([header, chunk.subarray(0, 4 - header.length)]);
      hash.update(chunk);
      await handle.writeFile(chunk);
    }
    if (size !== file.size || header.toString("hex") !== "504b0304" || hash.digest("hex") !== expectedHash) {
      throw new ModrinthError(502, "El archivo descargado no coincide con el JAR publicado por Modrinth.");
    }
  } catch (error) {
    await handle.close();
    await fsp.rm(filePath, { force: true });
    throw error;
  }
  await handle.close();
  await fsp.chmod(filePath, 0o644);
  return { name: expectedName, size };
}

module.exports = {
  ModrinthError,
  downloadJar,
  checkAddonUpdates,
  findCompatibleInstallChoices,
  findCompatibleVersion,
  findCompatibleInstallPlan,
  resolveMinecraftVersion,
  searchFacets,
  searchProjects,
  selectCompatibleVersion,
  validateSearchOptions
};
