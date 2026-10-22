"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

async function run(args) {
  try {
    const btrfsCommand = process.env.BTRFS_BIN || "btrfs";
    const useSudo = process.env.BTRFS_SUDO === "1";
    const { stdout } = await execFileAsync(useSudo ? "sudo" : btrfsCommand,
      useSudo ? ["-n", btrfsCommand, ...args] : args, {
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    });
    return stdout.trim();
  } catch (error) {
    const message = (error.stderr || error.message || "Error desconocido").trim();
    throw new Error(`Btrfs no pudo completar la operación: ${message}`);
  }
}

async function deleteSubvolume(directory) {
  await run(["subvolume", "delete", directory]);
}

async function isSubvolume(directory) {
  try {
    await run(["subvolume", "show", directory]);
    return true;
  } catch (error) {
    if (/not a subvolume|no such file|not found/i.test(error.message)) return false;
    throw error;
  }
}

async function isReadOnlySubvolume(directory) {
  const output = await run(["property", "get", "-ts", directory, "ro"]);
  return /ro=true\s*$/im.test(output);
}

module.exports = { deleteSubvolume, isReadOnlySubvolume, isSubvolume };
