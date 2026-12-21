export * as CredentialKeystore from "./keystore.js"

/** Outside Bun (the Node build and workerd) there is no binding to the operating system's credential store. */
export const keystore: CredentialKeystoreBinding | undefined = undefined

interface CredentialKeystoreBinding {
  readonly read: (service: string, name: string) => Promise<string | null>
  readonly write: (service: string, name: string, value: string) => Promise<void>
}
