import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgentProfiles,
  getAgentRegistrationStatus,
  installAllAgents,
  MANAGED_INSTRUCTION_BLOCK,
  resolveMcpLauncherCommand,
  uninstallAllAgents,
} from "../src/agent-installer.js";

function withTmp(label: string, fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), `gf-matrix-${label}-`));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const platforms: NodeJS.Platform[] = ["win32", "darwin", "linux"];
  let totalPairs = 0;

  for (const plat of platforms) {
    withTmp(`${plat}-spaced path`, (root) => {
      const home = join(root, "home user");
      const appData = plat === "win32" ? join(home, "AppData", "Roaming") : plat === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config");
      const localAppData = plat === "win32" ? join(home, "AppData", "Local") : plat === "darwin" ? join(home, "Library", "Application Support") : join(home, ".local", "share");
      const dshHome = join(home, ".dsh");
      mkdirSync(home, { recursive: true });

      const profiles = buildAgentProfiles({ homeDir: home, appDataDir: appData, localAppDataDir: localAppData, dshHome, platform: plat });
      assert.ok(profiles.length >= 20, `expected >=20 agent profiles on ${plat}, got ${profiles.length}`);

      // Verify platform-specific path routing
      const claudeDesktop = profiles.find((p) => p.id === "claude-desktop");
      assert.ok(claudeDesktop, "claude-desktop profile must exist");
      if (plat === "darwin") {
        assert.ok(claudeDesktop!.mcpTargets[0]!.configPath.includes("Application Support"), `darwin claude-desktop path: ${claudeDesktop!.mcpTargets[0]!.configPath}`);
      }
      const vscode = profiles.find((p) => p.id === "vscode");
      assert.ok(vscode, "vscode profile must exist");
      if (plat === "win32") {
        assert.ok(vscode!.mcpTargets[0]!.configPath.includes("AppData"), `win32 vscode path: ${vscode!.mcpTargets[0]!.configPath}`);
      } else {
        assert.ok(vscode!.mcpTargets[0]!.configPath.includes(".config"), `${plat} vscode path: ${vscode!.mcpTargets[0]!.configPath}`);
      }

      // Create marker dirs so ALL profiles are detected simultaneously in the sandbox
      for (const p of profiles) {
        if (p.markerPaths[0]) mkdirSync(p.markerPaths[0], { recursive: true });
        totalPairs += 1;
      }

      // Seed a UTF-8 BOM + user third-party server entry in cursor/mcp.json to verify preservation
      const cursorMcp = join(home, ".cursor", "mcp.json");
      mkdirSync(join(home, ".cursor"), { recursive: true });
      writeFileSync(cursorMcp, "\uFEFF" + JSON.stringify({ mcpServers: { "other-tool": { command: "echo", args: ["keep"] } } }, null, 2) + "\n", "utf8");

      // Seed a corrupt JSON file in amazon-q to verify safe backup + non-destructive refusal (no silent wipe)
      const firstInstall = installAllAgents({ homeDir: home, appDataDir: appData, localAppDataDir: localAppData, dshHome, platform: plat });
      assert.equal(firstInstall.detectedAgents.length, profiles.length, `all ${profiles.length} agents should be detected on ${plat}`);
      const errors = firstInstall.results.filter((r) => r.status === "error");
      assert.equal(errors.length, 0, `unexpected install errors on ${plat}: ${JSON.stringify(errors)}`);

      // Preserve third-party MCP entry
      const afterCursor = JSON.parse(readFileSync(cursorMcp, "utf8").replace(/^\uFEFF/, ""));
      assert.ok(afterCursor.mcpServers["other-tool"], `other-tool wiped on ${plat}`);
      assert.ok(afterCursor.mcpServers["graphflow"], `graphflow missing on ${plat}`);

      // Idempotency: 2nd install must report 0 new "installed" and 0 errors
      const secondInstall = installAllAgents({ homeDir: home, appDataDir: appData, localAppDataDir: localAppData, dshHome, platform: plat });
      const secondErrors = secondInstall.results.filter((r) => r.status === "error");
      assert.equal(secondErrors.length, 0, `second install errors on ${plat}: ${JSON.stringify(secondErrors)}`);
      const newlyInstalled = secondInstall.results.filter((r) => r.status === "installed");
      assert.equal(newlyInstalled.length, 0, `second install should be idempotent on ${plat}, got: ${JSON.stringify(newlyInstalled)}`);

      // Registration status across all agents
      const statuses = getAgentRegistrationStatus({ homeDir: home, appDataDir: appData, localAppDataDir: localAppData, dshHome, platform: plat });
      for (const st of statuses) {
        assert.equal(st.mcp, true, `status mcp=false for ${st.id} on ${plat}`);
      }

      // Clean uninstall preserves third-party entry
      const un = uninstallAllAgents({ homeDir: home, appDataDir: appData, localAppDataDir: localAppData, dshHome, platform: plat, all: true });
      const unErrors = un.filter((r) => r.status === "error");
      assert.equal(unErrors.length, 0, `uninstall errors on ${plat}: ${JSON.stringify(unErrors)}`);
      const afterUnCursor = JSON.parse(readFileSync(cursorMcp, "utf8").replace(/^\uFEFF/, ""));
      assert.ok(afterUnCursor.mcpServers["other-tool"], `uninstall wiped other-tool on ${plat}`);
      assert.equal(afterUnCursor.mcpServers["graphflow"], undefined, `uninstall left graphflow behind on ${plat}`);
    });
  }

  // Corrupt JSON safety check: installer refuses to wipe invalid user JSON and writes .graphflow-bak
  withTmp("corrupt-json", (home) => {
    const cursorDir = join(home, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    const badPath = join(cursorDir, "mcp.json");
    writeFileSync(badPath, "{ broken json !!!", "utf8");
    const res = installAllAgents({ homeDir: home, agentIds: ["cursor"] });
    const errItem = res.results.find((r) => r.category === "mcp" && r.status === "error");
    assert.ok(errItem, "must report error on corrupt mcp.json rather than silently overwriting");
    assert.equal(readFileSync(badPath, "utf8"), "{ broken json !!!", "original corrupt file must remain untouched");
    assert.ok(existsSync(`${badPath}.graphflow-bak`), "backup .graphflow-bak must be created");
  });

  // Launcher resolution never points into ephemeral _npx cache
  const launcher = resolveMcpLauncherCommand();
  assert.ok(launcher.command && Array.isArray(launcher.args), "launcher must return command + args");
  if (launcher.args[0] && launcher.args[0].includes("mcp-server.js")) {
    assert.ok(!/[\\/]_npx[\\/]/.test(launcher.args[0]), `launcher must not pin ephemeral _npx path: ${launcher.args[0]}`);
  }
  assert.ok(Buffer.byteLength(MANAGED_INSTRUCTION_BLOCK, "utf8") <= 900, "MANAGED_INSTRUCTION_BLOCK must stay <= 900 B");

  console.log(`PASS multi-agent-platform-matrix: ${totalPairs} (agent x OS) combinations verified across win32/darwin/linux (spaced paths, BOM, idempotency, corrupt JSON backup, clean uninstall)`);
}

main();
