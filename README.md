# Circle Talk (Cercle) — messagerie privée chiffrée (PWA)

- Chiffrement de bout en bout (libsodium : X25519 + XSalsa20-Poly1305, enveloppe « sealed box »).
- Historique stocké **uniquement sur le téléphone**, chiffré (Argon2id + secretbox), déverrouillé par phrase secrète.
- Relais Supabase **aveugle et éphémère** : ne voit que des blobs chiffrés, supprime à la livraison, purge à 7 jours.
- **Bouton PANIC** (maintenir 0,8 s) : efface IndexedDB, localStorage, caches, service worker + supprime la boîte du relais.
- Effacement automatique après N phrases incorrectes (10 par défaut), verrouillage automatique.

## Mise en route

1. Supabase : exécuter `supabase/schema.sql` puis `supabase/media.sql` (SQL editor ou migration).
2. `cp .env.example .env` puis renseigner l'URL et la clé `anon` (publishable) du projet.
3. `npm install && npm run dev` (test local) ou `npm run build` puis déployer `dist/` (Vercel).
4. Sur le téléphone : ouvrir l'URL → « Ajouter à l'écran d'accueil ».
5. Chacun fait scanner son QR code (« Mon code ») par l'autre via « ＋ Contact », « 📷 Scanner un QR code », ou copie son code (« Mon code »), l'envoie à l'autre, l'ajoute (« ＋ Contact »), puis compare le **numéro de sécurité** en personne ou par téléphone.

`npm test` : tests de la couche crypto.

## Groupes

- « ＋ Groupe » : choisir un nom et des contacts (20 membres max, vous compris).
- Chaque message est chiffré séparément pour chaque membre et envoyé dans sa boîte : le relais ne connaît pas la notion de groupe.
- Le créateur est administrateur : lui seul peut renommer, ajouter ou retirer des membres. Tout membre peut quitter.
- Un message de groupe n'est accepté que d'un membre connu du groupe ; les invitations et modifications ne sont acceptées que de l'administrateur.
- Limite : si l'administrateur quitte, le groupe continue mais sa composition ne peut plus changer.

## Photos et vocaux éphémères

- Photo (recompressée, EXIF retiré) ou vocal (60 s max) : chiffrés sur le téléphone avec une clé aléatoire, déposés sur le relais, la clé voyage dans le message chiffré.
- Chaque destinataire ne peut ouvrir le média qu'**une seule fois** ; le serveur le supprime dès que tous les destinataires (tout le groupe) l'ont ouvert, ou au bout de 7 jours. Dans la conversation, il devient « Photo ouverte ».
- Mise en place : exécuter aussi `supabase/media.sql`.
- Limites : aucun logiciel n'empêche une capture d'écran ; un vocal enregistré sur Android (webm) peut ne pas se lire sur iPhone.

## Code d'accès à 6 chiffres

- Facultatif, proposé à la création du coffre et activable ensuite dans Réglages. Il remplace la phrase secrète pour rouvrir Cercle ; la phrase reste la clé principale et le secours.
- La clé du coffre est enveloppée par Argon2id(code) puis par une clé d'appareil non exportable (WebCrypto) : copier les données du téléphone ne suffit pas pour tester les codes ailleurs.
- Après 5 codes faux, le code est désactivé (le coffre n'est pas effacé) et la phrase redevient obligatoire. Codes triviaux (123456, 000000…) refusés.
- Un code à 6 chiffres reste faible face à quelqu'un qui contrôle l'appareil : pour une protection maximale, ne l'activez pas.

## Limites à connaître

- Une PWA ne peut pas recevoir de notification quand elle est fermée : les messages arrivent à l'ouverture (puis toutes les 4 s).
- Le relais voit les métadonnées (heure d'envoi, boîte destinataire, taille arrondie), pas l'expéditeur ni le contenu.
- Sur un téléphone, aucun logiciel ne peut garantir l'effacement physique de la mémoire flash ; la protection repose sur le chiffrement : sans phrase secrète, les données effacées ou non sont illisibles.
- Phrase oubliée = historique perdu (pas de récupération).
- Non audité : adapté à un usage privé, à faire auditer avant tout usage public.


## Confort de conversation
- ✓ envoyé, ✓✓ distribué (désactivable dans Réglages ; l'accusé ne part que vers vos contacts).
- Appui sur un message : répondre (citation), copier, supprimer pour moi, supprimer pour tous (vos messages).
- Effacement automatique (1 h, 24 h, 7 j) : s'applique aux messages que vous envoyez, des deux côtés.
- Recherche dans la liste (noms et texte des messages, en local).
- Alerte « téléphone effacé » : le bouton panic prévient chaque contact enregistré avant l'effacement (impossible depuis l'écran verrouillé : la clé n'est pas disponible).
- Seuls les contacts enregistrés peuvent écrire ; les autres messages sont ignorés et supprimés du relais.

## Sécurité du relais
- `supabase/security.sql` : limites de débit par IP (hachée), boîtes inactives purgées après 30 jours, taille de message bornée.
- Phrase secrète : refusée si elle est faible (moins de 4 mots distincts ou motif courant).
- Marquer un contact « vérifié » après comparaison du numéro de sécurité ; avertissement si un nouveau code porte le nom d'un contact existant.

## Notifications (application fermée)
- Web Push : le relais envoie un « réveil » vide (Edge Function `push-notify`), le service worker affiche « Nouveau message ». Aucun contenu, aucun expéditeur.
- iPhone : uniquement dans l'application installée sur l'écran d'accueil (iOS 16.4 ou plus récent).
- Mise en place serveur : `supabase/push.sql`, puis insérer les clés VAPID dans `public.config` (jamais dans le dépôt).
- Les messages de contrôle (accusés, suppressions) ne déclenchent pas de réveil.

## Médias : rien n'est enregistré
- Photo : appareil photo intégré (pas de passage par la galerie), JPEG recompressé sans EXIF. Le destinataire la voit dessinée sur un canvas (aucun fichier ni image à enregistrer).
- Vocal : lecture sans bouton « télécharger ». Après lecture, la clé est effacée du message local et la ligne est supprimée du relais.
- Supprimer un média envoyé « pour tous » le retire aussi du relais s'il n'a pas encore été ouvert.

## Performance du relais (v1.4.0)

- `supabase/perf.sql` : index, purge planifiée (pg_cron toutes les 10 min) + purge opportuniste rare, `last_seen` écrit au plus toutes les 5 min. Coût par interrogation divisé par environ 10 (292 ms → 29 ms pour 200 appels).
- Interrogation adaptative côté application : 1,5 s si activité ou message récent (2 min), 3 s au repos, 5 s avec notifications push, 10 s / 45 s en arrière-plan (sans / avec push), repli exponentiel en cas d'erreur.
