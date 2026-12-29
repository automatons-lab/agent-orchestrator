/**
 * Google Secret Manager token source (fork).
 *
 * `identities.<id>.tokenSecret` names a Secret Manager secret
 * (`projects/<project>/secrets/<name>[/versions/<version>]`). Before a command
 * that acts as an identity runs, `resolveIdentitySecrets` reads every secret
 * whose `tokenEnv` variable is unset and exports the value into the process
 * environment, so the rest of the code keeps reading tokens from `tokenEnv`
 * and child sessions keep receiving `GH_TOKEN` as before. Access to Google
 * comes from a service-account key where Google's own clients look for one
 * (`GOOGLE_APPLICATION_CREDENTIALS`, then gcloud's well-known file), else from
 * the GCE metadata server. A set variable always wins over the secret.
 */
import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { OrchestratorConfig } from "./types.js";

/** `projects/<project id or number>/secrets/<name>` with an optional `/versions/<version>`. */
export const GCP_SECRET_NAME_RE =
  /^projects\/[A-Za-z0-9][A-Za-z0-9._-]*\/secrets\/[A-Za-z0-9_-]+(?:\/versions\/[A-Za-z0-9_-]+)?$/;

export const GCE_METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const SECRET_MANAGER_BASE = "https://secretmanager.googleapis.com/v1";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const KEY_TOKEN_LIFETIME_S = 600;
const METADATA_TIMEOUT_MS = 5_000;
const SECRET_TIMEOUT_MS = 15_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SecretResolverDeps {
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  /** Override the metadata token endpoint (tests). Defaults honour `GCE_METADATA_HOST`. */
  metadataTokenUrl?: string;
}

/** "env" = the variable was already set; "secret-manager" = filled from the secret. */
export type IdentityTokenSource = "env" | "secret-manager";

export interface IdentitySecretResult {
  id: string;
  tokenEnv: string;
  tokenSecret: string;
  source: IdentityTokenSource;
}

/** Variables this process filled from Secret Manager (tokenEnv → secret name). */
const filledFromSecrets = new Map<string, string>();

/** Secret name a variable was filled from in this process, if any. Never the value. */
export function identityTokenSecretSource(tokenEnv: string): string | undefined {
  return filledFromSecrets.get(tokenEnv);
}

/** Test hook: forget which variables were filled from secrets. */
export function resetIdentitySecretRegistry(): void {
  filledFromSecrets.clear();
}

/** True when at least one identity declares `tokenSecret`. */
export function identitiesUsingSecrets(config: Pick<OrchestratorConfig, "identities">): boolean {
  return Object.values(config.identities ?? {}).some((entry) => entry.tokenSecret !== undefined);
}

export function metadataTokenUrl(env: NodeJS.ProcessEnv = process.env): string {
  const host = env["GCE_METADATA_HOST"];
  return host
    ? `http://${host}/computeMetadata/v1/instance/service-accounts/default/token`
    : GCE_METADATA_TOKEN_URL;
}

/** Access token of the VM's default service account, from the metadata server. */
export async function fetchGceAccessToken(deps: SecretResolverDeps = {}): Promise<string> {
  const fetchImpl = deps.fetch ?? fetch;
  const url = deps.metadataTokenUrl ?? metadataTokenUrl(deps.env);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `GCE metadata server unreachable at ${url} (${errorMessage(err)}); ` +
        "tokenSecret needs a service-account key file, named by GOOGLE_APPLICATION_CREDENTIALS or in " +
        "gcloud's application_default_credentials.json, or a GCE VM with a service account",
      { cause: err },
    );
  }
  if (!response.ok) {
    throw new Error(`GCE metadata server returned HTTP ${response.status} for the service-account token`);
  }
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== "string" || body.access_token.length === 0) {
    throw new Error("GCE metadata server returned no access_token");
  }
  return body.access_token;
}

export type GoogleAuthErrorCode = "credentials_unusable" | "key_refused" | "unavailable";

/** Signing in to Google with a service-account key failed. */
export class GoogleAuthError extends Error {
  constructor(
    readonly code: GoogleAuthErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GoogleAuthError";
  }
}

interface ServiceAccountKey {
  source: string;
  clientEmail: string;
  privateKey: string;
  keyId?: string;
}

function wellKnownCredentialsPath(env: NodeJS.ProcessEnv): string | undefined {
  const home = env["HOME"];
  return home ? join(home, ".config", "gcloud", "application_default_credentials.json") : undefined;
}

async function readServiceAccountKey(env: NodeJS.ProcessEnv): Promise<ServiceAccountKey | undefined> {
  const named = env["GOOGLE_APPLICATION_CREDENTIALS"];
  const path = named || wellKnownCredentialsPath(env);
  if (!path) return undefined;
  // Errors never repeat the variable: someone will put the key itself there.
  const source = named ? "the file named by GOOGLE_APPLICATION_CREDENTIALS" : path;

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
    if (!named && code === "ENOENT") return undefined;
    const hint = named ? "; the variable must hold the path of a key file" : "";
    // eslint-disable-next-line preserve-caught-error -- the cause's message repeats the path
    throw new GoogleAuthError("credentials_unusable", `Cannot read ${source} (${code})${hint}`);
  }
  const key = parseJsonObject(text);
  if (key === undefined) throw new GoogleAuthError("credentials_unusable", `Google credentials: ${source} is not valid JSON`);
  const { type, client_email: clientEmail, private_key: privateKey, private_key_id: keyId } = key;
  if (type !== "service_account" || typeof clientEmail !== "string" || typeof privateKey !== "string") {
    if (!named && type !== "service_account") return undefined;
    throw new GoogleAuthError("credentials_unusable", `Google credentials: ${source} holds no service-account key`);
  }
  return { source, clientEmail, privateKey, ...(typeof keyId === "string" ? { keyId } : {}) };
}

/** Undefined instead of the parser's error, which quotes the text: a private key here. */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function exchangeServiceAccountKey(key: ServiceAccountKey, deps: SecretResolverDeps): Promise<string> {
  const fetchImpl = deps.fetch ?? fetch;
  const now = Math.floor(Date.now() / 1000);
  const encode = (part: object): string => Buffer.from(JSON.stringify(part)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT", ...(key.keyId ? { kid: key.keyId } : {}) })}.${encode({
    iss: key.clientEmail,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: now,
    exp: now + KEY_TOKEN_LIFETIME_S,
  })}`;
  let signature: string;
  try {
    signature = createSign("RSA-SHA256").update(unsigned).sign(key.privateKey, "base64url");
  } catch (err) {
    throw new GoogleAuthError(
      "credentials_unusable",
      `Google credentials: ${key.source} holds a private key that cannot sign`,
      { cause: err },
    );
  }

  let response: Response;
  try {
    response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${signature}`,
      }),
      signal: AbortSignal.timeout(SECRET_TIMEOUT_MS),
    });
  } catch (err) {
    throw new GoogleAuthError("unavailable", "Google's token endpoint did not answer", { cause: err });
  }
  let body: Record<string, unknown> | undefined;
  try {
    body = parseJsonObject(await response.text());
  } catch (err) {
    throw new GoogleAuthError(
      "unavailable",
      `Google's token endpoint broke off its HTTP ${response.status} answer`,
      { cause: err },
    );
  }
  if (!response.ok) {
    throw body?.["error"] === "invalid_grant"
      ? new GoogleAuthError(
          "key_refused",
          "Google did not accept the service-account key: it was deleted or has expired, or this host's clock is wrong",
        )
      : new GoogleAuthError("unavailable", `Google's token endpoint returned HTTP ${response.status}`);
  }
  const token = body?.["access_token"];
  if (typeof token !== "string" || token.length === 0) {
    throw new GoogleAuthError("unavailable", "Google's token endpoint returned no access_token");
  }
  return token;
}

async function fetchGoogleAccessToken(deps: SecretResolverDeps): Promise<string> {
  const key = await readServiceAccountKey(deps.env ?? process.env);
  return key ? exchangeServiceAccountKey(key, deps) : fetchGceAccessToken(deps);
}

/** Full version resource name; bare secrets read `latest`. */
export function secretVersionName(secret: string): string {
  return secret.includes("/versions/") ? secret : `${secret}/versions/latest`;
}

/** Read one secret version. The value is trimmed (secrets added from files often end in a newline). */
export async function accessGcpSecret(
  secret: string,
  accessToken: string,
  deps: SecretResolverDeps = {},
): Promise<string> {
  const fetchImpl = deps.fetch ?? fetch;
  const url = `${SECRET_MANAGER_BASE}/${secretVersionName(secret)}:access`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(SECRET_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Secret Manager request for ${secret} failed (${errorMessage(err)})`, { cause: err });
  }
  if (!response.ok) {
    const detail = await describeApiError(response);
    throw new Error(
      `Secret Manager returned HTTP ${response.status} for ${secret}${detail ? `: ${detail}` : ""}`,
    );
  }
  const body = (await response.json()) as { payload?: { data?: unknown } };
  const data = body.payload?.data;
  if (typeof data !== "string") {
    throw new Error(`Secret Manager returned no payload for ${secret}`);
  }
  const value = Buffer.from(data, "base64").toString("utf8").trim();
  if (value.length === 0) {
    throw new Error(`Secret Manager secret ${secret} is empty`);
  }
  return value;
}

async function describeApiError(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { error?: { status?: string; message?: string } };
    const parts = [body.error?.status, body.error?.message].filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    );
    return parts.length > 0 ? parts.join(": ") : undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Fill `tokenEnv` for every identity that declares `tokenSecret` and whose
 * variable is unset. A set variable is never overwritten (an explicit export
 * or the systemd EnvironmentFile wins) and values are never logged. One
 * access token serves all secrets; the first failure throws with the
 * identity id and secret name so `ao start` / `ao spawn` fail loudly.
 */
export async function resolveIdentitySecrets(
  config: Pick<OrchestratorConfig, "identities">,
  deps: SecretResolverDeps = {},
): Promise<IdentitySecretResult[]> {
  const env = deps.env ?? process.env;
  const pending: Array<{ id: string; tokenEnv: string; tokenSecret: string }> = [];
  const results: IdentitySecretResult[] = [];
  for (const [id, entry] of Object.entries(config.identities ?? {})) {
    if (entry.tokenSecret === undefined) continue;
    const current = env[entry.tokenEnv];
    if (typeof current === "string" && current.trim().length > 0) {
      results.push({
        id,
        tokenEnv: entry.tokenEnv,
        tokenSecret: entry.tokenSecret,
        source: filledFromSecrets.has(entry.tokenEnv) ? "secret-manager" : "env",
      });
      continue;
    }
    pending.push({ id, tokenEnv: entry.tokenEnv, tokenSecret: entry.tokenSecret });
  }
  if (pending.length === 0) return results;

  let accessToken: string;
  try {
    accessToken = await fetchGoogleAccessToken(deps);
  } catch (err) {
    const ids = pending.map((p) => p.id).join(", ");
    const message = `Cannot resolve tokenSecret for ${ids}: ${errorMessage(err)}`;
    if (err instanceof GoogleAuthError) throw new GoogleAuthError(err.code, message, { cause: err });
    throw new Error(message, { cause: err });
  }
  const fetched = await Promise.all(
    pending.map(async (p) => {
      try {
        return { ...p, value: await accessGcpSecret(p.tokenSecret, accessToken, deps) };
      } catch (err) {
        throw new Error(`Identity "${p.id}": ${errorMessage(err)}`, { cause: err });
      }
    }),
  );
  for (const f of fetched) {
    env[f.tokenEnv] = f.value;
    filledFromSecrets.set(f.tokenEnv, f.tokenSecret);
    results.push({ id: f.id, tokenEnv: f.tokenEnv, tokenSecret: f.tokenSecret, source: "secret-manager" });
  }
  return results;
}
