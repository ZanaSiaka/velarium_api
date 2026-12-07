# Worker d’envoi des invitations

Les invitations sont mises en file (`InvitationDelivery`) par l’API puis envoyées par un **processus séparé**. Le
serveur HTTP ne le démarre jamais. Sans worker, les livraisons restent `PENDING` puis expirent, sans erreur visible.

## Avant de démarrer

> **Chaque passage envoie réellement les e-mails dus.** Vérifiez les destinataires en attente avant le premier
> lancement sur une base. `--once` n’envoie pas « un seul » e-mail : il traite jusqu’à
> `INVITATION_DELIVERY_WORKER_BATCH_SIZE` livraisons dues (10 par défaut).

- Compiler : `npm run build`. Les commandes exécutent `dist/src/…` ; recompiler après toute mise à jour.
  Ne pas lancer `npm run build` pendant qu’un `npm start` (mode watch) tourne : il utilise le même dossier `dist`.
- Lancer les commandes **depuis la racine de l’API** (le fichier `.env` y est lu).
- Le worker refuse de démarrer (code 2) tant que `INVITATION_DELIVERY_WORKER_ENABLED` ne vaut pas `true`. Une variable
  définie pour le processus est prioritaire sur le `.env`.
- Même base, même trousseau `INVITATION_DELIVERY_KEYRING` / `INVITATION_DELIVERY_ACTIVE_KEY_VERSION` et même
  `WEB_URL` que l’API ; configuration Brevo (`BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`).

## En local

Windows (PowerShell) :

```powershell
npm run build
$env:INVITATION_DELIVERY_WORKER_ENABLED = 'true'
npm run worker:invitations:once   # un passage
npm run worker:invitations        # worker permanent, arrêt par Ctrl+C
Remove-Item Env:INVITATION_DELIVERY_WORKER_ENABLED
```

Linux (bash) :

```bash
npm run build
INVITATION_DELIVERY_WORKER_ENABLED=true npm run worker:invitations:once
INVITATION_DELIVERY_WORKER_ENABLED=true npm run worker:invitations
```

## Lire le résultat

- Un cycle qui a fait quelque chose écrit `cycle recovered=… expired=… purged=… results={…}`. Une file vide n’écrit
  que le démarrage et l’arrêt.
- Une erreur pendant un cycle écrit `cycle failed (…)`. **`--once` se termine alors quand même avec le code 0** :
  vérifier le journal, pas seulement le code de sortie.
- Code 2 : worker non activé. Code 1 : démarrage impossible (configuration invalide notamment).
- `SUBMITTED` : accepté par Brevo. `PENDING` avec `lastErrorCode` : nouvel essai programmé. `FAILED` : abandon.
  `UNKNOWN` : résultat incertain, **jamais renvoyé automatiquement**. `EXPIRED` : plus envoyable, renvoyer
  l’invitation depuis l’application.

## OVHcloud (VPS)

Un service `systemd` distinct de celui de l’API. Il appelle `node` directement pour recevoir lui-même le signal d’arrêt.
Chemins, utilisateur et fichier d’environnement à adapter.

`/etc/systemd/system/velarium-invitations.service` :

```ini
[Unit]
Description=Velarium - worker des invitations
After=network-online.target
Wants=network-online.target

[Service]
User=velarium
WorkingDirectory=/opt/velarium/api
EnvironmentFile=/etc/velarium/api.env
Environment=INVITATION_DELIVERY_WORKER_ENABLED=true
ExecStart=/usr/bin/node dist/src/modules/auth/invitations/invitation-delivery-worker.main.js
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=2
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now velarium-invitations
systemctl status velarium-invitations
journalctl -u velarium-invitations -f
sudo systemctl restart velarium-invitations   # après chaque déploiement
sudo systemctl stop velarium-invitations      # l’envoi en cours se termine, rien d’autre ne part
```

- Le fichier d’environnement contient des secrets : lecture réservée à l’utilisateur du service.
- Sur le VPS, ne pas définir `CRON_SECRET` pour les invitations : la route planifiée
  `/api/internal/cron/invitations` sert uniquement à un hébergement sans processus permanent.
- `HOSTED=true` n’a pas d’effet sur ce worker mais désactive le balayage des e-mails de notification de l’API :
  ne pas l’activer sans avoir réglé ce point.

## Surveillance

Livraisons en retard (à alerter si le résultat reste supérieur à zéro) :

```sql
SELECT count(*) FROM "InvitationDelivery"
WHERE "status" = 'PENDING'
  AND "nextAttemptAt" < (now() AT TIME ZONE 'UTC') - interval '5 minutes'
  AND "deadlineAt" > (now() AT TIME ZONE 'UTC');
```
