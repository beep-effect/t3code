const fs = require("node:fs");
const path = require("node:path");
const {
  AndroidConfig,
  withAndroidManifest,
  withDangerousMod,
  withStringsXml,
} = require("expo/config-plugins");

const REMOTE_ACTION = "com.samsung.android.support.REMOTE_ACTION";

// Samsung sends the chord to the app in front as key events, so T3KeyboardCommandsModule.kt must
// map every trigger key listed here.
const ACTIONS = [
  { id: "talk", label: "Talk and send", gesture: "click", key: "S" },
  { id: "settle", label: "Settle or stop", gesture: "double_click", key: "D" },
  { id: "previous_thread", label: "Previous thread", gesture: "swipe_left", key: "DPAD_LEFT" },
  { id: "next_thread", label: "Next thread", gesture: "swipe_right", key: "DPAD_RIGHT" },
  { id: "previous_project", label: "Previous project", gesture: "swipe_up", key: "DPAD_UP" },
  { id: "next_project", label: "Next project", gesture: "swipe_down", key: "DPAD_DOWN" },
  { id: "new_thread", label: "New thread", gesture: "circle_cw", key: "N" },
  { id: "new_thread_ccw", label: "New thread", gesture: "circle_ccw", key: "N" },
];

const REMOTE_ACTIONS = `<?xml version="1.0" encoding="utf-8"?>
<remote-actions version="1.2">
${ACTIONS.map(
  ({ id, gesture, key }, index) =>
    `  <action id="${id}" label="@string/pen_${id}" priority="${index + 1}" trigger_key="CTRL_LEFT+ALT_LEFT+${key}">
    <preference name="gesture" value="${gesture}" />
  </action>`,
).join("\n")}
</remote-actions>
`;

function withRemoteActionManifest(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(nextConfig.modResults);

    activity["intent-filter"] ??= [];
    const registered = activity["intent-filter"].some((filter) =>
      filter.action?.some((action) => action.$["android:name"] === REMOTE_ACTION),
    );
    if (!registered) {
      activity["intent-filter"].push({ action: [{ $: { "android:name": REMOTE_ACTION } }] });
    }

    activity["meta-data"] = [
      ...(activity["meta-data"] ?? []).filter((item) => item.$["android:name"] !== REMOTE_ACTION),
      { $: { "android:name": REMOTE_ACTION, "android:resource": "@xml/remote_actions" } },
    ];

    return nextConfig;
  });
}

function withRemoteActionStrings(config) {
  return withStringsXml(config, (nextConfig) => {
    nextConfig.modResults = AndroidConfig.Strings.setStringItem(
      ACTIONS.map(({ id, label }) => ({
        $: { name: `pen_${id}`, translatable: "false" },
        _: label,
      })),
      nextConfig.modResults,
    );
    return nextConfig;
  });
}

function withRemoteActionResource(config) {
  return withDangerousMod(config, [
    "android",
    async (nextConfig) => {
      const xmlDir = path.join(
        nextConfig.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml",
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "remote_actions.xml"), REMOTE_ACTIONS);
      return nextConfig;
    },
  ]);
}

module.exports = function withAndroidSPenRemoteActions(config) {
  return withRemoteActionResource(withRemoteActionStrings(withRemoteActionManifest(config)));
};
