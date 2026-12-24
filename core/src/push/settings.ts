/**
 * Settings of push notifications (T60, docs/05 section 7 "Push notifications"): what the Core needs to
 * send through Firebase Cloud Messaging and what it hands to the phone.
 *
 * - The service account key (secret): the systemd credential `fcm-key`. The unit delivers the text
 *   `none` instead while the credstore has no such file (`SetCredential=`), so its absence never stops
 *   the start. Read once, kept in memory only.
 * - The phone's client values (not secret, but never in this public repository): Firebase's
 *   `google-services.json`, copied by the user; CORE_FCM_CLIENT_FILE names it.
 *
 * Anything missing or unusable turns the feature off with one log line, never the Core. No line holds a
 * value or a parser message (that would quote the file).
 */
import { createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_PREFIX } from "../credentials.js";

export const FCM_KEY_CREDENTIAL = "fcm-key";
/** The unit's stand-in for a missing credential file (deploy/linux/shadow-core.service). */
export const NO_FCM_KEY = "none";
export const FCM_CLIENT_FILE_VAR = "CORE_FCM_CLIENT_FILE";
/** The released app (android/app/build.gradle.kts `applicationId`): its entry in google-services.json is used. */
export const ANDROID_PACKAGE = "app.shadowassistant.android";
const MAX_FILE_BYTES = 256 * 1024;

/** The values of `FirebaseOptions` on the phone; its app stores them (no Firebase file in the build). */
export interface FirebaseClientValues {
  applicationId: string;
  apiKey: string;
  projectId: string;
  senderId: string;
}

export interface FcmAccount {
  projectId: string;
  clientEmail: string;
  privateKey: KeyObject;
}

export interface PushSettings {
  account: FcmAccount;
  client: FirebaseClientValues;
}

export interface LoadedPushSettings {
  /** Absent = the feature is off, `off` says why. */
  settings?: PushSettings;
  off?: string;
  /** The user configured something that cannot be used (logged as a warning). */
  broken: boolean;
  /** Credential IDs read here, so the start does not list them as unknown. */
  consumedCredentials: string[];
}

type ReadFile = (path: string) => Buffer;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A non-empty one-line string of visible ASCII: these values go into URLs, headers and JSON. */
function plain(v: unknown): string | undefined {
  return typeof v === "string" && /^[!-~]{1,512}$/.test(v) ? v : undefined;
}

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9.:-]{0,99}$/;

function parseJson(raw: Buffer): unknown {
  if (raw.length > MAX_FILE_BYTES) return undefined;
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined;
  }
}

/** The service account key file as Google issues it; undefined when it is something else. */
export function parseServiceAccount(raw: Buffer): FcmAccount | undefined {
  const o = parseJson(raw);
  if (!isObj(o) || o.type !== "service_account") return undefined;
  const projectId = plain(o.project_id);
  const clientEmail = plain(o.client_email);
  if (!projectId || !PROJECT_ID_RE.test(projectId) || !clientEmail || typeof o.private_key !== "string") return undefined;
  try {
    const privateKey = createPrivateKey(o.private_key);
    return privateKey.asymmetricKeyType === "rsa" ? { projectId, clientEmail, privateKey } : undefined;
  } catch {
    return undefined;
  }
}

/** The values of the released app in `google-services.json`; undefined when it is another file or has no such app. */
export function parseGoogleServices(raw: Buffer): FirebaseClientValues | undefined {
  const o = parseJson(raw);
  if (!isObj(o) || !isObj(o.project_info) || !Array.isArray(o.client)) return undefined;
  const projectId = plain(o.project_info.project_id);
  const senderId = plain(o.project_info.project_number);
  for (const c of o.client as unknown[]) {
    if (!isObj(c) || !isObj(c.client_info) || !isObj(c.client_info.android_client_info)) continue;
    if (c.client_info.android_client_info.package_name !== ANDROID_PACKAGE) continue;
    const applicationId = plain(c.client_info.mobilesdk_app_id);
    const first: unknown = Array.isArray(c.api_key) ? c.api_key[0] : undefined;
    const apiKey = isObj(first) ? plain(first.current_key) : undefined;
    if (projectId && senderId && applicationId && apiKey) return { applicationId, apiKey, projectId, senderId };
  }
  return undefined;
}

export function loadPushSettings(
  env: NodeJS.ProcessEnv,
  o: { credentialsDir?: string | undefined; readFile?: ReadFile } = {},
): LoadedPushSettings {
  const readFile = o.readFile ?? ((path: string) => readFileSync(path));
  const consumed: string[] = [];
  let key: Buffer | undefined;
  for (const id of o.credentialsDir ? [FCM_KEY_CREDENTIAL, CREDENTIAL_PREFIX + FCM_KEY_CREDENTIAL] : []) {
    try {
      const raw = readFile(join(o.credentialsDir as string, id));
      consumed.push(id);
      if (raw.toString("utf8").trim() !== NO_FCM_KEY) key ??= raw;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return { off: `credential ${FCM_KEY_CREDENTIAL} could not be read`, broken: true, consumedCredentials: [...consumed, id] };
      }
    }
  }
  const off = (why: string, broken: boolean): LoadedPushSettings => ({ off: why, broken, consumedCredentials: consumed });

  const file = env[FCM_CLIENT_FILE_VAR]?.trim();
  if (!key && !file) return off("not configured", false);
  if (!key) return off(`${FCM_CLIENT_FILE_VAR} is set, but the credential ${FCM_KEY_CREDENTIAL} is missing`, true);
  // The key alone is the state between two install steps, not a mistake.
  if (!file) return off(`${FCM_CLIENT_FILE_VAR} is not set`, false);
  const account = parseServiceAccount(key);
  if (!account) return off(`credential ${FCM_KEY_CREDENTIAL} is not a Google service account key`, true);
  let raw: Buffer;
  try {
    raw = readFile(file);
  } catch (err) {
    return off(`the file of ${FCM_CLIENT_FILE_VAR} could not be read (${(err as NodeJS.ErrnoException).code ?? "error"})`, true);
  }
  const client = parseGoogleServices(raw);
  if (!client) return off(`the file of ${FCM_CLIENT_FILE_VAR} is not a google-services.json with the app ${ANDROID_PACKAGE}`, true);
  if (client.projectId !== account.projectId) {
    return off(`the credential ${FCM_KEY_CREDENTIAL} and the file of ${FCM_CLIENT_FILE_VAR} belong to different Firebase projects`, true);
  }
  return { settings: { account, client }, broken: false, consumedCredentials: consumed };
}
