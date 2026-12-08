// Windows helper discovery and connector env forwarding checks. Run with --experimental-strip-types.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { connectorHelperEnv, handsHowTo, helperSearchPaths } from "../src/computer.ts";

test("Windows helper discovery covers PATH, sibling compiled paths, LOCALAPPDATA, and USERPROFILE", () => {
	const paths = helperSearchPaths({
		platform: "win32",
		compiled: false,
		execPath: "/app/bin/local-studio-browser.exe",
		home: "/Users/test",
		onPath: "/path/local-studio-computer.exe",
		env: {
			LOCALAPPDATA: "/Users/test/AppData/Local",
			USERPROFILE: "/Users/test",
		},
	});
	assert.equal(paths[0], "/path/local-studio-computer.exe");
	assert.ok(paths.includes(join("/app/bin", "local-studio-computer.exe")));
	assert.ok(paths.includes(join("/Users/test/AppData/Local", "local-studio", "bin", "local-studio-computer.exe")));
	assert.ok(paths.includes(join("/Users/test/AppData/Local", "local-studio-browser", "bin", "local-studio-computer.exe")));
	assert.ok(paths.includes(join("/Users/test", ".local", "bin", "local-studio-computer.exe")));

	const compiledPaths = helperSearchPaths({
		platform: "win32",
		compiled: true,
		execPath: "/bundle/local-studio-browser.exe",
		env: { LOCALAPPDATA: "/Users/test/AppData/Local" },
	});
	assert.deepEqual(compiledPaths, [
		join("/bundle", "local-studio-computer.exe"),
		join("/bundle", "bin", "local-studio-computer.exe"),
		join("/bundle", "local-studio-computer"),
		join("/bundle", "bin", "local-studio-computer"),
	]);
});

test("connectorHelperEnv forwards Windows runtime vars and blocks arbitrary service env vars", () => {
	const env = connectorHelperEnv({
		PATH: "C:\\Windows\\System32",
		SYSTEMROOT: "C:\\Windows",
		WINDIR: "C:\\Windows",
		LOCALAPPDATA: "C:\\Users\\t\\AppData\\Local",
		APPDATA: "C:\\Users\\t\\AppData\\Roaming",
		USERPROFILE: "C:\\Users\\t",
		TEMP: "C:\\Temp",
		TMP: "C:\\Temp",
		SECRET_SERVICE_KEY: "do-not-leak",
	});
	assert.equal(env.SYSTEMROOT, "C:\\Windows");
	assert.equal(env.WINDIR, "C:\\Windows");
	assert.equal(env.LOCALAPPDATA, "C:\\Users\\t\\AppData\\Local");
	assert.equal(env.APPDATA, "C:\\Users\\t\\AppData\\Roaming");
	assert.equal(env.USERPROFILE, "C:\\Users\\t");
	assert.equal(env.TEMP, "C:\\Temp");
	assert.equal(env.TMP, "C:\\Temp");
	assert.equal(env.SECRET_SERVICE_KEY, undefined);
	assert.match(handsHowTo("win32"), /hands\/windows/);
});
