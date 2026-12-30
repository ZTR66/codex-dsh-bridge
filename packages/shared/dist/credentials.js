import { execFileSync } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BridgeError } from "./index.js";
export const CODEX_BINDING_KEY_FILE = "codex-binding-key";
export const DSH_HOST_KEY_FILE = "dsh-host-key";
/** Verify the install-created directory and files without reading or logging any credential. */
export function assertPrivateLocalPaths(entries) {
    try {
        for (const entry of entries) {
            const st = lstatSync(entry.path);
            if (entry.directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)
                throw new Error();
            if (process.platform !== "win32" && (st.uid !== process.getuid?.() || (st.mode & (entry.directory || entry.ownerOnly ? 0o077 : 0o022))))
                throw new Error();
        }
        if (process.platform === "win32") {
            const windows = process.env.SystemRoot || "C:\\Windows";
            const command = [
                "$ErrorActionPreference = 'Stop'",
                "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
                "foreach ($encoded in $env:CODEX_DSH_ACL_PATHS.Split(',')) {",
                "  $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))",
                "  $attrs = [IO.File]::GetAttributes($p)",
                "  if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 1 }",
                "  if ($attrs -band [IO.FileAttributes]::Directory) { $acl = [IO.Directory]::GetAccessControl($p) }",
                "  else { $acl = [IO.File]::GetAccessControl($p) }",
                "  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { exit 1 }",
                "  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))",
                "  if ($rules.Count -eq 0) { exit 1 }",
                "  foreach ($rule in $rules) { if ($rule.IdentityReference.Value -ne $sid -or $rule.AccessControlType -ne 'Allow') { exit 1 } }",
                "}",
            ].join("\n");
            execFileSync(join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { timeout: 10_000, windowsHide: true, stdio: "ignore", env: { ...process.env, CODEX_DSH_ACL_PATHS: entries.map((e) => Buffer.from(e.path).toString("base64")).join(",") } });
        }
    }
    catch {
        throw new BridgeError("BRIDGE_PRIVATE_DATA_REQUIRED", "Bridge data and credentials must be installed, owned by the current OS user, unlinked and private");
    }
}
export function isRandomKey(value) {
    return typeof value === "string" && value.length === 43 && /^[A-Za-z0-9_-]+$/.test(value)
        && Buffer.from(value, "base64url").toString("base64url") === value;
}
/** The caller verifies the path's privacy first. A single LF or CRLF is allowed. */
export function readLocalKey(path) {
    let key;
    try {
        key = readFileSync(path, "utf8").replace(/\r?\n$/, "");
    }
    catch {
        throw new BridgeError("BRIDGE_KEY_REQUIRED", "Required private bridge key is not readable; run the bridge installer");
    }
    if (!isRandomKey(key))
        throw new BridgeError("BRIDGE_KEY_INVALID", "Private bridge key must contain a canonical 32-byte base64url value");
    return key;
}
export function secureStringEqual(a, b) {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}
/** Domain separation keeps a server/challenge proof from being usable as a client proof or an identity. */
export function bridgeProof(key, context, ...fields) {
    return createHmac("sha256", Buffer.from(key, "base64url"))
        .update(JSON.stringify(["codex-dsh-bridge-auth-v2", context, ...fields])).digest("base64url");
}
//# sourceMappingURL=credentials.js.map