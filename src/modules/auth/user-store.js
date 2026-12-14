/**
 * Local user accounts for the bundled UI login/register screens.
 *
 * Passwords are hashed with scrypt (per-user random salt); users persist
 * to a JSON file (default `data/users.json`, git-ignored; override with
 * USERS_STORE_PATH). A small set of demo seed accounts is created on
 * first run (disable with SEED_USERS=false) so the UI is usable out of
 * the box locally. Each user owns a generated API key (`sk_...`) that
 * app.js translates to an RBAC-assigned environment key of the same
 * role before the automation auth middleware sees the request, so the
 * existing API-key/RBAC machinery remains the single authorization path.
 *
 * Sessions are opaque in-memory tokens (lost on restart), 24h expiry.
 * This is a local/dev-grade account system, not a replacement for OIDC.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DEFAULT_STORE_PATH = path.join(__dirname, "..", "..", "..", "data", "users.json");
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const MIN_PASSWORD_LENGTH = 8;

const SEED_USERS = [
  { username: "admin", displayName: "System Admin", role: "admin", password: "Admin@123" },
  { username: "reviewer", displayName: "Review Lead", role: "reviewer", password: "Reviewer@123" },
  { username: "viewer", displayName: "Demo Viewer", role: "reader", password: "Viewer@123" },
];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString("hex");
}

function verifyPassword(password, salt, expectedHex) {
  const actual = Buffer.from(hashPassword(password, salt), "hex");
  const expected = Buffer.from(String(expectedHex || ""), "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function generateApiKey() {
  return `sk_${crypto.randomBytes(24).toString("hex")}`;
}

function validateCredentials(username, password) {
  if (!username || !USERNAME_RE.test(String(username).trim())) {
    throw httpError(400, "Username must be 3-32 characters using letters, digits, '.', '_' or '-'.");
  }
  if (!password || String(password).length < MIN_PASSWORD_LENGTH) {
    throw httpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`);
  }
}

function createUserStore(filePath) {
  const storePath = filePath || process.env.USERS_STORE_PATH || DEFAULT_STORE_PATH;
  const users = new Map(); // usernameLower -> user record
  const sessions = new Map(); // token -> { usernameLower, expiresAt }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      const payload = { version: 1, users: [...users.values()] };
      fs.writeFileSync(storePath, JSON.stringify(payload, null, 2));
    } catch (err) {
      console.warn(`User store: could not persist to ${storePath}: ${err.message}`);
    }
  }

  function load() {
    try {
      if (!fs.existsSync(storePath)) return false;
      const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
      for (const u of parsed.users || []) {
        if (u && u.username) users.set(String(u.username).toLowerCase(), u);
      }
      return users.size > 0;
    } catch (err) {
      console.warn(`User store: could not load ${storePath}: ${err.message}`);
      return false;
    }
  }

  function addUser({ username, displayName, role, password, seed }) {
    const salt = crypto.randomBytes(16).toString("hex");
    const record = {
      id: String(username).toLowerCase(),
      username: String(username).trim(),
      displayName: String(displayName || username).trim() || String(username).trim(),
      role,
      apiKey: generateApiKey(),
      salt,
      passHash: hashPassword(password, salt),
      seed: Boolean(seed),
      createdAt: new Date().toISOString(),
    };
    users.set(record.id, record);
    return record;
  }

  function seedDefaults() {
    if (process.env.SEED_USERS === "false") return [];
    const created = [];
    for (const seed of SEED_USERS) {
      if (!users.has(seed.username)) created.push(addUser({ ...seed, seed: true }));
    }
    if (created.length) persist();
    return created;
  }

  load();
  seedDefaults();

  function publicUser(record) {
    if (!record) return null;
    return {
      username: record.username,
      displayName: record.displayName,
      role: record.role,
      seed: Boolean(record.seed),
    };
  }

  function register({ username, password, displayName } = {}) {
    validateCredentials(username, password);
    const key = String(username).trim().toLowerCase();
    if (users.has(key)) throw httpError(409, `Username '${username}' is already registered.`);
    const record = addUser({
      username: String(username).trim(),
      displayName: displayName || username,
      role: "reader",
      password,
      seed: false,
    });
    persist();
    return record;
  }

  function authenticate(username, password) {
    const record = users.get(String(username || "").trim().toLowerCase());
    if (!record) return null;
    return verifyPassword(password, record.salt, record.passHash) ? record : null;
  }

  function findByApiKey(apiKey) {
    if (!apiKey) return null;
    for (const record of users.values()) {
      if (record.apiKey === apiKey) return record;
    }
    return null;
  }

  function getByUsername(username) {
    return users.get(String(username || "").trim().toLowerCase()) || null;
  }

  function listSeedUsers() {
    return [...users.values()].filter((u) => u.seed).map((u) => {
      const seedDef = SEED_USERS.find((s) => s.username === u.username);
      return {
        username: u.username,
        displayName: u.displayName,
        role: u.role,
        // Demo convenience for local/dev: the seed password is a published
        // constant, offered for one-click sign-in on the login screen.
        password: seedDef && process.env.NODE_ENV !== "production" ? seedDef.password : undefined,
      };
    });
  }

  function createSession(record) {
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, { userId: record.id, expiresAt: Date.now() + SESSION_TTL_MS });
    return token;
  }

  function getSessionUser(token) {
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt < Date.now()) {
      sessions.delete(token);
      return null;
    }
    return users.get(session.userId) || null;
  }

  function destroySession(token) {
    sessions.delete(token);
  }

  /**
   * Session inventory for one user (never exposes full tokens):
   * 8-char prefixes, expiry, and whether the prefix is the caller's
   * current token. Expired sessions are pruned lazily.
   */
  function listSessionsForUser(userId, currentToken) {
    const now = Date.now();
    const out = [];
    for (const [token, session] of sessions) {
      if (session.expiresAt < now) { sessions.delete(token); continue; }
      if (session.userId !== userId) continue;
      out.push({
        tokenPrefix: token.slice(0, 8),
        current: token === currentToken,
        expiresAt: new Date(session.expiresAt).toISOString(),
      });
    }
    out.sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)));
    return out;
  }

  /** Revoke every session of `userId` whose token starts with `prefix`. */
  function revokeSessionsByPrefix(userId, prefix) {
    if (!prefix || typeof prefix !== "string") return 0;
    let revoked = 0;
    for (const [token, session] of sessions) {
      if (session.userId === userId && token.startsWith(prefix)) {
        sessions.delete(token);
        revoked += 1;
      }
    }
    return revoked;
  }

  return {
    storePath,
    register,
    authenticate,
    findByApiKey,
    getByUsername,
    listSeedUsers,
    createSession,
    getSessionUser,
    destroySession,
    listSessionsForUser,
    revokeSessionsByPrefix,
    publicUser,
    count: () => users.size,
  };
}

module.exports = { createUserStore, SEED_USERS, USERNAME_RE, MIN_PASSWORD_LENGTH };
