/**
 * Which phones get push notifications (T60): FCM token and message key per device, in
 * `<SHADOW_DATA_DIR>/push/registrations.json`. The device name comes from the device token of the
 * request that registered it. Both values are secrets: never logged, never sent back.
 */
import { join } from "node:path";
import { readJsonOrQuarantine, writeFileAtomic } from "../atomic-file.js";
import { PUSH_KEY_BYTES } from "./seal.js";

export const PUSH_DIR = "push";
export const REGISTRATIONS_FILE = "registrations.json";

export interface Registration {
  /** The FCM registration token of the app on this phone. */
  token: string;
  /** Names the key; random, made by the phone together with it. */
  keyId: string;
  /** 32 bytes, base64url. */
  key: string;
}

interface RegistrationsFile {
  version: 1;
  devices: Record<string, Registration>;
}

/** The body of `POST /device/push` (also the stored form); undefined when a field is missing or unusable. */
export function parseRegistration(v: unknown): Registration | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { token, keyId, key } = v as Record<string, unknown>;
  if (typeof token !== "string" || !/^[!-~]{1,2048}$/.test(token)) return undefined;
  if (typeof keyId !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(keyId)) return undefined;
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]+$/.test(key) || Buffer.from(key, "base64url").length !== PUSH_KEY_BYTES) return undefined;
  return { token, keyId, key };
}

function parseFile(v: unknown): RegistrationsFile | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as { version?: unknown; devices?: unknown };
  if (o.version !== 1 || typeof o.devices !== "object" || o.devices === null) return undefined;
  const devices: Record<string, Registration> = {};
  for (const [name, raw] of Object.entries(o.devices)) {
    const r = parseRegistration(raw);
    if (!r) return undefined;
    devices[name] = r;
  }
  return { version: 1, devices };
}

export class PushRegistrations {
  readonly file: string;
  private readonly devices = new Map<string, Registration>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: { dir: string; log: (msg: string) => void }) {
    this.file = join(o.dir, REGISTRATIONS_FILE);
  }

  /**
   * Reads the file; devices without a token any more (`known`) are dropped: removing DEVICE_TOKEN_<NAME>
   * also ends the pushes. A file that cannot be read counts as empty: the phones register again.
   */
  async load(known: (device: string) => boolean): Promise<void> {
    let file: RegistrationsFile | undefined;
    try {
      file = await readJsonOrQuarantine(this.file, parseFile, {
        onQuarantine: () => this.o.log("[shadow-core] push: registrations file was invalid; the phones register again"),
      });
    } catch (err) {
      this.o.log(`[shadow-core] push: registrations could not be read: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
    }
    for (const [device, r] of Object.entries(file?.devices ?? {})) if (known(device)) this.devices.set(device, r);
    if (file && Object.keys(file.devices).length !== this.devices.size) await this.save().catch(() => {});
  }

  get(device: string): Registration | undefined {
    return this.devices.get(device);
  }

  names(): string[] {
    return [...this.devices.keys()];
  }

  /** Stores a phone's registration instead of its last one. Rejects when it could not be written. */
  async set(device: string, r: Registration): Promise<void> {
    // The app was given another device token: the same phone must not get everything twice.
    for (const [name, other] of [...this.devices]) if (name !== device && other.token === r.token) this.devices.delete(name);
    this.devices.set(device, r);
    await this.save();
  }

  /** Forgets `r`, unless the phone registered again meanwhile. */
  async remove(device: string, r: Registration): Promise<void> {
    if (this.devices.get(device) !== r) return;
    this.devices.delete(device);
    await this.save().catch(() => {});
  }

  private save(): Promise<void> {
    const run = this.chain.then(async () => {
      const file: RegistrationsFile = { version: 1, devices: Object.fromEntries(this.devices) };
      try {
        await writeFileAtomic(this.file, `${JSON.stringify(file, null, 2)}\n`);
      } catch (err) {
        this.o.log(`[shadow-core] push: registrations not written: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
        throw err;
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }
}
