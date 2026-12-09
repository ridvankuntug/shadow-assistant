import { useId, useState, type FormEvent } from "react";
import type { HomeAddress } from "../platform/types.ts";
import { normalizeCoreUrl } from "../protocol/client.ts";
import { DEFAULT_CORE_URL } from "./coreAddress.ts";
import {
  AWAY_ADDRESS_HINT,
  AWAY_ADDRESS_LABEL,
  CORE_ADDRESS_LABEL,
  HOME_ADDRESS_CLEARTEXT,
  HOME_ADDRESS_HINT,
  HOME_ADDRESS_INVALID,
  HOME_ADDRESS_LABEL,
} from "./strings.ts";

type Props = {
  initialUrl: string;
  initialToken: string;
  /** Prefilled address when none is stored (`defaultCoreUrl`); default DEFAULT_CORE_URL. */
  defaultUrl?: string;
  /** Shown above the form, e.g. after the Core rejected the token. */
  error?: string;
  /**
   * `home`: the Core's home address as typed (trimmed, "" = none), only with [homeAddress]; the
   * shell already accepted it ([HomeAddress.check]). The caller stores it after the address and token.
   */
  onSubmit: (url: string, token: string, home?: string) => void;
  onCancel?: () => void;
  /** The shell's Core home address (Android shells that offer it, T65.2); absent = no field. */
  homeAddress?: HomeAddress;
};

/** Core URL + device token entry (and the shell's home address). Values are persisted by the caller through the adapter. */
export function ConnectScreen({ initialUrl, initialToken, defaultUrl = DEFAULT_CORE_URL, error, onSubmit, onCancel, homeAddress }: Props) {
  // With the shell's addresses the field is the stored away address, not the one in use (the home
  // address while at home, T64.1). No away address (only a home one) or an older shell: as before.
  const [url, setUrl] = useState(() => homeAddress?.away?.() || initialUrl || defaultUrl);
  const [token, setToken] = useState(initialToken);
  const [home, setHome] = useState(() => homeAddress?.current() ?? "");
  const [showToken, setShowToken] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const urlId = useId();
  const tokenId = useId();
  const homeId = useId();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const normalized = normalizeCoreUrl(url);
    if (!normalized) {
      setFormError("Geçerli bir adres gir (ör. ws://localhost:8700/ws).");
      return;
    }
    if (!token.trim()) {
      setFormError("Cihaz anahtarı gerekli.");
      return;
    }
    if (homeAddress) {
      const homeUrl = home.trim();
      const problem = homeAddress.check(homeUrl);
      if (problem) {
        setFormError(problem === "cleartext" ? HOME_ADDRESS_CLEARTEXT : HOME_ADDRESS_INVALID);
        return;
      }
      setFormError(null);
      onSubmit(normalized, token.trim(), homeUrl);
      return;
    }
    setFormError(null);
    onSubmit(normalized, token.trim());
  };

  return (
    <main className="connect">
      <form className="connect-card" onSubmit={submit} noValidate>
        <h1 className="brand">SHADOW</h1>
        <p className="connect-lead">Çekirdeğe bağlanmak için adresini ve bu cihazın anahtarını gir.</p>
        {(error || formError) && (
          <p className="form-error" role="alert">
            {formError ?? error}
          </p>
        )}
        {/* With a home address field (Android) this one is the away address; on the web it is the only one. */}
        <label htmlFor={urlId}>{homeAddress ? AWAY_ADDRESS_LABEL : CORE_ADDRESS_LABEL}</label>
        <input
          id={urlId}
          type="url"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder={defaultUrl}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        {homeAddress && <p className="hint">{AWAY_ADDRESS_HINT}</p>}
        <label htmlFor={tokenId}>Cihaz anahtarı</label>
        <div className="token-row">
          <input
            id={tokenId}
            type={showToken ? "text" : "password"}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-ghost"
            aria-pressed={showToken}
            onClick={() => setShowToken((v) => !v)}
          >
            {showToken ? "Gizle" : "Göster"}
          </button>
        </div>
        <p className="hint">Anahtar yalnızca bu cihazda saklanır.</p>
        {homeAddress && (
          <>
            <label htmlFor={homeId}>{HOME_ADDRESS_LABEL}</label>
            <input
              id={homeId}
              type="url"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={home}
              onChange={(e) => setHome(e.target.value)}
            />
            <p className="hint">{HOME_ADDRESS_HINT}</p>
          </>
        )}
        <div className="connect-actions">
          {onCancel && (
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              Vazgeç
            </button>
          )}
          <button type="submit" className="btn btn-primary">
            Bağlan
          </button>
        </div>
      </form>
    </main>
  );
}
