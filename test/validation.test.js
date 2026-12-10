"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  searchFacets,
  searchProjects,
  selectCompatibleVersion,
  validateSearchOptions
} = require("../modrinth");
const {
  isServerId,
  addonDirectoryForType,
  addonLoaderForType,
  validateAddonFileName,
  validateConsoleCommand,
  validateCreateInput,
  validatePlayerName,
  validateServerProperties
} = require("../validation");

const validInput = {
  name: "Mi mundo",
  type: "PAPER",
  version: "1.21.4",
  port: 25565,
  memory: "2G",
  eula: true
};

test("accepts valid server configuration and normalizes values", () => {
  assert.deepEqual(validateCreateInput(validInput), {
    name: "Mi mundo",
    type: "PAPER",
    version: "1.21.4",
    port: "25565",
    memory: "2G",
    memoryLimit: "3G",
    cpuLimit: 2,
    image: "itzg/minecraft-server:latest"
  });
});

test("accepts Ubuntu and Alpine Java Docker images", () => {
  assert.equal(validateCreateInput({ ...validInput, image: "itzg/minecraft-server:java8-alpine" }).image,
    "itzg/minecraft-server:java8-alpine");
  assert.equal(validateCreateInput({ ...validInput, image: "itzg/minecraft-server:java11" }).image,
    "itzg/minecraft-server:java11");
  assert.equal(validateCreateInput({ ...validInput, image: "itzg/minecraft-server:java25" }).image,
    "itzg/minecraft-server:java25");
  assert.equal(validateCreateInput({ ...validInput, image: "itzg/minecraft-server:java25-alpine" }).image,
    "itzg/minecraft-server:java25-alpine");
  assert.equal(validateCreateInput({ ...validInput, image: "itzg/minecraft-server:java21-graalvm" }).image,
    "itzg/minecraft-server:java21-graalvm");
  assert.equal(validateCreateInput({ ...validInput, image: "itzg/minecraft-server:java8-graalvm-ce" }).image,
    "itzg/minecraft-server:java8-graalvm-ce");
  assert.throws(() => validateCreateInput({ ...validInput, image: "untrusted/custom:latest" }), { status: 400 });
});

test("normalizes the latest version keyword", () => {
  for (const version of ["LATEST", "latest", "Latest"]) {
    assert.equal(validateCreateInput({ ...validInput, version }).version, "LATEST");
  }
});

test("accepts Forge servers", () => {
  assert.equal(validateCreateInput({ ...validInput, type: "FORGE" }).type, "FORGE");
});

test("accepts and preserves a non-default Minecraft server port", () => {
  assert.equal(validateCreateInput({ ...validInput, port: 25570 }).port, "25570");
});

test("rejects invalid ports, types, versions, memory, and missing EULA", () => {
  for (const input of [
    { ...validInput, port: 65_536 },
    { ...validInput, type: "CUSTOM; echo unsafe" },
    { ...validInput, version: "1.21; echo unsafe" },
    { ...validInput, memory: "0G" },
    { ...validInput, eula: false }
  ]) {
    assert.throws(() => validateCreateInput(input), { status: 400 });
  }
});

test("rejects names that can contain control characters or exceed the limit", () => {
  assert.throws(() => validateCreateInput({ ...validInput, name: "bad\nname" }), { status: 400 });
  assert.throws(() => validateCreateInput({ ...validInput, name: "x".repeat(41) }), { status: 400 });
});

test("accepts only UUID v4 server identifiers", () => {
  assert.equal(isServerId("d9428888-122b-4a5a-8f4e-1c6f2e8d9a10"), true);
  assert.equal(isServerId("not-a-server-id"), false);
  assert.equal(isServerId("d9428888-122b-1a5a-8f4e-1c6f2e8d9a10"), false);
});

test("validates player names and console commands", () => {
  assert.equal(validatePlayerName("Steve_1"), "Steve_1");
  assert.throws(() => validatePlayerName("bad name"), { status: 400 });
  assert.equal(validateConsoleCommand("/say hola"), "say hola");
  assert.throws(() => validateConsoleCommand("say hola\nstop"), { status: 400 });
});

test("validates mod and plugin files for supported server software", () => {
  assert.equal(validateAddonFileName("example-mod-1.2.jar"), "example-mod-1.2.jar");
  assert.equal(addonDirectoryForType("FABRIC"), "mods");
  assert.equal(addonDirectoryForType("FORGE"), "mods");
  assert.equal(addonDirectoryForType("PAPER"), "plugins");
  assert.equal(addonLoaderForType("FABRIC"), "fabric");
  assert.equal(addonLoaderForType("FORGE"), "forge");
  assert.equal(addonLoaderForType("PAPER"), "paper");
  assert.equal(validateAddonFileName("mod+build.jar"), "mod+build.jar");
  assert.throws(() => validateAddonFileName("../unsafe.jar"), { status: 400 });
  assert.throws(() => validateAddonFileName("not-a-jar.zip"), { status: 400 });
  assert.throws(() => addonDirectoryForType("VANILLA"), { status: 400 });
});

test("searches Modrinth by project type and Minecraft version without loader category limits", () => {
  assert.deepEqual(searchFacets("FABRIC", "1.21.4").slice(0, 3), [
    ["project_type:mod"],
    ["versions:1.21.4"],
    ["categories:fabric"]
  ]);
  assert.deepEqual(searchFacets("FORGE", "1.21.4")[2], ["categories:forge"]);
  assert.equal(searchFacets("FABRIC", "1.21.4").flat().some((facet) => facet.startsWith("environment:")), false);
  assert.deepEqual(searchFacets("PAPER", "1.21.4"), [
    ["all_project_types:plugin"],
    ["versions:1.21.4"],
    ["categories:paper"]
  ]);
});

test("validates Modrinth search filters and adds category and popularity facets", () => {
  const filters = validateSearchOptions({
    category: "optimization",
    index: "updated",
    minimumDownloads: "10000",
    offset: 40,
    openSource: true
  });
  assert.deepEqual(filters, {
    category: "optimization",
    index: "updated",
    minimumDownloads: "10000",
    offset: 40,
    openSource: true
  });
  assert.deepEqual(searchFacets("FABRIC", "1.21.4", filters).slice(-3), [
    ["categories:optimization"],
    ["open_source:true"],
    ["downloads>=10000"]
  ]);
  assert.deepEqual(searchFacets("FABRIC", "1.21.4", filters).slice(0, 3), [
    ["project_type:mod"],
    ["versions:1.21.4"],
    ["categories:fabric"]
  ]);
  for (const options of [
    { index: "invalid" },
    { category: "../invalid" },
    { minimumDownloads: "101" },
    { offset: -1 },
    { offset: 20.5 },
    { openSource: "true" }
  ]) {
    assert.throws(() => validateSearchOptions(options), { status: 400 });
  }
});

test("returns project icons and requests larger Modrinth search pages", async () => {
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async (url) => {
    requestedUrl = new URL(url);
    return new Response(JSON.stringify({
      hits: [
        {
          project_id: "12345678",
          title: "Proyecto válido",
          author: "Autora",
          description: "Descripción",
          downloads: 42,
          slug: "proyecto-valido",
          icon_url: "https://cdn.modrinth.com/data/12345678/icon.png",
          categories: []
        },
        {
          project_id: "87654321",
          title: "Proyecto sin logo confiable",
          author: "Autor",
          description: "Descripción",
          downloads: 12,
          slug: "proyecto-sin-logo",
          icon_url: "https://example.com/icon.png",
          categories: []
        }
      ],
      total_hits: 2
    }), { headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await searchProjects("", "FABRIC", "1.21.4");
    assert.equal(requestedUrl.searchParams.get("limit"), "100");
    assert.equal(requestedUrl.searchParams.get("query"), "");
    assert.equal(JSON.parse(requestedUrl.searchParams.get("facets"))[0][0], "project_type:mod");
    assert.equal(JSON.parse(requestedUrl.searchParams.get("facets"))[2][0], "categories:fabric");
    assert.equal(JSON.parse(requestedUrl.searchParams.get("facets")).flat().some((facet) => facet.startsWith("environment:")), false);
    assert.equal(result.projects[0].iconUrl, "https://cdn.modrinth.com/data/12345678/icon.png");
    assert.equal(result.projects[1].iconUrl, "");
  } finally {
    global.fetch = originalFetch;
  }
});

test("selects only listed server-compatible Modrinth JAR versions", () => {
  const version = {
    status: "listed",
    loaders: ["fabric"],
    game_versions: ["1.21.4"],
    environment: "client_and_server",
    version_type: "release",
    version_number: "1.2.3",
    files: [{
      primary: true,
      filename: "example+1.2.3.jar",
      size: 4,
      hashes: { sha512: "a".repeat(128) }
    }]
  };
  assert.equal(selectCompatibleVersion([
    { ...version, environment: "client_only" },
    { ...version, environment: "unknown" },
    { ...version, environment: undefined },
    { ...version, environment: "client_only_server_optional" },
    { ...version, environment: "server_only_client_optional" },
    { ...version, loaders: ["forge"] },
    version
  ], "FABRIC", "1.21.4").version.environment, "client_only_server_optional");
  assert.equal(selectCompatibleVersion([
    { ...version, environment: "server_only_client_optional" }
  ], "FABRIC", "1.21.4").version.environment, "server_only_client_optional");
  assert.equal(selectCompatibleVersion([version], "PAPER", "1.21.4"), null);
});

test("accepts unknown version environment only when the project declares server support", () => {
  const version = {
    status: "listed",
    loaders: ["fabric"],
    game_versions: ["1.21.4"],
    environment: "unknown",
    version_type: "release",
    version_number: "2.4.2",
    files: [{
      primary: true,
      filename: "veinminer-fabric-2.4.2.jar",
      size: 4,
      hashes: { sha512: "a".repeat(128) }
    }]
  };
  assert.equal(selectCompatibleVersion([version], "FABRIC", "1.21.4"), null);
  assert.equal(
    selectCompatibleVersion([version], "FABRIC", "1.21.4", "required").version.version_number,
    "2.4.2"
  );
  assert.equal(selectCompatibleVersion([version], "FABRIC", "1.21.4", "unsupported"), null);
});

test("allows only supported server properties and valid values", () => {
  assert.deepEqual(validateServerProperties({
    difficulty: "HARD",
    "max-players": 40,
    pvp: false,
    motd: "Mi servidor"
  }), {
    difficulty: "hard",
    "max-players": "40",
    pvp: "false",
    motd: "Mi servidor"
  });
  assert.throws(() => validateServerProperties({ "server-port": 25565 }), { status: 400 });
  assert.throws(() => validateServerProperties({ difficulty: "unsafe" }), { status: 400 });
  assert.throws(() => validateServerProperties({ motd: "Hola\nstop" }), { status: 400 });
  assert.throws(() => validateServerProperties({ motd: { value: "unsafe" } }), { status: 400 });
});
