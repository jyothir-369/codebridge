export interface PairingFile {
  relayUrl: string;
  deviceKey: string;
  /**
   * Optional dedicated authorization-envelope signing key. When absent the
   * paired device key is used for both device authentication and envelope
   * verification (single-secret deployment).
   */
  envelopeSigningKey?: string;
}

export function parsePairing(rawText: string): PairingFile | undefined {
  try {
    const raw = JSON.parse(rawText) as Partial<PairingFile>;
    if (typeof raw.relayUrl !== 'string' || typeof raw.deviceKey !== 'string') return undefined;
    if (!/^wss?:\/\//i.test(raw.relayUrl) || raw.deviceKey.length < 16) return undefined;
    if (raw.envelopeSigningKey !== undefined) {
      if (typeof raw.envelopeSigningKey !== 'string' || raw.envelopeSigningKey.length < 16) return undefined;
      return { relayUrl: raw.relayUrl, deviceKey: raw.deviceKey, envelopeSigningKey: raw.envelopeSigningKey };
    }
    return { relayUrl: raw.relayUrl, deviceKey: raw.deviceKey };
  } catch {
    return undefined;
  }
}
