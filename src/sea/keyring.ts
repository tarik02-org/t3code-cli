// Stands in for `@napi-rs/keyring` in the single executable build, where the addon ships as an
// SEA asset. Node loads an addon only from a file, so it is written once to a cache path named by
// its hash and loaded from there; later runs reuse the file.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRawAsset } from "node:sea";

type KeyringModule = typeof import("@napi-rs/keyring");

/** The SEA asset key the build stores the addon under. */
export const keyringAssetKey = "keyring.node";

function loadKeyring(): KeyringModule {
  const bytes = new Uint8Array(getRawAsset(keyringAssetKey));
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const directory = join(tmpdir(), "t3cli-sea");
  const file = join(directory, `keyring-${hash}.node`);
  if (!existsSync(file)) {
    mkdirSync(directory, { recursive: true });
    // Written beside it and renamed, so a concurrent run never loads a half-written file.
    const partial = `${file}.${process.pid}.tmp`;
    writeFileSync(partial, bytes);
    renameSync(partial, file);
  }
  // dlopen fills in `exports`; the addon's own type declarations describe what it holds.
  const loaded: { exports: KeyringModule } = { exports: Object.create(null) };
  process.dlopen(loaded, file);
  return loaded.exports;
}

export const { Entry } = loadKeyring();
