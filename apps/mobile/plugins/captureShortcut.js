// A long press on the app icon offers capture: a static shortcut, which needs no app extension and no provisioning.
// Both platforms hand it to modules/capture-shortcut, which opens dohc://capture (app/capture.tsx).
const fs = require("fs");
const path = require("path");
const {
  AndroidConfig,
  withAndroidManifest,
  withDangerousMod,
  withInfoPlist,
  withStringsXml,
} = require("expo/config-plugins");

const TITLE = "Add to Incoming";

// Lucide's square-pen, 24 dp in the middle of the launcher's 48 dp icon, clear of its round mask.
const icon = `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="48dp" android:height="48dp" android:viewportWidth="48" android:viewportHeight="48">
  <group android:translateX="12" android:translateY="12">
  <path android:strokeColor="@color/colorPrimary" android:strokeWidth="2" android:strokeLineCap="round"
      android:strokeLineJoin="round" android:fillColor="#00000000"
      android:pathData="M12,3H5a2,2 0 0,0 -2,2v14a2,2 0 0,0 2,2h14a2,2 0 0,0 2,-2v-7" />
  <path android:strokeColor="@color/colorPrimary" android:strokeWidth="2" android:strokeLineCap="round"
      android:strokeLineJoin="round" android:fillColor="#00000000"
      android:pathData="M18.375,2.625a1,1 0 0,1 3,3l-9.013,9.014a2,2 0 0,1 -0.853,0.505l-2.873,0.84a0.5,0.5 0 0,1 -0.62,-0.62l0.84,-2.873a2,2 0 0,1 0.506,-0.852z" />
  </group>
</vector>
`;

const shortcuts = (
  androidPackage,
) => `<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">
  <shortcut android:shortcutId="capture" android:enabled="true" android:icon="@drawable/shortcut_capture"
      android:shortcutShortLabel="@string/shortcut_capture">
    <intent android:action="android.intent.action.VIEW" android:targetPackage="${androidPackage}"
        android:targetClass="app.dohc.captureshortcut.CaptureShortcutActivity" />
  </shortcut>
</shortcuts>
`;

module.exports = function captureShortcut(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults.UIApplicationShortcutItems = [
      {
        UIApplicationShortcutItemType: "app.dohc.mobile.capture",
        UIApplicationShortcutItemTitle: TITLE,
        UIApplicationShortcutItemIconSymbolName: "square.and.pencil",
      },
    ];
    return mod;
  });
  config = withStringsXml(config, (mod) => {
    mod.modResults = AndroidConfig.Strings.setStringItem(
      [{ $: { name: "shortcut_capture", translatable: "false" }, _: TITLE }],
      mod.modResults,
    );
    return mod;
  });
  config = withAndroidManifest(config, (mod) => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
    const name = "android.app.shortcuts";
    activity["meta-data"] = [
      ...(activity["meta-data"] ?? []).filter((item) => item.$["android:name"] !== name),
      { $: { "android:name": name, "android:resource": "@xml/shortcuts" } },
    ];
    return mod;
  });
  return withDangerousMod(config, [
    "android",
    (mod) => {
      const res = path.join(mod.modRequest.platformProjectRoot, "app/src/main/res");
      for (const [file, contents] of [
        ["xml/shortcuts.xml", shortcuts(config.android.package)],
        ["drawable/shortcut_capture.xml", icon],
      ]) {
        fs.mkdirSync(path.dirname(path.join(res, file)), { recursive: true });
        fs.writeFileSync(path.join(res, file), contents);
      }
      return mod;
    },
  ]);
};
