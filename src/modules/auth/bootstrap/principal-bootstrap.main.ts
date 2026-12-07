import 'dotenv/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { BootstrapRefusedError } from './principal-bootstrap';
import { runPrincipalBootstrap } from './principal-bootstrap.cli';

/**
 * BOOTSTRAP-01 — `npm run bootstrap:principal` (after `npm run build`), see docs/deploy/bootstrap-principal.md.
 * Not imported by main.ts or AppModule. Exit code 0: principal created; 1: refused (nothing written) or interrupted.
 */
runPrincipalBootstrap({
  args: process.argv.slice(2),
  databaseUrl: process.env.DATABASE_URL,
  connect: () => new PrismaService(),
  input: process.stdin,
  output: process.stdout,
}).catch((error: unknown) => {
  // An unexpected error may quote the submitted values: only its code is printed.
  const code =
    error && typeof error === 'object' && 'code' in error
      ? ` (code ${String(error.code)})`
      : '';
  process.stderr.write(
    error instanceof BootstrapRefusedError
      ? `Initialisation refusée : ${error.message} Aucune écriture effectuée.\n`
      : `Initialisation interrompue${code}. Vérifiez la base (migrations appliquées, connexion) avant de réessayer.\n`,
  );
  process.exitCode = 1;
});
