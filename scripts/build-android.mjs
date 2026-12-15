// SPDX-License-Identifier: GPL-3.0-or-later

// Local Android release build, signed with the EAS keystore (no EAS Build).
// Automates docs/build-local-android.md:
//
//   pnpm build:android                          # AAB for Google Play
//   pnpm build:android --apk --device <serial>  # APK installed on a device
//
// Steps: check the prerequisites, `expo prebuild` with PORECATU_LOCAL_SIGNING=1,
// check the signing block landed in build.gradle, recreate android/local.properties
// (prebuild deletes it), run Gradle, and check the AAB is signed by the keystore
// and not by the debug key.
//
// It does not bump `android.versionCode` in app.config.ts: Play refuses a code it
// already has, so raise it by hand before running. Secrets are read from
// ~/.gradle/gradle.properties and never printed or passed on a command line.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const ANDROID_DIR = join(ROOT, "android");
const AAB = join(ANDROID_DIR, "app", "build", "outputs", "bundle", "release", "app-release.aab");
const SIGNING_MARKER = "porecatu-local-release-signing";
const SIGNING_MARKER_COUNT = 4;
const REQUIRED_PROPS = [
  "PORECATU_KEYSTORE_FILE",
  "PORECATU_KEYSTORE_PASSWORD",
  "PORECATU_KEY_ALIAS",
  "PORECATU_KEY_PASSWORD",
];
const IS_WINDOWS = process.platform === "win32";

function fail(message) {
  process.stderr.write(`\nbuild-android: ${message}\n`);
  process.exit(1);
}

function step(message) {
  process.stdout.write(`\n==> ${message}\n`);
}

function parseArgs(argv) {
  const options = { apk: false, device: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apk") {
      options.apk = true;
    } else if (arg === "--device") {
      options.device = argv[(i += 1)] ?? "";
    } else {
      fail(`unknown argument "${arg}". Usage: build-android.mjs [--apk --device <serial>]`);
    }
  }
  if (options.apk && !/^[\w.:-]+$/.test(options.device ?? "")) {
    fail("--apk needs --device <serial> (see `adb devices`).");
  }
  if (!options.apk && options.device !== null) {
    fail("--device only makes sense with --apk.");
  }
  return options;
}

/** Reads `key=value` lines of a Java properties file (no continuation lines). */
function readProperties(file) {
  const properties = new Map();
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*([^#!\s=:][^=:]*?)\s*[=:]\s*(.*)$/.exec(line);
    if (match) {
      properties.set(match[1], match[2]);
    }
  }
  return properties;
}

function androidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Android", "Sdk"),
    join(homedir(), "Android", "Sdk"),
    join(homedir(), "Library", "Android", "sdk"),
  ];
  return candidates.find((dir) => dir && existsSync(dir)) ?? null;
}

/** The newest installed cmake 4.x: Gradle's default 3.22.1 fails on long paths. */
function cmakeDir(sdk) {
  const root = join(sdk, "cmake");
  const versions = existsSync(root)
    ? readdirSync(root).filter((name) => /^4\./.test(name))
    : [];
  versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const newest = versions.at(-1);
  return newest ? join(root, newest) : null;
}

function keytoolBinary() {
  const exe = IS_WINDOWS ? "keytool.exe" : "keytool";
  const homes = [
    process.env.JAVA_HOME,
    IS_WINDOWS ? "C:\\Program Files\\Android\\Android Studio\\jbr" : null,
  ];
  for (const home of homes) {
    if (home && existsSync(join(home, "bin", exe))) {
      return join(home, "bin", exe);
    }
  }
  return "keytool";
}

/** Runs a command with inherited output; `shell` is needed for .bat/.cmd on Windows. */
function run(command, args, { cwd = ROOT, env = {} } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: "inherit",
    shell: IS_WINDOWS,
  });
  if (result.status !== 0) {
    fail(`"${command} ${args.join(" ")}" failed (status ${result.status ?? result.signal}).`);
  }
}

/** SHA-256 line of a keytool listing/printcert output. */
function sha256Of(keytoolOutput) {
  return /SHA-?256:\s*([0-9A-F:]{95})/i.exec(keytoolOutput)?.[1].toUpperCase() ?? null;
}

function keytool(args, env = {}) {
  const result = spawnSync(
    keytoolBinary(),
    ["-J-Duser.language=en", "-J-Duser.country=US", ...args],
    { env: { ...process.env, ...env }, encoding: "utf8" },
  );
  if (result.status !== 0) {
    fail(`keytool failed: ${(result.stderr || result.stdout || result.error?.message || "").trim()}`);
  }
  return result.stdout;
}

function checkPrerequisites() {
  step("Checking prerequisites");
  const gradleProperties = join(homedir(), ".gradle", "gradle.properties");
  if (!existsSync(gradleProperties)) {
    fail(`${gradleProperties} not found: it holds the PORECATU_* signing properties.`);
  }
  const properties = readProperties(gradleProperties);
  const missing = REQUIRED_PROPS.filter((name) => !properties.get(name));
  if (missing.length > 0) {
    fail(`missing in ${gradleProperties}: ${missing.join(", ")}.`);
  }
  const keystore = properties.get("PORECATU_KEYSTORE_FILE");
  if (!existsSync(keystore)) {
    fail(`keystore not found at PORECATU_KEYSTORE_FILE (${keystore}).`);
  }
  const sdk = androidSdk();
  if (!sdk) {
    fail("Android SDK not found: set ANDROID_HOME.");
  }
  const cmake = cmakeDir(sdk);
  if (!cmake) {
    fail(`no cmake 4.x under ${join(sdk, "cmake")}: install it in SDK Manager > SDK Tools > CMake.`);
  }
  const config = readFileSync(join(ROOT, "app.config.ts"), "utf8");
  const versionCode = /versionCode:\s*(\d+)/.exec(config)?.[1] ?? "?";
  process.stdout.write(`keystore: ${keystore}\n`);
  process.stdout.write(`cmake:    ${cmake}\n`);
  process.stdout.write(`android.versionCode: ${versionCode} (Play refuses a code it already has)\n`);
  return { properties, keystore, cmake };
}

function prebuild() {
  step("expo prebuild (PORECATU_LOCAL_SIGNING=1)");
  run("pnpm", ["exec", "expo", "prebuild", "--platform", "android", "--no-install"], {
    env: { PORECATU_LOCAL_SIGNING: "1" },
  });
  const gradle = readFileSync(join(ANDROID_DIR, "app", "build.gradle"), "utf8");
  const found = gradle.split(SIGNING_MARKER).length - 1;
  if (found !== SIGNING_MARKER_COUNT) {
    fail(
      `build.gradle has ${found} "${SIGNING_MARKER}" markers, expected ${SIGNING_MARKER_COUNT}: ` +
        "the release would be signed with the debug key.",
    );
  }
}

function build(options, cmake) {
  step("Recreating android/local.properties (prebuild deletes it)");
  writeFileSync(join(ANDROID_DIR, "local.properties"), `cmake.dir=${cmake.replaceAll("\\", "/")}\n`);

  const env = { CMAKE_POLICY_VERSION_MINIMUM: "3.5", NODE_ENV: "production" };
  if (options.apk) {
    step(`Building and installing the release APK on ${options.device}`);
    run("pnpm", ["exec", "expo", "run:android", "--variant", "release", "--device", options.device, "--no-bundler"], { env });
    return;
  }
  step("Gradle bundleRelease (the first full build takes about 35 minutes)");
  run(IS_WINDOWS ? "gradlew.bat" : "./gradlew", ["bundleRelease", "--no-daemon"], {
    cwd: ANDROID_DIR,
    env,
  });
}

function verifySignature({ properties, keystore }) {
  step("Checking the AAB is signed with the keystore");
  if (!existsSync(AAB)) {
    fail(`${AAB} was not produced.`);
  }
  // The password goes through the environment, not the command line.
  const expected = sha256Of(
    keytool(
      ["-list", "-v", "-keystore", keystore, "-alias", properties.get("PORECATU_KEY_ALIAS"), "-storepass:env", "PORECATU_KEYSTORE_PASSWORD"],
      { PORECATU_KEYSTORE_PASSWORD: properties.get("PORECATU_KEYSTORE_PASSWORD") },
    ),
  );
  const actual = sha256Of(keytool(["-printcert", "-jarfile", AAB]));
  if (!expected || !actual) {
    fail("could not read a SHA-256 from keytool.");
  }
  if (expected !== actual) {
    fail(`the AAB certificate (${actual}) is not the keystore's (${expected}): signed with the debug key?`);
  }
  process.stdout.write(`SHA-256 matches the keystore: ${actual}\n`);
}

const options = parseArgs(process.argv.slice(2));
const prerequisites = checkPrerequisites();
prebuild();
build(options, prerequisites.cmake);
if (!options.apk) {
  verifySignature(prerequisites);
  process.stdout.write(`\nDone: ${AAB}\n`);
}
