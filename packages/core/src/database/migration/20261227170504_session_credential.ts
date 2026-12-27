import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261227170504_session_credential",
  statements: [
    `
        CREATE TABLE \`session_proxy\` (
          \`session_id\` text PRIMARY KEY,
          \`proxy\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_session_proxy_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `ALTER TABLE \`session_v2\` ADD \`credentials\` text;`,
  ],
}

export default migration
