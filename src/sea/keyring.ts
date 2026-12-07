// Stands in for `@napi-rs/keyring` in the single executable build, where the addon ships as an
// SEA asset. Node loads an addon only from a file, so it is written to a cache path named by its
// hash and loaded from there; later runs reuse the file.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getRawAsset } from "node:sea";

type KeyringModule = typeof import("@napi-rs/keyring");

/** The SEA asset key the build stores the addon under. */
export const keyringAssetKey = "keyring.node";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** This user's cache directory: loading code from a shared one like /tmp lets others plant it. */
function cacheDirectory(): string {
  const home = homedir();
  switch (process.platform) {
    case "win32":
      return join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "t3cli", "sea");
    case "darwin":
      return join(home, "Library", "Caches", "t3cli", "sea");
    default:
      return join(process.env.XDG_CACHE_HOME ?? join(home, ".cache"), "t3cli", "sea");
  }
}

function privateDirectory(): string {
  const directory = cacheDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const stat = statSync(directory);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) {
      throw new Error(`${directory} must belong to this user and not be group or world writable`);
    }
  }
  return directory;
}

function readIfPresent(file: string): Uint8Array | undefined {
  try {
    return readFileSync(file);
  } catch {
    return undefined;
  }
}

function loadKeyring(): KeyringModule {
  const bytes = new Uint8Array(getRawAsset(keyringAssetKey));
  const hash = sha256(bytes);
  const file = join(privateDirectory(), `keyring-${hash.slice(0, 16)}.node`);
  const cached = readIfPresent(file);
  // Rewritten unless it holds exactly the shipped addon, so a damaged file never loads.
  if (cached === undefined || sha256(cached) !== hash) {
    // Written beside it and renamed, so a concurrent run never loads a half-written file.
    const partial = `${file}.${process.pid}.tmp`;
    writeFileSync(partial, bytes, { mode: 0o600 });
    renameSync(partial, file);
  }
  // dlopen fills in `exports`; the addon's own type declarations describe what it holds.
  const loaded: { exports: KeyringModule } = { exports: Object.create(null) };
  process.dlopen(loaded, file);
  return loaded.exports;
}

export const { Entry } = loadKeyring();
