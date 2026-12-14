import { readFileSync, writeFileSync } from "node:fs";

const path = "D:/vibe_coding/wallflow/reactnative/package.json";
const pkg = JSON.parse(readFileSync(path, "utf8"));

pkg.dependencies = {
  ...pkg.dependencies,
  "@react-native-async-storage/async-storage": "^2.2.0",
  "@react-navigation/bottom-tabs": "^7.4.7",
  "@react-navigation/native": "^7.1.17",
  "@react-navigation/native-stack": "^7.3.26",
  "react-native-gesture-handler": "^2.28.0",
  "react-native-image-picker": "^8.2.1",
  "react-native-reanimated": "^4.1.0",
  "react-native-screens": "^4.16.0",
  "react-native-view-shot": "^4.0.3",
  "react-native-worklets": "^0.5.0",
  zustand: "^5.0.8",
};

pkg.scripts = {
  ...pkg.scripts,
  tsc: "tsc --noEmit",
};

writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
console.log("dependencies patched:", Object.keys(pkg.dependencies).length);
