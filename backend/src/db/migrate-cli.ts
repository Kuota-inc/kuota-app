// Aplica las migraciones pendientes y termina. En producción corre como paso previo
// al despliegue (pre-deploy) con el usuario dueño del esquema (MIGRATE_DATABASE_URL o DATABASE_URL).
//   npm run migrate            (desarrollo: PGlite en .pgdata)
//   node dist/db/migrate-cli.js (contenedor / Railway pre-deploy)
import 'dotenv/config';
import { closeDatabases, connectDatabases, db, resolveMigrationPostgresUrl } from './client.js';
import { migrate } from './migrate.js';

const migrateUrl = resolveMigrationPostgresUrl(process.env);
if (migrateUrl) {
  process.env.DATABASE_URL = migrateUrl;
  process.env.KUOTA_PG_PREFER_POOLER = '0';
}
// Las migraciones solo requieren el usuario dueño (un solo pool directo).
delete process.env.PAYMENTS_DATABASE_URL;

await connectDatabases();
try {
  await migrate(db, (m) => console.log(m));
  console.log(`migraciones al día (${db.kind})`);
} finally {
  await closeDatabases();
}
