export interface EnvironmentProfile { name: string; profileHash: string; workspaceRoot: string; readOnly: boolean; allowedHosts: readonly string[]; allowedSchemes: readonly string[]; allowPrivateNetwork: boolean; allowedCommands: readonly string[]; allowedEnv: readonly string[]; allowedSecretEnv: readonly string[]; unsafeUnisolatedShell: boolean; timeoutMs: number; maxOutputBytes: number; maxFileBytes: number; maxRedirects: number }
export type EnvironmentProfileOptions = Partial<Omit<EnvironmentProfile, 'profileHash'>> & Pick<EnvironmentProfile, 'workspaceRoot'>;
export declare function createEnvironmentProfile(options: EnvironmentProfileOptions): Readonly<EnvironmentProfile>;
export declare function validateEgressUrl(value: string | URL, profile: EnvironmentProfile): URL;
