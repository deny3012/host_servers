"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = "bloque_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;
const MAX_REGISTRATIONS_PER_WINDOW = 5;
const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;
const DUMMY_SALT = crypto.randomBytes(16);
const OWNER_USERNAME = "deny";
const USER_ROLES = new Set(["admin", "operator", "viewer"]);

function authError(status, message) {
  return Object.assign(new Error(message), { status });
}

function normalizeUsername(username) {
  if (typeof username !== "string" || !USERNAME_PATTERN.test(username)) {
    throw authError(400, "El usuario debe tener entre 3 y 32 caracteres: letras, números, punto, guion o guion bajo.");
  }
  return username.toLowerCase();
}

function validatePassword(password) {
  if (typeof password !== "string" || Array.from(password).length < 12 || Buffer.byteLength(password) > 256) {
    throw authError(400, "La contraseña debe tener al menos 12 caracteres y no superar 256 bytes.");
  }
}

function validateCredentials(credentials) {
  if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) {
    throw new Error("El archivo de autenticación no contiene una configuración válida.");
  }
  let username;
  try {
    username = normalizeUsername(credentials.username);
  } catch {
    throw new Error("El archivo de autenticación contiene un usuario no válido.");
  }
  if (typeof credentials.salt !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(credentials.salt) ||
      typeof credentials.passwordHash !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(credentials.passwordHash)) {
    throw new Error("El archivo de autenticación contiene credenciales no válidas.");
  }
  const salt = Buffer.from(credentials.salt, "base64url");
  const passwordHash = Buffer.from(credentials.passwordHash, "base64url");
  if (salt.length !== 16 || passwordHash.length !== 64) {
    throw new Error("El archivo de autenticación contiene credenciales no válidas.");
  }
  const role = username === OWNER_USERNAME ? "owner" : USER_ROLES.has(credentials.role) ? credentials.role : "viewer";
  const serverIds = username === OWNER_USERNAME || role === "admin" ? []
    : Array.isArray(credentials.serverIds) ? credentials.serverIds.filter((id) => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
      : [];
  return { username, salt, passwordHash, role, serverIds: [...new Set(serverIds)] };
}

function validateCredentialList(credentialsList) {
  const records = credentialsList == null ? [] : Array.isArray(credentialsList) ? credentialsList : [credentialsList];
  const users = new Map();
  for (const item of records) {
    const credentials = validateCredentials(item);
    if (users.has(credentials.username)) {
      throw new Error("El archivo de autenticación contiene nombres de usuario duplicados.");
    }
    users.set(credentials.username, credentials);
  }
  return users;
}

async function createCredentials(username, password) {
  const normalizedUsername = normalizeUsername(username);
  validatePassword(password);
  const salt = crypto.randomBytes(16);
  const passwordHash = await scrypt(password, salt, 64);
  return {
    username: normalizedUsername,
    salt: salt.toString("base64url"),
    passwordHash: passwordHash.toString("base64url")
  };
}

function createAuthenticator(initialCredentials = null, bootstrapToken = null) {
  const users = validateCredentialList(initialCredentials);
  const sessions = new Map();
  const loginAttempts = new Map();
  const registrationAttempts = new Map();
  let registering = false;
  let expectedBootstrapToken = bootstrapToken;
  if (users.size === 0 &&
      (typeof expectedBootstrapToken !== "string" || Buffer.byteLength(expectedBootstrapToken) < 32)) {
    throw new Error("Se necesita un token de configuración inicial de al menos 32 bytes.");
  }

  function createSession(now, username) {
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(token);
    }
    if (sessions.size >= 1024) sessions.delete(sessions.keys().next().value);
    const token = crypto.randomBytes(32).toString("base64url");
    sessions.set(token, { expiresAt: now + SESSION_TTL_MS, username });
    return token;
  }

  function checkAttemptLimit(address, now) {
    if (!loginAttempts.has(address) && loginAttempts.size >= 1024) {
      loginAttempts.delete(loginAttempts.keys().next().value);
    }
    const attempt = loginAttempts.get(address);
    if (attempt?.blockedUntil > now) {
      throw authError(429, "Demasiados intentos. Espera 15 minutos antes de volver a probar.");
    }
    return attempt;
  }

  function recordFailure(address, attempt, now) {
    const failures = (attempt?.failures || 0) + 1;
    loginAttempts.set(address, {
      failures,
      blockedUntil: failures >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_BLOCK_MS : 0
    });
  }

  function checkRegistrationLimit(address, now) {
    if (!registrationAttempts.has(address) && registrationAttempts.size >= 1024) {
      registrationAttempts.delete(registrationAttempts.keys().next().value);
    }
    const attempt = registrationAttempts.get(address);
    if (attempt?.resetAt > now && attempt.count >= MAX_REGISTRATIONS_PER_WINDOW) {
      throw authError(429, "Se alcanzó el límite de registros. Inténtalo de nuevo en 15 minutos.");
    }
    registrationAttempts.set(address, attempt?.resetAt > now
      ? { count: attempt.count + 1, resetAt: attempt.resetAt }
      : { count: 1, resetAt: now + LOGIN_BLOCK_MS });
  }

  return {
    canRegister() {
      return users.size === 0;
    },

    async register(username, password, submittedBootstrapToken, persistUsers, address) {
      const now = Date.now();
      if (registering) {
        throw authError(409, "Ya hay otro registro en curso. Inténtalo de nuevo.");
      }
      if (typeof persistUsers !== "function") {
        throw new Error("No se pudieron guardar las cuentas.");
      }

      const normalizedUsername = normalizeUsername(username);
      validatePassword(password);
      checkRegistrationLimit(address, now);
      if (users.size > 0) {
        throw authError(409, "La cuenta única ya está configurada; no se permiten más registros.");
      }
      if (typeof submittedBootstrapToken !== "string" || Buffer.byteLength(submittedBootstrapToken) > 256 ||
          !crypto.timingSafeEqual(
            crypto.createHash("sha256").update(submittedBootstrapToken || "").digest(),
            crypto.createHash("sha256").update(expectedBootstrapToken).digest()
          )) {
        throw authError(403, "El token de configuración inicial no es válido.");
      }
      if (normalizedUsername !== OWNER_USERNAME) {
        throw authError(403, `El único usuario permitido es ${OWNER_USERNAME}.`);
      }

      registering = true;
      try {
        const record = await createCredentials(normalizedUsername, password);
        const ownerRecord = validateCredentials({ ...record, role: "owner" });
        const nextUsers = [...users.values(), ownerRecord].map((credentials) => ({
          username: credentials.username,
          salt: credentials.salt.toString("base64url"),
          passwordHash: credentials.passwordHash.toString("base64url"),
          role: credentials.role,
          serverIds: credentials.serverIds
        }));
        await persistUsers(nextUsers);
        users.set(record.username, ownerRecord);
        expectedBootstrapToken = null;
        return createSession(now, record.username);
      } finally {
        registering = false;
      }
    },

    async login(candidateUsername, candidatePassword, address) {
      const now = Date.now();
      const attempt = checkAttemptLimit(address, now);
      const username = typeof candidateUsername === "string" && USERNAME_PATTERN.test(candidateUsername)
        ? candidateUsername.toLowerCase()
        : "";
      const credentials = users.get(username);
      const validPassword = typeof candidatePassword === "string" && Buffer.byteLength(candidatePassword) <= 256;
      const candidateHash = await scrypt(validPassword ? candidatePassword : "", credentials?.salt || DUMMY_SALT, 64);
      const matches = crypto.timingSafeEqual(credentials?.passwordHash || Buffer.alloc(64), candidateHash);
      if (!credentials || !validPassword || !matches) {
        recordFailure(address, attempt, now);
        throw authError(401, "Usuario o contraseña incorrectos.");
      }

      loginAttempts.delete(address);
      return createSession(now, username);
    },

    isAuthenticated(token) {
      if (!token) return false;
      const session = sessions.get(token);
      if (!session) return false;
      if (session.expiresAt <= Date.now()) {
        sessions.delete(token);
        return false;
      }
      return true;
    },

    logout(token) {
      if (token) sessions.delete(token);
    },

    sessionUser(token) {
      if (!this.isAuthenticated(token)) return null;
      const session = sessions.get(token);
      const user = session && users.get(session.username);
      return user ? { username: user.username, role: user.role, serverIds: [...user.serverIds] } : null;
    },

    listUsers() {
      return [...users.values()].map((user) => ({
        username: user.username,
        role: user.role,
        serverIds: [...user.serverIds]
      })).sort((a, b) => a.username.localeCompare(b.username));
    },

    async addUser(username, password, role, serverIds, persistUsers) {
      const normalizedUsername = normalizeUsername(username);
      validatePassword(password);
      if (normalizedUsername === OWNER_USERNAME || users.has(normalizedUsername)) {
        throw authError(409, "Ese usuario ya existe o está reservado.");
      }
      if (!USER_ROLES.has(role)) throw authError(400, "El rol debe ser admin, operator o viewer.");
      if (!Array.isArray(serverIds) || serverIds.length > 100 || serverIds.some((id) =>
        typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
        throw authError(400, "La lista de servidores asignados no es válida.");
      }
      if (role !== "admin" && serverIds.length === 0) throw authError(400, "Asigna al menos un servidor a la cuenta.");
      const record = validateCredentials({ ...(await createCredentials(normalizedUsername, password)), role, serverIds });
      const next = [...users.values(), record].map((user) => ({
        username: user.username,
        salt: user.salt.toString("base64url"),
        passwordHash: user.passwordHash.toString("base64url"),
        role: user.role,
        serverIds: user.serverIds
      }));
      await persistUsers(next);
      users.set(normalizedUsername, record);
      return { username: record.username, role: record.role, serverIds: [...record.serverIds] };
    },

    async removeUser(username, persistUsers) {
      const normalizedUsername = normalizeUsername(username);
      if (normalizedUsername === OWNER_USERNAME) throw authError(403, "No se puede eliminar la cuenta propietaria.");
      if (!users.has(normalizedUsername)) throw authError(404, "No se encontró esa cuenta.");
      const next = [...users.values()].filter((user) => user.username !== normalizedUsername).map((user) => ({
        username: user.username,
        salt: user.salt.toString("base64url"),
        passwordHash: user.passwordHash.toString("base64url"),
        role: user.role,
        serverIds: user.serverIds
      }));
      await persistUsers(next);
      users.delete(normalizedUsername);
      for (const [token, session] of sessions) if (session.username === normalizedUsername) sessions.delete(token);
      return true;
    },

    cookie(token, secure = false) {
      return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`;
    },

    clearCookie(secure = false) {
      return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
    },

    readToken(cookieHeader) {
      if (typeof cookieHeader !== "string") return null;
      const matches = cookieHeader.split(";")
        .map((part) => part.trim())
        .filter((part) => part.startsWith(`${SESSION_COOKIE}=`));
      if (matches.length !== 1) return null;
      const token = matches[0].slice(SESSION_COOKIE.length + 1);
      return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
    }
  };
}

module.exports = { createAuthenticator, createCredentials };
