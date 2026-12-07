{
  ast-grep,
  autoPatchelfHook,
  cacert,
  fetchPnpmDeps,
  installShellFiles,
  lib,
  libsecret,
  makeWrapper,
  nodejs_24,
  pnpm_10,
  pnpmConfigHook,
  runCommand,
  src,
  stdenv,
  upstreamSrc,
  writableTmpDirAsHomeHook,
}:

let
  nodejs = nodejs_24;
  pnpm = pnpm_10;
  version = (builtins.fromJSON (builtins.readFile "${src}/packages/cli/package.json")).version;
  sourceWithUpstream = runCommand "t3code-cli-${version}-source" { } ''
    cp --recursive --no-preserve=mode ${src} $out
    chmod --recursive u+w $out
    rm -rf $out/upstream-t3code
    cp --recursive --no-preserve=mode ${upstreamSrc} $out/upstream-t3code
  '';
in
stdenv.mkDerivation (finalAttrs: {
  pname = "t3code-cli";
  inherit version;
  src = sourceWithUpstream;
  strictDeps = true;

  # Installs the whole workspace, the gateway's packages included: the CLI's bundle also loads
  # upstream workspace packages that it does not list as dependencies.
  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version src;
    inherit pnpm;
    fetcherVersion = 4;
    hash = "sha256-bVGaYx2HT/eGGpvPaYoNyNpVaiqmKIAMwq3jHKBFsuE=";
  };

  nativeBuildInputs = [
    ast-grep
    installShellFiles
    makeWrapper
    nodejs
    pnpm
    pnpmConfigHook
    writableTmpDirAsHomeHook
  ]
  ++ lib.optional stdenv.hostPlatform.isLinux autoPatchelfHook;

  buildInputs = lib.optional stdenv.hostPlatform.isLinux libsecret;

  # The npm ast-grep binary is not linked for the build sandbox.
  env.AST_GREP_BIN = lib.getExe ast-grep;

  noAuditTmpdir = true;
  SSL_CERT_FILE = "${cacert}/etc/ssl/certs/ca-bundle.crt";

  buildPhase = ''
    runHook preBuild
    pnpm build
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    app="$out/libexec/t3code-cli"
    mkdir -p "$out/bin" "$app/node_modules/@napi-rs"
    cp -r packages/cli/dist packages/cli/package.json "$app/"
    # dist bundles every other dependency; these load at runtime.
    cp -rL packages/cli/node_modules/undici "$app/node_modules/"
    cp -rL packages/cli/node_modules/@napi-rs/keyring "$app/node_modules/@napi-rs/"
    for binding in node_modules/.pnpm/@napi-rs+keyring-*/node_modules/@napi-rs/keyring-*; do
      cp -rL "$binding" "$app/node_modules/@napi-rs/"
    done
    makeWrapper ${lib.getExe nodejs} "$out/bin/t3cli" \
      --add-flags "$app/dist/bin.js"
    installShellCompletion --cmd t3cli \
      --bash <($out/bin/t3cli --completions bash) \
      --fish <($out/bin/t3cli --completions fish) \
      --zsh <($out/bin/t3cli --completions zsh)

    runHook postInstall
  '';

  meta = {
    description = "Non-interactive CLI for T3 Code";
    homepage = "https://github.com/tarik02-org/t3code-tools";
    license = lib.licenses.mit;
    mainProgram = "t3cli";
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
      "aarch64-darwin"
    ];
  };
})
