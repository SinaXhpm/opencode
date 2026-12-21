import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261221102004_credential_secret",
  statements: [`ALTER TABLE \`credential\` ADD \`secret\` text;`],
}

export default migration
