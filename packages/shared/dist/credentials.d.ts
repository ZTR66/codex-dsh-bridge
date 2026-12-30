export declare const CODEX_BINDING_KEY_FILE = "codex-binding-key";
export declare const DSH_HOST_KEY_FILE = "dsh-host-key";
type PrivatePath = {
    path: string;
    directory?: boolean;
    ownerOnly?: boolean;
};
/** Verify the install-created directory and files without reading or logging any credential. */
export declare function assertPrivateLocalPaths(entries: PrivatePath[]): void;
export declare function isRandomKey(value: unknown): value is string;
/** The caller verifies the path's privacy first. A single LF or CRLF is allowed. */
export declare function readLocalKey(path: string): string;
export declare function secureStringEqual(a: string, b: string): boolean;
/** Domain separation keeps a server/challenge proof from being usable as a client proof or an identity. */
export declare function bridgeProof(key: string, context: "challenge" | "register" | "binding" | "bound", ...fields: (string | null)[]): string;
export {};
