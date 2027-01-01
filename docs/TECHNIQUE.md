# AstraPanel : fonctionnement technique

Cette page s'adresse à celles et ceux qui veulent comprendre comment AstraPanel fonctionne, le modifier ou vérifier sa
sécurité. Pour l'installer, suivez le [README](../README.md) ; pour l'utiliser, le [tutoriel](TUTORIEL.md).

## Versions

- **`AstraPanel-Latest`** (branche principale) contient toujours la dernière version. Chaque version est aussi
  conservée sur sa propre branche **`AstraPanel-V.X.Y.Z`**, avec exactement les mêmes fichiers.
- Les versions avancent de 0.0.1 à chaque publication : 1.2.8 → 1.2.9 → 1.3.0 → 1.3.1.
- Les panels installés regardent `AstraPanel-Latest` en continu (toutes les 30 secondes : un `git ls-remote` de
  quelques octets, le `package.json` n'est relu que si le dernier commit change) et lisent la version dans son
  `package.json` : si elle est plus récente, une notification l'annonce aux administrateurs, et un clic dans
  **Paramètres → Mises à jour** l'installe. Avec **Mises à jour automatiques** (réglage `autoUpdate`, désactivé par
  défaut), le panel la demande lui-même au service `astrapanel-update` ; après un échec, la même version n'est
  redemandée que 6 heures plus tard (`state.autoUpdate`).
- Pour publier une version : `./scripts/nouvelle-version.sh` (calcule la version suivante, met à jour
  `package.json`, pousse `AstraPanel-Latest` et crée `AstraPanel-V.X.Y.Z`).

## Fonctionnement

```
                Internet (HTTPS, votre nom de domaine)
                                │
                     ┌──────────▼──────────┐
                     │  Cloudflare (edge)  │
                     └──────────▲──────────┘
                                │ tunnel sortant (aucun port ouvert sur la box)
   ┌────────────────────────────┴────────────────────────────────────────┐
   │ Votre machine (Linux)                                                │
   │   AstraPanel :8080 ── supervise ──► cloudflared, site :4000,         │
   │   (interface + API)                  site :4001, bot Discord…        │
   │   astrapanel-update (root, sur demande) : installe AstraPanel-Latest │
   │   astrapanel-reboot (root, sur demande) : redémarre la machine       │
   └──────────────────────────────────────────────────────────────────────┘
```

- **Serveurs Minecraft** (`src/apps/minecraft.js`) : versions lues sur l'API Fill de PaperMC
  (`fill.papermc.io/v3`) ou le manifeste de Mojang ; Java (Eclipse Temurin, la plus ancienne LTS qui convient : 21
  pour 1.20.5–1.21.x, 25 pour 26.x…) téléchargé depuis l'API d'Adoptium dans `data/runtime/java-<version>` ; serveur
  téléchargé dans `server.jar` avec vérification de l'empreinte (SHA-256 ou SHA-1) ; `eula.txt` et `server-port`
  écrits par le panel. Lancement : `taskset -c 0-<n-1> java -Xms… -Xmx… -XX:ActiveProcessorCount=<n> … -jar
  server.jar --nogui` (`-Dterminal.ansi=true` pour les couleurs). Arrêt : `stop` sur l'entrée standard, puis SIGTERM
  après 60 secondes (`TimeoutStopSec=90` dans le service). Adresses des API modifiables pour les tests :
  `ASTRA_PAPER_API`, `ASTRA_MOJANG_MANIFEST`, `ASTRA_ADOPTIUM_API`.
- **Domaine d'un serveur Minecraft** (`src/tunnel.js`, `syncMinecraft`) : pas d'entrée dans le tunnel (HTTP
  seulement) mais un enregistrement `A` « DNS uniquement » vers l'adresse IPv4 publique (lue sur
  `https://1.1.1.1/cdn-cgi/trace`, modifiable avec `ASTRA_PUBLIC_IP_URL`) et un `SRV` `_minecraft._tcp.<domaine>`
  si le port n'est pas 25565, tous deux commentés « Géré par AstraPanel ». L'adresse publique est relue toutes
  les 5 minutes : si elle change, les enregistrements suivent. Mode « jeton » : enregistrements à créer à la main
  (guide affiché dans le panel).
- Chaque application est un processus lancé par le panel dans son propre groupe de processus (arrêt propre de tout
  l'arbre, `npm start` compris), avec redémarrage automatique et backoff en cas de plantage.
- Les sites reçoivent leur port dans `PORT`. Le tunnel Cloudflare, lancé en même temps que le panel, redirige chaque
  domaine vers le bon port.
- Le panel tourne sans privilèges. Pour se mettre à jour, il crée `data/update-request` : une unité systemd `.path`
  lance alors `astrapanel-update` en root, qui télécharge la branche `AstraPanel-Latest` et relance `install.sh`.
  Même principe pour redémarrer ou éteindre la machine (Paramètres → Hardware) : `data/reboot-request` (JSON avec
  `action` : `reboot` ou `poweroff`, et l'identifiant du démarrage en cours) → `astrapanel-reboot`.
- Shell (Paramètres → Shell, administrateurs) : WebSocket `/api/terminal/ws` (`src/http/ws.js`, RFC 6455 sans
  dépendance ; cookie de session, même origine exigée). Le panel se connecte au socket `/run/astrapanel-shell.sock`
  (`astrapanel-shell.socket`, root, `Accept=yes`) : `deploy/shell.py` (root) vérifie avec `SO_PEERCRED` que l'appelant
  est le processus principal du service `astrapanel` (pas une application, qui a pourtant le même compte), ouvre un
  pseudo-terminal, prend le compte du panel et lance `bash -l`. Échanges : une ligne JSON `{cols, rows}`, réponse
  `ok` (ou `erreur : …`), puis sortie brute ; vers le shell, des trames `d` (texte tapé) et `r` (taille) préfixées
  de leur longueur sur 4 octets. Ce shell n'hérite pas du `NoNewPrivileges` du panel : `sudo` y fonctionne grâce à
  `/etc/sudoers.d/astrapanel` (`NOPASSWD`), alors que le panel et les applications qu'il lance ne peuvent pas s'en
  servir. Sans le service (développement), le panel lance lui-même le shell, sans sudo
  (`src/terminal/console-pty.py` avec `python3 -I`, à défaut `script`). Côté navigateur, `public/js/terminal.js`
  émule un terminal xterm (couleurs 16/256/24 bits, écran alternatif, zones de défilement, touches, collage). L'onglet
  ne défile pas : la hauteur du terminal suit la fenêtre (`ResizeObserver` sur `.window-body`, classe `no-scroll`),
  seul le terminal défile (au-dessous de 160 px, la page redevient défilante).
- Statistiques des NAS (`src/nas-stats.js`) : `du` en priorité basse, un point par heure gardé 30 jours ; en direct
  (`?live=1`, onglet ouvert) une mesure toutes les 5 s au plus, espacée de 20 fois la durée de la mesure précédente
  sur un gros NAS ; ces mesures restent en mémoire une heure.
- Compte Master : `master: true` sur le compte créé à l'installation (ou, au démarrage, sur le plus ancien
  administrateur s'il n'y en a pas) ; ni suppression, ni changement de grade, ni modification par un autre compte.
- Interface : JavaScript natif, sans build. Chaque page a son adresse, sans `#` (History API) : `/home`,
  `/apps/<id>/<onglet>`, `/settings/<onglet>`, `/storage/…`, `/aide/…` ; le serveur renvoie `index.html` pour ces
  adresses (`src/http/panel-assets.js`) et `public/js/router.js` affiche la bonne page. Les anciennes adresses
  `/#/…` sont converties.
- Ports de la box (`src/nat/`) : détection de la box et de l'opérateur (`/api_version` de la Freebox, recherche SSDP
  UPnP, nom inverse de l'adresse IP publique), puis redirections tenues à jour toutes les 5 minutes vers l'adresse
  locale de la machine : API Freebox OS (`freebox.js` : autorisation validée sur la box, une seule session
  HMAC-SHA1 gardée et réutilisée — rouverte seulement si la box l'a fermée ou sur « Vérifier » —, `fw/redir/`,
  HTTPS avec les certificats racine de Free `freebox-ca.pem` ; IPv4 partagée : plage de ports de
  `connection/` mémorisée dans `settings.ports.portRange`, seuls ports attribués et acceptés pour les serveurs de
  jeux et les redirections), UPnP IGD (`upnp.js` : SOAP
  `AddPortMapping`…), ou guide manuel. Ports voulus : serveurs de jeux + `settings.ports.rules` ; les redirections du
  panel portent le commentaire « AstraPanel · … », les autres ne sont jamais touchées. Le jeton d'application de la
  Freebox reste dans `db.json`, jamais renvoyé au navigateur.
- Disques (`src/disks.js`, onglet Stockage) : lsblk, classement (système, monté, à formater…) ; un disque de
  capacité nulle reste affiché (`noCapacity`, jamais formatable), seul un lecteur amovible vide est ignoré.
  `hiddenDisks()` lit sysfs (`ASTRA_SYSFS`, `/sys` par défaut) pour les disques que lsblk ne voit pas : contrôleur NVMe
  sans espace de noms (`/sys/class/nvme/nvmeX` sans `nvmeXnY`, ex. Optane remis à zéro), NVMe caché par Intel RST
  (`remapped_nvme` du pilote ahci, contrôleur RAID Intel de classe `0x0104`), contrôleur NVMe sans pilote ; renvoyés
  dans `GET /api/disks` (`hidden`) et `GET /api/hardware` (`hiddenDisks`, avec la liste `disks`). Formatage et montage
  par l'outil root `deploy/disk.mjs` (`astrapanel-disk.path` / `.service`) : le panel écrit `data/disk-request`,
  l'outil revérifie tout avec lsblk (jamais un disque système : partition montée hors de `/mnt` ou `/media`, ou
  mémoire d'échange), puis GPT + ext4, ligne `/etc/fstab` par UUID avec `nofail`, montage dans
  `/mnt/astrapanel/<nom>`, dossier `astrapanel` au panel ; avancement dans `data/disk-status.json`.
- Emplacement des applications : `settings.appDirs` (bots, sites, serveurs) pour les nouvelles applications ;
  `app.base` pour chacune (vide : `data/apps`) ; `POST /api/apps/:id/move` copie le dossier (application arrêtée puis
  relancée).
- SFTP (`src/sftp/`) : serveur SSH écrit avec `node:crypto` (curve25519-sha256, clé d'hôte ed25519 dans
  `data/sftp_host_ed25519.pem`, aes-gcm ou aes-ctr + hmac-sha2), mot de passe du compte, identifiant
  `pseudo.application`, SFTP v3 limité au dossier de l'application (`resolveInside`, liens symboliques non créés).
  Testé avec le client OpenSSH (`test/sftp.test.js`). Domaine pour Internet (`settings.sftp.domain`) : route
  `kind: 'sftp'` du tunnel, enregistrement `A` « DNS uniquement » comme un serveur Minecraft (sans `SRV`), et ligne
  « SFTP du panel » dans la gestion des ports de la box. Le port suit la plage de la box comme les serveurs :
  `sftp.fitPort()` (au démarrage et via `ports.onRangeChange` quand la plage change) choisit un port libre de la
  plage (`50000 + port % 10000`, soit 52022, sinon le premier libre) ; `PATCH /api/sftp` refuse un port hors plage.
  Côté interface, `sftpAddress()` (`public/js/sftp-ui.js`) donne l'hôte `sftp://…` et l'adresse
  `sftp://pseudo.app@hôte:port/` du bouton « Connexion directe », ouverte par le logiciel SFTP du système.
- Lecteur réseau (`src/webdav.js`) : WebDAV (RFC 4918, classes 1 et 2) sous `/dav/<application>/` sur le port du
  panel, donc en HTTPS par le tunnel Cloudflare (Windows n'accepte l'authentification Basic qu'en HTTPS). Pseudo et
  mot de passe du compte ; mot de passe vérifié une fois puis gardé 10 min (clé HMAC des identifiants, invalidée si
  le hash du compte change), 10 essais par IP / 15 min (`checkRateLimit('dav:ip')`). Même confinement que le
  gestionnaire (`resolveInside`) ; `PUT` écrit un fichier temporaire `.~astrapanel-*.part` puis le renomme (jamais à
  travers un lien) ; `COPY`/`MOVE` gardent les liens tels quels (`verbatimSymlinks`) ; `LOCK` accordé sans être imposé
  (Windows et Office le demandent) ; `PROPPATCH` applique `Win32LastModifiedTime` ; `quota-available-bytes` vient de
  `statfs`. Les fichiers sont toujours servis en `application/octet-stream` + `attachment` + CSP `sandbox` : aucun
  fichier d'application ne s'exécute sur le domaine du panel. `OPTIONS` et `PROPFIND` sur `/` répondent aussi
  (Windows interroge la racine du site). Interface : `public/js/webdav-ui.js` ; réglage `settings.webdav.enabled` ;
  `public/lecteur-reseau-windows.reg` règle le client WebDAV de Windows (`WebClient\Parameters`) :
  `FileSizeLimitInBytes` 4 Go, `SendReceiveTimeoutInSec` 3600 s (60 s par défaut : un gros `PUT` était abandonné) et
  `BasicAuthLevel` 1 (valeur de Windows : Basic seulement en HTTPS). Mesuré : 1 Go envoyé en `PUT` directement au
  panel en 2 s, mémoire stable.
- Accès direct du lecteur réseau (`src/webdav-direct.js`, `src/acme.js`) : serveur HTTPS à part (`settings.webdav`
  `domain`, `port`, gardé dans la plage de la box par `fitPort()` comme le SFTP) qui ne sert que `/dav`, sans
  Cloudflare ni sa limite de 100 Mo par requête. Deux noms : `<domaine>` (route `kind: 'webdav'`, `A` vers l'IP
  publique, ligne « webdav » des ports de la box) et `local.<domaine>` (route `kind: 'webdav-local'`, `A` vers l'IP
  locale de la machine, `firstLanIpv4()`, pour rester rapide à la maison sans dépendre du NAT loopback de la box ;
  resynchronisé quand l'IP locale change). Certificat Let's Encrypt pour les deux noms, client ACME sans dépendance
  (`src/acme.js` : JWS ES256, CSR en DER, défi dns-01 posé par l'API Cloudflare avec `tunnel.setTxt` / `removeTxt`,
  puis attente de la propagation sur 1.1.1.1 et 8.8.8.8) ; il faut donc le tunnel en mode « Géré depuis le panel ».
  Compte ACME sans e-mail. Clés et certificat dans `data/webdav-tls/` (0600), état dans `settings.webdav.cert` ;
  renouvellement au dernier tiers de validité (vérifié toutes les 12 h), nouvel essai après 1 h, 6 h puis 24 h.
  `ASTRA_ACME_DIRECTORY` change de serveur ACME, `ASTRA_ACME_DNS_WAIT` remplace l'attente DNS (tests).
  `GET /api/webdav` donne `direct` et `directLocal` (adresses `https://…:<port>/dav/`) dès que le serveur tourne, et
  `directPending` pendant la demande ; `GET /api/webdav/direct` (état complet), `PATCH /api/webdav` (`domain`,
  `port`), `POST /api/webdav/cert` (nouvelle demande). Les deux noms sont réservés au lecteur réseau
  (`assertDomainsFree`).
- Types d'applications (`src/apps/manager.js`) : `bot`, `node`, `static`, `minecraft`, `fivem` (serveurs de jeux :
  `GAME_TYPES`, `isGame`) et `nas` (sans processus : `hasProcess`, ni console, ni démarrage, ni variables, ni
  déploiement). L'interface les présente comme « Serveur de jeu » puis le choix du jeu.
- Forge (`src/apps/minecraft.js`) : versions d'après `promotions_slim.json` (version conseillée, sinon la plus
  récente, Minecraft ≥ 1.12), installateur `maven.minecraftforge.net` (empreinte `.sha1`) lancé avec
  `--installServer` ; lancement par `@libraries/…/unix_args.txt` (1.17+) ou le jar `forge-<mc>-<forge>.jar`
  (`forgeLaunch`, gardé dans `app.mcInstalled.launch`). Variables `ASTRA_FORGE_PROMOS`, `ASTRA_FORGE_MAVEN`.
- FiveM (`src/apps/fivem.js`) : FXServer Linux (x86-64 seulement, `fivemSupported`) d'après
  `changelogs-live.fivem.net/api/changelog/versions/linux/server` (`recommended_download` / `latest_download`),
  extrait dans `server/`. Mode txAdmin : `run.sh` avec `TXHOST_DATA_PATH` (`txData/`), `TXHOST_TXA_PORT` (premier
  port attitré), `TXHOST_FXS_PORT` (port du jeu), `TXHOST_MAX_SLOTS`, `TXHOST_DEFAULT_CFXKEY`. Mode server.cfg :
  `run.sh +exec server.cfg` dans `server-data/` (ressources de `cfx-server-data`), lignes `endpoint_add_*`,
  `sv_licenseKey`, `sv_hostname`, `sv_maxclients` réécrites à chaque démarrage (`writeServerCfg`). Le jeu est ouvert
  dans la box en TCP et UDP ; son domaine est « DNS uniquement » (`kind: 'fivem'`, sans SRV). Arrêt : `quit`
  (server.cfg) ou SIGTERM. Variables `ASTRA_FIVEM_API`, `ASTRA_FIVEM_DATA`.
- Bases de données (`src/apps/database.js`) : types `mongodb`, `mysql` et `mariadb` (`isSqlDb` : MySQL et MariaDB),
  créés vides (`source: 'empty'`), rangés
  avec les serveurs (`appDirs.servers`). Réglages `app.db` (`series` fixée à la création, `access` `local` | `lan`,
  `cacheMb` de 128 Mo à la mémoire de la machine, `cleanDatabase`) ; mot de passe d'`admin` dans `app.db.password` et
  secret interne du panel dans `app.dbSecret`, jamais renvoyés par `serialize` : seul `GET /api/apps/:id/database`
  (droit `env`) donne les identifiants. Port habituel (27017, 3306 pour MySQL et MariaDB) ou le suivant libre
  (`allocateDbPort`), jamais
  ouvert dans la box ni publié sur un domaine.
  - Programme : MongoDB d'après `downloads.mongodb.org/current.json` (édition `targeted`, cible choisie d'après
    `/etc/os-release` par `mongoTargets` : Ubuntu, Debian puis l'Ubuntu de même époque sur ARM, RHEL ; versions 5+
    seulement avec AVX ou ARMv8.2 `atomics`, `mongoCpuOk`), empreinte SHA-256, seul `bin/mongod` extrait. MySQL
    (`dev.mysql.com` refuse les programmes : 403) : séries LTS d'après les composants `mysql-X.Y-lts` du dépôt apt
    officiel (`repo.mysql.com/apt/debian/dists/trixie/Release`), version d'après le paquet
    `mysql-community-server-core` de chaque `Packages` (`mysqlPackageVersion`), archive « Linux - Generic » sur
    `cdn.mysql.com/Downloads/MySQL-X.Y/` (`mysqlArchiveNames` : glibc 2.28 puis 2.17 selon la glibc de la machine,
    `minimal` puis complète ; la première dont le fichier `.md5` existe), empreinte MD5, sans `mysql-test`, `docs`,
    `man`, `include` ni binaires de débogage. MariaDB : séries « Long Term Support » stables de l'API
    `downloads.mariadb.org/rest-api/mariadb/`, puis `…/<série>/latest/` : archive `mariadb-<v>-linux-<arch>.tar.gz`
    ou `-linux-systemd-` (`mariadbArchive` ; x86-64 seulement, MariaDB n'en publie pas pour ARM), empreinte SHA-256,
    sans `mariadb-test`, `sql-bench`, `docs`, `man`, `include` ni `ha_rocksdb.so`. Un dossier par version,
    `data/runtime/<moteur>-<version>`, partagé (`ensureServer`, une installation à la fois par version) et supprimé
    quand plus aucune base ne l'utilise ni ne l'exécute (`pruneRuntimes`). Bibliothèques manquantes (`ldd`) :
    `apt-get download` + `dpkg-deb -x` dans `data/runtime/libs` (`LD_LIBRARY_PATH`) pour `libaio` (`libaio1t64` sur
    Ubuntu 24.04), `libnuma`, `libtinfo`, `libncurses` ; sinon erreur avec la commande `sudo apt install` à lancer.
    Erreurs de liste des versions en 503, jamais 502 : Cloudflare remplace les réponses 502 par sa propre page, sans
    le message (même règle pour Minecraft, le tunnel et l'UPnP).
  - Dossier privé `data/databases/<id>` (0700) : `init.sql` (0600), socket MySQL / MariaDB (dans `/tmp` si le chemin dépasse
    100 caractères), `client.cnf` le temps d'une requête, `fichiers/` (`secure_file_priv`).
  - MySQL : `mysqld --initialize-insecure` une fois (dossier `data/`), puis à chaque démarrage `--defaults-file=my.cnf`
    (modifiable, écrit une fois) et, par-dessus, `--port`, `--bind-address` (`127.0.0.1` et `::1`, ou `*`),
    `--socket`, `--init-file`, `--mysqlx=OFF`, `--partial-revokes=ON`, `--skip-name-resolve=ON`,
    `--innodb-buffer-pool-size`. `init.sql` (`mysqlInitSql`) refixe le mot de passe de `root` (secret interne) et
    d'`admin`@`%`, donne à `admin` les droits sur les données `ON *.* WITH GRANT OPTION` (sans `FILE`, `SUPER`,
    `CREATE USER`, `PROCESS`, `SHUTDOWN`…) et les lui retire sur `mysql.*` et `sys.*` (révocations partielles) : il
    ne peut pas se donner les droits de root. Requêtes du panel (liste et création des bases) : client `bin/mysql`
    en root par le socket. Journaux mis en forme par `formatMysqlLog`.
  - MariaDB : `scripts/mariadb-install-db --no-defaults --auth-root-authentication-method=normal --skip-test-db` une
    fois (sortie tue sauf erreurs), puis `bin/mariadbd` avec les mêmes options que MySQL sauf `--mysqlx` et
    `--partial-revokes` (absents de MariaDB). `init.sql` (`mariadbInitSql`, une commande par ligne) refixe le mot de
    passe de `root`@`localhost`, supprime les comptes root sans mot de passe créés par l'installation (`127.0.0.1`,
    `::1`, nom de la machine : boucle `BEGIN NOT ATOMIC FOR … DROP USER`), puis remet les droits d'`admin`@`%` à
    zéro : `ALL PRIVILEGES ON \`%\`.*` (aucun droit global, pas de `GRANT OPTION`) et `SHOW VIEW` sur `mysql` et
    `sys` (MariaDB retient la ligne de `mysql.db` la plus précise, pas la somme : `admin` ne lit ni n'écrit les
    tables système). Client `bin/mariadb` (il répète la requête fautive avant `ERROR …` : seule cette ligne est
    gardée). Journaux par `formatMariadbLog` (notes d'InnoDB tues ; démarrage, prêt, arrêt en français).
  - MongoDB : `mongod --auth --nounixsocket --bind_ip 127.0.0.1,::1` (ou `--bind_ip_all`)
    `--wiredTigerCacheSizeGB`, `GLIBC_TUNABLES=glibc.pthread.rseq=0`. Client sans dépendance (`src/apps/mongo-wire.js` :
    OP_MSG, BSON, SCRAM-SHA-256 avec vérification de la signature du serveur). Après chaque démarrage,
    `ensureMongoUsers` crée le compte interne `astrapanel` (rôle root, exception « localhost » du premier compte) puis
    crée `admin` ou réaligne son mot de passe. Journaux JSON de mongod rendus lisibles par `formatMongoLog` (étapes,
    avertissements et erreurs ; le reste est tu).
  - Arrêt : SIGTERM puis SIGKILL après 60 s (`DB_STOP_TIMEOUT`, sous les 90 s de `TimeoutStopSec`). Pas d'entrée
    standard, de tâche autre que `deploy` ni d'import d'archive. Un changement de port, d'accès ou de cache redémarre
    la base. Nouveau mot de passe (`POST /api/apps/:id/database/password`, droit `settings`) : `updateUser` en direct
    (MongoDB), redémarrage (MySQL, MariaDB). Variables de test : `ASTRA_MONGODB_VERSIONS`, `ASTRA_MYSQL_REPO`,
    `ASTRA_MYSQL_CDN`, `ASTRA_MARIADB_API`, `ASTRA_OS_RELEASE`, `ASTRA_CPUINFO`.
- Ports attitrés : `app.extraPorts` (15 × `{ port, label, proto, open }`), bloc libre de préférence juste après le
  port du serveur (`allocateExtraPorts`, jamais 30120 ni un port d'une autre application, du SFTP ou d'une
  redirection), réservé au démarrage pour les serveurs plus anciens (`ensureExtraPorts`). `usedPorts()` les compte pour
  toute attribution. Entrées `kind: 'extra'` de `ports.desired()`, fermées tant que `open` est faux
  (`PATCH /api/ports/extra`) ; description et protocole par `PATCH /api/apps/:id/ports`. Variable
  `ASTRA_EXTRA_PORTS` donnée au serveur.
  Ouverture par l'utilisateur : `PATCH /api/apps/:id/ports/open` (droit `settings`) ; fermeture forcée par un
  administrateur : `PATCH /api/ports/extra` met `blocked` (port attitré) ou `app.portBlocked` (port du jeu, plus
  `settings.ports.skip`) : l'utilisateur reçoit 403 tant qu'un administrateur n'a pas rouvert. Sous-domaine web :
  `extraPorts[].web` (nom complet) publié comme une route HTTP du tunnel vers `localhost:port` ; FiveM : premier
  port en `webAuto` (`webHostFor('txadmin', domaine)` → `txadmin-rp.zone`, un seul niveau sous la zone pour le
  certificat Universal SSL), recalculé quand le domaine change. `domainOwner()` (`src/domains.js`) compte ces noms
  comme pris.
- Vérification d'un domaine : `GET /api/domains/check?name=&app=&kind=http|dns&for=` : utilisé dans le panel
  (`domainOwner`, nom d'application caché si le compte n'y a pas accès), zone absente du compte Cloudflare ou
  enregistrement DNS existant non créé par le panel (`tunnel.checkDomain`, zones gardées 5 min), deux niveaux de
  sous-domaine pour une route HTTPS (`deepSubdomain`).
- Domaine obligatoire : `user.perms.requireDomain` vérifié à la création et sur `PATCH /api/apps/:id` (sites et
  serveurs de jeu).
- NAS : `app.quota` (octets) fixé à la création (`quotaGb`, au plus la place libre du disque, `GET /api/nas/space`),
  jamais modifiable. Place utilisée : `du` gardé 30 s et ajusté à chaque écriture (`usedBytes`, `noteUsage`) ;
  refus 507 dans les routes de fichiers (envoi limité à la place restante, texte, copie, compression ; extraction
  retirée si elle dépasse), le lecteur réseau (`Content-Length` puis octets reçus) et le SFTP (croissance des
  fichiers à chaque `WRITE`).
- Champs numériques : `public/js/main.js` ramène toute saisie au-dessus de `max` au maximum (et sous `min` en quittant
  le champ) ; la mémoire d'un serveur Minecraft est bornée par la machine et `perms.maxServerRam`.
  `/api/minecraft/versions` renvoie toujours la mémoire et les cœurs, même si la liste des versions est injoignable.
- Permissions (`src/perms.js`) : `user.perms` (`createTypes`, `maxApps`, `maxServers`, `maxServerRam`, `maxServerCores`
  (vérifié à la création et à la modification, et appliqué au lancement par `effectiveCores` d'après le créateur),
  `remoteFiles`, `systemStats`, `deleteOwn` ; par défaut tout permis, comme avant) et `app.memberPerms[userId]`
  (`console`, `control`, `files`, `env`, `deploy`, `settings`, `stats` ; tout par défaut). `server.js` vérifie le
  droit demandé par la route (`routePerm`), `PATCH /api/apps/:id` celui des champs (`fieldsPerms`) ; SFTP et
  lecteur réseau demandent `files` et `remoteFiles`. `serialize(app, user)` ajoute `access` (droits du compte) pour
  masquer les onglets ; `memberPerms` n'est jamais renvoyé. Créateur et administrateurs : tous les droits. La liste
  des membres (ajout, retrait, droits : `/api/apps/:id/members`) n'est modifiable que par un administrateur
  (`canManageMembers`, 403 pour le créateur comme pour les membres).
- NAS : statistiques de stockage (`src/nas-stats.js`) : `du -s -B1` et `du --inodes` en priorité basse toutes les
  heures, 30 jours dans `data/nas-stats.json`, espace libre par `statfs` (`GET /api/apps/:id/storage-stats`).
- Statistiques de la machine (`/stats`, `public/js/pages/stats.js`) : points `[t, cpu, temp, mem, reçu, envoyé]`
  (`src/metrics.js`), débit réseau d'après `/proc/net/dev` sans les interfaces virtuelles (`networkBytes`).
  `GET /api/system/metrics` demande `systemStats`. Aperçu au survol (`public/js/app-peek.js`) : 500 ms sur une
  application, puis `GET /api/apps/:id/metrics?range=1h` (gardé 15 s).
- Apparence : fond uni (`--wall-1` → `--wall-2`, sans la couleur d'accent). Fond animé (`prefs.wallpaper = 'waves'`,
  `PATCH /api/account/preferences`, valeurs `plain` / `waves`) : `syncWallpaper()` (`public/js/theme.js`) pose un
  canevas fixe `.wall-waves` sous le panel une fois la session ouverte (`body.os`), animé par `startWaves`
  (`public/js/waves.js`, 30 images/s, intensité 0,75), retiré au retour au fond uni ou à la déconnexion. Mesures :
  couleurs fixes `--m-cpu`, `--m-mem`, `--m-disk`, `--m-net-in`, `--m-net-out` (jauges, courbes `data-series`,
  barres des tuiles, aperçu au survol), indépendantes de l'accent. Changement de thème en fondu par
  `document.startViewTransition` (sinon classe `theme-anim`), sans animation au chargement ni avec
  `prefers-reduced-motion`.
- Disque d'une application débranché : un fichier repère (`<montage>/astrapanel/.disque-astrapanel`, posé par le
  panel quand le disque est vraiment monté) prouve sa présence. Vérifié toutes les 5 s (`checkStorage`) : sans lui,
  l'application est arrêtée et mise en pause (`runtime.paused`, `desired` inchangé) ; démarrage, tâches, import,
  fichiers et SFTP sont refusés (`assertStorage`), pour ne jamais rien écrire sur le point de montage vide. Retour
  du repère : reprise. Dossier retrouvé sur un autre disque monté (`<montage>/astrapanel/apps/<id>`) : `app.base`
  corrigé. Disque rebranché (même UUID que dans `/etc/fstab`, pas monté) : remontage demandé au service root, qui
  réutilise le point de montage inscrit pour cet UUID.
- Stockage : chaque application est rattachée à la partition dont le point de montage contient son dossier (le plus
  précis) ; d'où les tags Bots / Sites / Serveurs des disques. Jauge du tableau de bord : tous les disques montés
  additionnés (`allDisks`, `src/system.js`).
- Domaines des applications : `GET /api/domains` propose les zones Cloudflare (mode « Géré depuis le panel ») et les
  domaines déjà utilisés ; l'interface compose sous-domaine + domaine (`public/js/domain-picker.js`). Le texte resté
  dans le champ sans « + » est ajouté à l'envoi du formulaire (`commitPendingDomains(form)`, mêmes vérifications que
  « + » ; refusé : erreur sous le champ, rien n'est envoyé). Champ sur une colonne (`.domain-field`), toute la largeur
  dans une carte étroite (requête de conteneur `domain-form`).
- Liste des applications : un dossier par créateur (`<details class="side-owner">`, `groupByOwner()` de
  `public/js/ui.js` : le compte connecté d'abord, puis les autres par pseudo, les comptes supprimés à la fin ;
  dossiers fermés dans `localStorage`, clé `astra.sideClosed.<id du compte>`), puis par catégorie (`APP_GROUPS` :
  bots, sites, serveurs, bases de données, NAS) avec leur nombre, puis dans l'ordre choisi par glisser-déposer
  (`public/js/sortable.js` : souris, appui long au toucher, Alt + flèches ; une application ne bouge que dans sa
  catégorie de son dossier). `serialize()` ajoute `owner` (`{ id, username, avatar }`, ou `{ id, username: null,
  deleted: true }`). Tableau de bord : une section par créateur dès qu'il y en a plusieurs ; recherche (Ctrl + K) :
  pseudo du créateur des applications des autres comptes. L'ordre est propre à chaque compte : `prefs.appOrder`
  (identifiants des applications), enregistré par `PATCH /api/account/preferences` ; `sortedApps()` de
  `public/js/state.js` l'applique partout (panneau latéral, tuiles du tableau de bord, recherche).
- Bots Python (`src/apps/python.js`) : `app.lang` (`node` par défaut, ou `python`, bots seulement, modifiable).
  Commandes par défaut `python3 main.py` et `pip install -r requirements.txt`. Installation (`pyInstall`) : ignorée
  si la commande cite `requirements.txt` et qu'il manque ; sinon `.venv` créé au besoin (`python3 -m venv --clear
  .venv`, refait s'il manque `bin/python3` ou `pyvenv.cfg`), puis la commande. `appEnv()` d'un bot Python : `.venv/bin`
  en tête du `PATH`, `VIRTUAL_ENV`, `PYTHONUNBUFFERED=1`, `PYTHONIOENCODING=utf-8`, `PIP_DISABLE_PIP_VERSION_CHECK=1`,
  `PIP_NO_INPUT=1` (les variables de l'application passent devant). Au lancement : refus si `python3` est introuvable
  (ni `.venv`, ni système), ou si le script de la commande (`startScript()`) n'existe pas ; avertissement si
  `requirements.txt` existe sans `.venv`. `install.sh` installe `python3-venv` et `python3-pip`.
- Les données sont dans `/opt/astrapanel/data` : `db.json` (configuration), `apps/<id>/` (fichiers des applis),
  `logs/` (journaux avec rotation, couleurs des applications comprises), `metrics.json` et `app-metrics.json`
  (historique des graphiques), `bin/cloudflared`.

## Développement

Node.js 20 ou plus suffit, sans aucun `npm install` :

```bash
npm run dev
```

Le panel démarre sur `http://localhost:8080` avec ses données dans `./data` ; le jeton de première connexion
s'affiche dans le terminal. Variables utiles : `ASTRA_PORT` (ou `PORT`), `ASTRA_DATA_DIR`, `ASTRA_HOST`.

Le panel ne démarre jamais comme application d'un AstraPanel (variable `ASTRA_APP_ID` présente), et un seul panel
tourne par dossier de données (verrou `data/panel.pid`) : voir « Sécurité ».

```bash
npm test
```

```
src/
  server.js          serveur HTTP, routes, arrêt propre
  auth.js            comptes et grades (scrypt), sessions signées, limitation des tentatives
  domains.js         validation des noms de domaine
  tunnel.js          tunnel Cloudflare : cloudflared, API (tunnel, ingress, DNS)
  update.js          suivi de la branche AstraPanel-Latest, demande de mise à jour
  audit.js           journal d'activité (qui a fait quoi, quand)
  hardware.js        informations sur la machine, demande de redémarrage
  version.js         numéros de version (+0.0.1) et noms des branches
  metrics.js         historique CPU / température / RAM (1 h, 12 h, 24 h, 3 j, 7 j)
  storage.js         disques et analyse de l'espace occupé
  system.js          statistiques de la machine
  apps/manager.js    cycle de vie des applis : démarrage, plantages, déploiements
  apps/files.js      opérations sur les fichiers (confinées au dossier de l'app)
  apps/logs.js       journaux en mémoire + fichiers avec rotation
  routes/            API REST (/api/...) et webhook (/hooks/...)
public/              interface web (JavaScript natif, sans build)
runtime/             serveur de fichiers statiques utilisé par les sites statiques
templates/           modèles de départ (bot Discord, site Node.js, site statique), via l'API
deploy/              services systemd, scripts de mise à jour (update.sh) et de redémarrage (reboot.sh)
scripts/             publication d'une nouvelle version (nouvelle-version.sh)
install.sh           installation / mise à jour sur la machine
```

## Sécurité

- Le code du panel appartient à `root` et le service tourne sous l'utilisateur sans privilèges `astrapanel`,
  avec un service systemd durci (`ProtectSystem`, `NoNewPrivileges`).
- Mots de passe hachés avec scrypt, cookies `HttpOnly` + `SameSite=Strict`, protection CSRF, limitation des
  tentatives de connexion, jeton à usage unique pour créer le premier compte.
- Grades : seules les routes d'administration (paramètres, utilisateurs, stockage, mises à jour, tunnel, suppression
  d'applications) sont réservées aux administrateurs. L'accès à chaque application est vérifié côté serveur pour
  toutes ses routes : un utilisateur absent de sa liste reçoit « application introuvable ». Un utilisateur peut tout
  de même exécuter du code via ses applications : ne donnez de compte qu'à des personnes de confiance.
- Le gestionnaire de fichiers ne sort jamais du dossier de l'application et ne suit pas les liens symboliques qui
  pointent ailleurs ; les fichiers affichés en aperçu sont servis avec une politique CSP « sandbox ».
- Le service de mise à jour ne télécharge que le dépôt enregistré à l'installation (fichier appartenant à root) et
  installe toujours `AstraPanel-Latest`. Le service de redémarrage n'accepte qu'une demande du démarrage en cours.
- Journal d'activité : chaque action est enregistrée avec le compte et l'adresse IP, sans mot de passe, jeton ni
  valeur de variable.
- **Un seul panel, jamais lancé par une application.** Une commande `npm start` (ou pnpm, yarn) dans un dossier
  d'application sans `package.json` ferait remonter npm jusqu'au `package.json` du panel (`/opt/astrapanel`) : un
  second panel démarrerait sur les mêmes données et relancerait les applications, donc de nouveau `npm start`… Trois
  garde-fous l'empêchent : le gestionnaire refuse de lancer une commande npm sans `package.json` dans le dossier de
  l'application (et ignore un build npm dans ce cas) ; le panel refuse de démarrer quand `ASTRA_APP_ID` (donnée à
  toutes les applications) est présente, et l'application concernée est alors arrêtée sans relance ; enfin le verrou
  `data/panel.pid` empêche deux panels de tourner sur le même dossier de données.
- **Bases de données** : elles n'écoutent que sur la machine (ou le réseau local si on le choisit), jamais via la box ni
  le tunnel. Le compte `admin` montré dans le panel n'a aucun droit sur les tables système (MySQL, MariaDB) ; le compte
  interne du panel n'est jamais affiché. Comme toute application, leurs fichiers sont lisibles par les autres
  applications (même utilisateur système).
- **Toutes les applications tournent sous le même utilisateur** : une application peut lire les fichiers des
  autres et la configuration du panel. N'hébergez que du code en lequel vous avez confiance.
- N'ouvrez jamais le port 8080 sur votre box : pour administrer à distance, utilisez le domaine du panel via le
  tunnel Cloudflare, ou un VPN.
