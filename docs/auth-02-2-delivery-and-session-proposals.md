# AUTH-02.2 — Propositions distinctes, non implémentées

18 novembre 2026. Ce document ne modifie ni schema.prisma ni les migrations. Il ne constitue pas une autorisation d'envoi, de création de données ou de délivrance de session.

## A. Livraison durable à étudier pour AUTH-02.3

Le contrat actuel stocke seulement les empreintes dans UserInvitation. Il est impossible de reconstituer un token ou un mot de passe provisoire à partir de ces empreintes pour réessayer un envoi après crash.

La frontière préparée dans AUTH-02.2 refuse un transport absent avant génération/mutation, et, avec un futur provider réel, remet les secrets en mémoire avant commit SQL. Une erreur/ambiguïté de transport annule la transaction ; un échec du commit après soumission peut laisser un email reçu contenant une invitation inexistante et donc inutilisable. Aucun retry automatique ne doit répéter cet effet externe. Cette solution ne prétend pas résoudre la livraison durable et tient des verrous pendant l'appel de transport.

Proposition alternative à valider **avant** une mise en service : une outbox spécialisée InvitationDelivery, ajoutée par migration séparée autorisée :

- invitationId unique et FK vers UserInvitation, ID de livraison/idempotence stable.
- État PENDING/SUBMITTED/FAILED/UNKNOWN/EXPIRED, tentatives, prochain essai, deadline et dates techniques.
- Payload **chiffré authentifié**, nonce/tag et version de clé ; clé dédiée hors base et hors dépôt, accès réservé au worker. Il contient temporairement les éléments nécessaires à l'envoi, jamais en clair en PostgreSQL.
- providerMessageId éventuel, horodatage de soumission, codes d'erreur contrôlés sans corps de requête ni secrets.
- Rétention du payload bornée par les expirations et suppression du ciphertext après succès/expiration suivant politique validée. Révocation/renvoi invalident la livraison précédente.

L'exception au stockage « empreintes uniquement » serait explicitement **un stockage chiffré temporaire de livraison** et nécessite validation ; elle n'est pas introduite implicitement. Une clé de déchiffrement distincte et sa rotation sont indispensables. Ni chiffrement de payload, worker, clé ni SDK n'est implémenté ici.

Transaction proposée : invitation + empreintes + événement + outbox atomiques ; worker après commit, réclamation concurrente/lease bornée, idempotence stable fournie au transport si celui-ci la supporte réellement. Une réponse acceptée n'atteste pas la remise en boîte ; un timeout doit produire UNKNOWN/reconciliation, pas une nouvelle soumission automatique non maîtrisée. Les capacités exactes du futur transport Brevo doivent être vérifiées dans AUTH-02.3 avant promesse d'idempotence. Les webhooks éventuels doivent être authentifiés et rejouables sans dupliquer l'état.

Alternative sans conservation réversible : révoquer l'invitation lors d'un échec confirmé et régénérer les deux secrets lors d'un renvoi autorisé. Elle ne permet pas de « renvoyer le même secret » après perte mémoire et n'offre pas une récupération automatique exactement une fois. Ne jamais résoudre ce problème en retournant le secret à l'avocat dans une réponse HTTP ou en le journalisant.

## B. Preuve de première session — phase ultérieure

AUTH-02.2 ne délivre ni JWT, ni session NextAuth, ni preuve réutilisable à partir de validate/complete. L'activation transactionnelle peut préparer un compte mais renvoie sessionIssued=false. Le login AUTH-01 demeure inchangé, au mot de passe, tant qu'AUTH-03/04 n'ont pas imposé la preuve email ; ne pas confondre ces deux sujets.

Pour réaliser l'exception de session d'activation future : modèle ActivationSessionProof proposé, avec userId, invitationId unique, tokenHash unique, expiresAt, consumedAt, version/liaison aux identifiants et audience d'échange NextAuth explicite. Création atomique avec l'acceptation, secret aléatoire court conservé seulement en mémoire/réponse d'échange prévue, consommation conditionnelle une fois, compte actif et identifiants inchangés revalidés. Aucun flag frontend skip2fa ou JWT métier partiel.

Une preuve consommée ou expirée ne doit jamais émettre une deuxième session ; la future session doit porter une identité/méthode serveur qui ne transforme pas cette exception en exemption permanente aux connexions suivantes. La stratégie de session/révocation et de refresh reste à valider, pas un ajout automatique de refresh.

Ce modèle, sa migration et le raccordement à NextAuth sont **reportés**. L'absence actuelle d'emailVerifiedAt sur User est également une dépendance de la bascule : l'acceptation prouve le parcours d'invitation mais ne crée pas ce champ ni une nouvelle politique de vérification d'email dans AUTH-02.2.
