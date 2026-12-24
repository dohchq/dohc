// The iPhone's share extension and Home Screen widget (targets/share, targets/widget), and the app group the extension
// leaves shares in. They need bundle IDs, an app group and profiles from the Apple Developer account, so they are in a
// build only when DOHC_SHARE_EXTENSION=1 is set as the project is generated. Without it this plugin changes nothing,
// and modules/shared-folder finds no app group and reports itself unavailable.
const fs = require("fs");
const path = require("path");
const {
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withXcodeProject,
} = require("expo/config-plugins");

const APP = "app.dohc.mobile";
const GROUP = `group.${APP}`;
const GROUPS = { "com.apple.security.application-groups": [GROUP] };
const BUNDLE = {
  CFBundleName: "$(PRODUCT_NAME)",
  CFBundleDisplayName: "dohc",
  CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
  CFBundleExecutable: "$(EXECUTABLE_NAME)",
  CFBundlePackageType: "$(PRODUCT_BUNDLE_PACKAGE_TYPE)",
  CFBundleInfoDictionaryVersion: "6.0",
  CFBundleShortVersionString: "$(MARKETING_VERSION)",
  CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
};
const TARGETS = [
  {
    name: "dohcShare",
    bundleId: `${APP}.share`,
    sources: [
      "targets/share/ShareViewController.swift",
      "modules/shared-folder/ios/SharedFolder.swift",
    ],
    entitlements: GROUPS,
    info: {
      ...BUNDLE,
      DohcShareGroup: GROUP,
      NSExtension: {
        NSExtensionPointIdentifier: "com.apple.share-services",
        NSExtensionPrincipalClass: "ShareViewController",
        NSExtensionAttributes: {
          NSExtensionActivationRule: {
            NSExtensionActivationSupportsText: true,
            NSExtensionActivationSupportsWebURLWithMaxCount: 1,
          },
        },
      },
    },
  },
  {
    name: "dohcWidget",
    bundleId: `${APP}.widget`,
    sources: ["targets/widget/CaptureWidget.swift"],
    entitlements: {},
    info: {
      ...BUNDLE,
      NSExtension: { NSExtensionPointIdentifier: "com.apple.widgetkit-extension" },
    },
  },
];

const quoted = (value) => `"${value}"`;

module.exports = function shareExtension(config) {
  if (process.env.DOHC_SHARE_EXTENSION !== "1") return config;
  // Expo's own plist writer, found from Expo, since this app doesn't depend on it.
  const expo = require.resolve("@expo/config-plugins", { paths: [require.resolve("expo")] });
  const plist = require(require.resolve("@expo/plist", { paths: [expo] })).default;
  // EAS makes each extension's profile from this list.
  config.extra = {
    ...config.extra,
    eas: {
      ...config.extra?.eas,
      build: {
        experimental: {
          ios: {
            appExtensions: TARGETS.map(({ name, bundleId, entitlements }) => ({
              targetName: name,
              bundleIdentifier: bundleId,
              entitlements,
            })),
          },
        },
      },
    },
  };
  config = withEntitlementsPlist(config, (mod) => {
    Object.assign(mod.modResults, GROUPS);
    return mod;
  });
  config = withInfoPlist(config, (mod) => {
    mod.modResults.DohcShareGroup = GROUP;
    return mod;
  });
  config = withDangerousMod(config, [
    "ios",
    (mod) => {
      const { projectRoot, platformProjectRoot } = mod.modRequest;
      for (const { name, sources, entitlements, info } of TARGETS) {
        const folder = path.join(platformProjectRoot, name);
        fs.mkdirSync(folder, { recursive: true });
        for (const source of sources)
          fs.copyFileSync(path.join(projectRoot, source), path.join(folder, path.basename(source)));
        fs.writeFileSync(path.join(folder, "Info.plist"), plist.build(info));
        fs.writeFileSync(path.join(folder, `${name}.entitlements`), plist.build(entitlements));
      }
      return mod;
    },
  ]);
  return withXcodeProject(config, (mod) => {
    const project = mod.modResults;
    // The xcode library adds a target's dependency only where these sections already exist.
    project.hash.project.objects.PBXTargetDependency ??= {};
    project.hash.project.objects.PBXContainerItemProxy ??= {};
    for (const { name, bundleId, sources } of TARGETS) {
      // A project generated over an earlier one has the target already, and still takes the settings below.
      if (!project.pbxTargetByName(quoted(name)) && !project.pbxTargetByName(name)) {
        const files = sources.map((source) => path.basename(source));
        const target = project.addTarget(name, "app_extension", name, bundleId);
        project.addBuildPhase([], "PBXSourcesBuildPhase", "Sources", target.uuid);
        project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", target.uuid);
        const group = project.addPbxGroup([], name, name);
        project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);
        for (const file of files) project.addSourceFile(file, { target: target.uuid }, group.uuid);
      }
      for (const entry of Object.values(project.pbxXCBuildConfigurationSection())) {
        // Xcode drops the quotes when it saves the project.
        const product = entry.buildSettings?.PRODUCT_NAME;
        if (product !== quoted(name) && product !== name) continue;
        Object.assign(entry.buildSettings, {
          PRODUCT_BUNDLE_IDENTIFIER: quoted(bundleId),
          INFOPLIST_FILE: quoted(`${name}/Info.plist`),
          CODE_SIGN_ENTITLEMENTS: quoted(`${name}/${name}.entitlements`),
          CODE_SIGN_STYLE: "Automatic",
          MARKETING_VERSION: quoted(config.ios?.version ?? config.version),
          CURRENT_PROJECT_VERSION: config.ios?.buildNumber ?? "1",
          IPHONEOS_DEPLOYMENT_TARGET: "16.4",
          SWIFT_VERSION: "5.0",
          TARGETED_DEVICE_FAMILY: quoted("1,2"),
          APPLICATION_EXTENSION_API_ONLY: "YES",
          SKIP_INSTALL: "YES",
          GENERATE_INFOPLIST_FILE: "NO",
        });
      }
    }
    return mod;
  });
};
