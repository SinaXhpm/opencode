import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261220222122_credential_proxy",
  statements: [`ALTER TABLE \`credential\` ADD \`proxy\` text;`],
}

export default migration
