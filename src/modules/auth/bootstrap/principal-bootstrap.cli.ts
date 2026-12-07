import { PrismaClient } from '../../../../generated/prisma/client';
import {
  assertPristine,
  BootstrapRefusedError,
  bootstrapPrincipal,
  PrincipalFields,
  validatePrincipalFields,
} from './principal-bootstrap';

// BOOTSTRAP-01 — interactive part. No secret is ever accepted from an argument or an environment variable.

export type TerminalInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};
export type TerminalOutput = { write: (text: string) => unknown };

/** Line reader in raw mode (same behaviour on Windows, Linux and `docker exec -it`). */
function createPrompter(input: TerminalInput, output: TerminalOutput) {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const onData = (chunk: string | Buffer) => {
    const text = String(chunk);
    if (text.startsWith('\u001b')) return; // arrows and function keys
    queue.push(...text);
    wake?.();
  };
  const onEnd = () => {
    ended = true;
    wake?.();
  };
  input.setEncoding('utf8');
  input.setRawMode?.(true);
  input.on('data', onData);
  input.on('end', onEnd);
  input.resume();
  let lastWasReturn = false;

  const next = async () => {
    while (!queue.length) {
      if (ended) throw new BootstrapRefusedError('Saisie interrompue.');
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = null;
    }
    return queue.shift() as string;
  };

  return {
    async ask(question: string, masked = false): Promise<string> {
      output.write(question);
      const typed: string[] = [];
      for (;;) {
        const char = await next();
        const followsReturn = lastWasReturn;
        lastWasReturn = char === '\r';
        if (char === '\n' && followsReturn) continue;
        if (char === '\r' || char === '\n') {
          output.write('\n');
          return typed.join('');
        }
        if (char === '\u0003' || char === '\u0004') {
          output.write('\n');
          throw new BootstrapRefusedError('Saisie annulée.');
        }
        if (char === '\u007f' || char === '\b') {
          if (typed.pop() !== undefined) output.write('\b \b');
          continue;
        }
        if (char < ' ') continue;
        typed.push(char);
        output.write(masked ? '*' : char);
      }
    },
    close() {
      input.off('data', onData);
      input.off('end', onEnd);
      input.setRawMode?.(false);
      input.pause();
    },
  };
}

/** Host and database name only: never the user, the password or the parameters of the connection string. */
function describeTarget(databaseUrl: string | undefined) {
  try {
    const url = new URL(databaseUrl ?? '');
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (
      (url.protocol === 'postgres:' || url.protocol === 'postgresql:') &&
      url.hostname &&
      database
    )
      return { host: url.host, database };
  } catch {
    /* same refusal below */
  }
  throw new BootstrapRefusedError('DATABASE_URL absente ou invalide.');
}

function parseReference(args: readonly string[], now: Date): string {
  let reference = `BOOTSTRAP-CLI ${now.toISOString()}`;
  for (const argument of args) {
    if (!argument.startsWith('--reference='))
      throw new BootstrapRefusedError(
        'Argument non reconnu. Seul --reference=<référence de la décision> est accepté.',
      );
    reference = argument.slice('--reference='.length);
  }
  return reference;
}

export async function runPrincipalBootstrap(options: {
  args: readonly string[];
  databaseUrl: string | undefined;
  connect: () => PrismaClient;
  input: TerminalInput;
  output: TerminalOutput;
}): Promise<void> {
  const { args, input, output } = options;
  const reference = parseReference(args, new Date());
  if (!input.isTTY)
    throw new BootstrapRefusedError(
      'Un terminal interactif est obligatoire (avec Docker : « docker exec -it » ou « docker compose run »).',
    );
  const target = describeTarget(options.databaseUrl);

  const prisma = options.connect();
  try {
    // Checked before asking anything; checked again inside the transaction.
    await assertPristine(prisma);
    const prompter = createPrompter(input, output);
    try {
      output.write(`Base ciblée : ${target.database} sur ${target.host}\n`);
      if (
        (await prompter.ask('Retapez le nom de la base pour confirmer : ')) !==
        target.database
      ) {
        throw new BootstrapRefusedError(
          'Confirmation différente du nom de la base.',
        );
      }
      const askValid = async (
        field: keyof PrincipalFields,
        question: string,
      ) => {
        const value = await prompter.ask(question, field === 'password');
        return (await validatePrincipalFields({ [field]: value }, field))[
          field
        ];
      };
      const name = await askValid('name', 'Nom complet : ');
      const email = await askValid('email', 'Adresse e-mail : ');
      const password = await askValid('password', 'Mot de passe : ');
      if (
        (await prompter.ask('Confirmez le mot de passe : ', true)) !== password
      ) {
        throw new BootstrapRefusedError('Les deux mots de passe diffèrent.');
      }
      const { userId } = await bootstrapPrincipal(
        prisma,
        { name, email, password },
        reference,
      );
      output.write(
        `Responsable principal initialisé (identifiant ${userId}).\n`,
      );
      output.write(
        'La connexion exige le code envoyé par e-mail : vérifiez la configuration d’envoi.\n',
      );
    } finally {
      prompter.close();
    }
  } finally {
    await prisma.$disconnect();
  }
}
