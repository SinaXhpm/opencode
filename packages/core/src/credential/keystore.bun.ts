export * as CredentialKeystore from "./keystore.bun.js"

/**
 * The operating system's credential store through Bun: Windows Credential Manager, the macOS Keychain or the Linux
 * Secret Service. A store that isn't available (a Linux machine without a Secret Service) rejects.
 */
export const keystore = {
  read: (service: string, name: string) => Bun.secrets.get({ service, name }),
  write: (service: string, name: string, value: string) => Bun.secrets.set({ service, name, value }),
}
