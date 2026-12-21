// Windows installer (and a macOS build for testing). Run through scripts/build-pos-desktop.sh.
const staging = "../../dist-packages/desktop/staging";
const { POS_VERSION } = process.env;

module.exports = {
  appId: "com.gusto.pos",
  productName: "Gusto POS",
  ...(POS_VERSION ? { extraMetadata: { version: POS_VERSION } } : {}),
  directories: { output: "../../dist-packages/desktop/out", buildResources: "installer" },
  files: ["dist/*.cjs", "ui/**", "package.json"],
  // Nothing native in the app itself: the POS server has its own runtime
  npmRebuild: false,
  publish: null,
  // NSIS 3.12; the default 3.0.4 cannot run on Apple Silicon without Rosetta
  toolsets: { nsis: "1.2.1" },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    extraResources: [{ from: `${staging}/win32-x64`, to: "." }],
  },
  nsis: {
    oneClick: true,
    // Needed to let Captain phones through the Windows firewall
    perMachine: true,
    createDesktopShortcut: "always",
    include: "installer/installer.nsh",
    artifactName: "gusto-pos-setup-${version}.${ext}",
  },
  mac: {
    target: "dir",
    identity: null,
    extraResources: [{ from: `${staging}/darwin-\${arch}`, to: "." }],
  },
};
