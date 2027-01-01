# Tutoriel : héberger vos sites, bots Discord et serveurs Minecraft sur votre propre machine avec AstraPanel

Ce guide part de zéro : vous préparez une machine Linux, installez AstraPanel, lancez votre premier bot Discord et
votre premier site, puis mettez le tout en ligne avec votre nom de domaine en HTTPS. Comptez environ une heure.

AstraPanel fonctionne sur **n'importe quelle machine Linux** : ancien ordinateur, mini-PC, serveur à la maison, carte
ARM ou serveur loué (VPS) chez un hébergeur.

## Sommaire

1. [Ce dont vous avez besoin](#1-ce-dont-vous-avez-besoin)
2. [Préparer la machine](#2-préparer-la-machine)
3. [Se connecter en SSH](#3-se-connecter-en-ssh)
4. [Donner une adresse IP fixe à la machine](#4-donner-une-adresse-ip-fixe-à-la-machine)
5. [Installer AstraPanel](#5-installer-astrapanel)
6. [Première connexion et tableau de bord](#6-première-connexion-et-tableau-de-bord)
7. [Héberger un bot Discord](#7-héberger-un-bot-discord)
8. [Héberger un site web](#8-héberger-un-site-web)
9. [Héberger un serveur de jeu (Minecraft, FiveM)](#9-héberger-un-serveur-de-jeu-minecraft-fivem)
10. [Héberger une base de données (MongoDB, MySQL, MariaDB)](#10-héberger-une-base-de-données-mongodb-mysql-mariadb)
11. [Gérer les fichiers d'une application](#11-gérer-les-fichiers-dune-application)
12. [Mettre vos sites en ligne sur Internet](#12-mettre-vos-sites-en-ligne-sur-internet)
13. [Déploiement automatique depuis GitHub](#13-déploiement-automatique-depuis-github)
14. [Utilisateurs et grades](#14-utilisateurs-et-grades)
15. [Sécuriser la machine](#15-sécuriser-la-machine)
16. [Entretien : mises à jour, sauvegardes, journaux](#16-entretien--mises-à-jour-sauvegardes-journaux)
17. [Dépannage](#17-dépannage)

---

## 1. Ce dont vous avez besoin

| Élément | Recommandation |
| --- | --- |
| Une machine | Ordinateur, mini-PC, serveur, carte ARM 64 bits ou VPS. Processeur **x86-64 ou ARM 64 bits**. |
| Système | Une distribution Linux avec **apt** et **systemd** : **Debian 12+**, **Ubuntu 22.04+** ou une dérivée (Linux Mint, Armbian…). Une version serveur, sans bureau, laisse plus de mémoire à vos applications. |
| Mémoire | 2 Go de RAM pour quelques bots, 4 Go pour plusieurs bots et sites, davantage si vous hébergez beaucoup de sites. Un serveur Minecraft demande à lui seul 2 à 4 Go. |
| Stockage | 16 Go libres minimum ; un **SSD** est plus rapide et plus fiable pour une machine allumée en permanence. |
| Réseau | Un câble Ethernet relié à votre box (plus stable que le Wi-Fi), ou la connexion de votre VPS. |
| Un ordinateur | Pour vous connecter à la machine en SSH et utiliser le panel depuis votre navigateur. |

Pour la mise en ligne (étape 12), il vous faudra aussi un **nom de domaine** (une dizaine d'euros par an chez
OVHcloud, Gandi, Infomaniak, Cloudflare…). Les sous-domaines gratuits de type DuckDNS ne conviennent pas.

## 2. Préparer la machine

**Machine à la maison.** Installez **Debian** ([debian.org](https://www.debian.org/)) ou **Ubuntu Server**
([ubuntu.com/download/server](https://ubuntu.com/download/server)) depuis une clé USB d'installation. Pendant
l'installation :

- **Nom de la machine** : par exemple `astrapanel` ;
- **Compte utilisateur** : un nom (par exemple `admin`) et un mot de passe solide ; ce compte doit pouvoir utiliser
  `sudo` ;
- **Logiciels** : cochez **serveur SSH** (« OpenSSH server » sous Ubuntu) ; l'environnement de bureau est facultatif.

Si la machine a déjà un système Linux compatible (voir le tableau ci-dessus), gardez-le : il suffit que SSH soit
activé. Pour une carte ARM, utilisez l'image officielle 64 bits de son fabricant.

**Serveur loué (VPS).** Choisissez **Debian 12** ou **Ubuntu 24.04** à la commande : l'hébergeur vous donne
l'adresse IP du serveur et un accès SSH.

Laissez la machine branchée sur le réseau et allumée : elle hébergera vos sites et vos bots 24 h/24.

## 3. Se connecter en SSH

Depuis votre ordinateur, ouvrez un terminal (sous Windows : **Terminal** ou **PowerShell**, la commande `ssh` est
incluse) :

```bash
ssh admin@192.168.1.50
```

Remplacez `admin` par votre nom d'utilisateur et `192.168.1.50` par l'adresse IP de la machine. Acceptez l'empreinte
de sécurité (`yes`) puis tapez votre mot de passe.

> L'adresse IP d'une machine à la maison se trouve dans l'interface de votre box (liste des appareils connectés), ou
> sur la machine elle-même avec la commande `hostname -I`.

Dans la suite du guide, **`<ip-de-la-machine>`** désigne cette adresse.

Mettez le système à jour puis redémarrez :

```bash
sudo apt update && sudo apt full-upgrade -y
```

```bash
sudo reboot
```

Attendez une minute et reconnectez-vous en SSH.

## 4. Donner une adresse IP fixe à la machine

Une machine à la maison doit toujours recevoir la même adresse de votre box : vous retrouverez ainsi toujours le
panel et vos sites à la même adresse sur votre réseau local, et la connexion SSH ne changera pas. *(Sur un VPS,
l'adresse est déjà fixe : passez à l'étape 5.)*

**Méthode conseillée : un bail DHCP statique dans votre box.** Dans l'interface de votre box (Freebox, Livebox,
Bbox, Box SFR…), cherchez la rubrique **DHCP** puis **baux statiques** (ou « attribution d'adresse IP fixe ») et
associez une adresse à la machine (repérable par son nom, par exemple `astrapanel`).

**Autre méthode : configurer l'IP sur la machine.** Si votre système utilise NetworkManager (c'est le cas d'Ubuntu
avec bureau et de beaucoup de distributions), repérez le nom de la connexion :

```bash
nmcli connection show
```

Puis adaptez cette commande (nom de la connexion, adresse voulue, adresse de la box) :

```bash
sudo nmcli connection modify "Wired connection 1" ipv4.method manual ipv4.addresses 192.168.1.50/24 ipv4.gateway 192.168.1.1 ipv4.dns "1.1.1.1 9.9.9.9"
```

```bash
sudo nmcli connection up "Wired connection 1"
```

Sans NetworkManager, la configuration se fait dans `/etc/network/interfaces` (Debian) ou dans `/etc/netplan/`
(Ubuntu Server) : le bail statique dans la box reste le plus simple.

Choisissez une adresse hors de la plage distribuée automatiquement par votre box. Votre session SSH sera coupée :
reconnectez-vous avec la nouvelle adresse.

## 5. Installer AstraPanel

Toujours en SSH sur la machine :

```bash
sudo apt install -y git
```

La dernière version d'AstraPanel se trouve toujours sur la branche `AstraPanel-Latest` (chaque version est aussi gardée
sur sa propre branche `AstraPanel-V.X.Y.Z`). Téléchargez-la :

```bash
git clone -b AstraPanel-Latest https://github.com/rizaky-myapps/AstraPanel.git
```

```bash
cd AstraPanel
```

```bash
sudo ./install.sh
```

> **Dépôt privé ?** Si le dépôt GitHub est privé, `git clone` demandera un identifiant : utilisez votre nom
> d'utilisateur GitHub et, comme mot de passe, un *personal access token* (GitHub → Settings → Developer settings
> → Personal access tokens).

Le script, qui prend quelques minutes :

- installe git, zip/unzip et les outils de compilation (nécessaires à certains modules npm de bots, comme ceux pour la voix) ;
- installe **Node.js 24 LTS** si aucune version récente n'est présente ;
- crée l'utilisateur système `astrapanel`, qui fera tourner le panel et vos applications sans droits administrateur ;
- copie le panel dans `/opt/astrapanel` et crée le service `astrapanel` qui démarre avec la machine ;
- installe le petit service `astrapanel-update`, qui permettra de **mettre le panel à jour depuis son interface**
  (plus besoin de SSH, voir l'étape 16).

À la fin, le script affiche l'adresse du panel et un **jeton d'installation** :

```
✔ AstraPanel est installé et démarré !

  Adresse du panel : http://192.168.1.50:8080

  Jeton d'installation (à saisir à la première connexion) : Xy3k9QpL2mWa
```

> Si la machine annonce son nom sur le réseau (service avahi), une deuxième adresse en `.local` s'affiche aussi,
> par exemple `http://astrapanel.local:8080`.
>
> Option du script : `--port=9000` change le port du panel (8080 par défaut).
> Vous pouvez relancer le script à tout moment : vos applications sont conservées.

## 6. Première connexion et tableau de bord

1. Sur votre ordinateur (ou votre téléphone, connecté au même réseau), ouvrez **http://<ip-de-la-machine>:8080** (l'adresse affichée par le script).
   Chaque page du panel a sa propre adresse, sans `#` : `/home` pour le tableau de bord, `/apps/<application>/console`,
   `/settings/compte`… Vous pouvez les mettre en favori ; les boutons Précédent et Suivant du navigateur fonctionnent.
2. Saisissez le **jeton d'installation**. Si vous l'avez perdu, affichez-le sur la machine :

   ```bash
   sudo cat /opt/astrapanel/data/setup-token
   ```

3. Choisissez votre nom d'utilisateur et un mot de passe solide (8 caractères minimum). Ce premier compte est le
   compte **Master** : un administrateur qui ne peut être ni supprimé ni rétrogradé (voir l'étape 14 pour ajouter
   d'autres personnes).

L'écran de connexion affiche l'heure et la date, comme l'écran de verrouillage d'un téléphone. Une fois connecté, le
panel se présente comme le **bureau d'un système d'exploitation** :

- la **barre du haut**, toujours visible :
  - tout à gauche, le bouton du **panneau latéral** : il le **cache sur la gauche** pour laisser toute la place au
    contenu, puis le fait revenir (sur téléphone, il ouvre le menu) ;
  - le logo, qui ramène au bureau ;
  - au centre, **Rechercher** (ou **Ctrl + K**) : tapez quelques lettres pour ouvrir une application, une page des
    paramètres, un tutoriel, ou changer de thème ; flèches puis **Entrée** pour choisir ;
  - la **cloche** : les notifications (application plantée, déploiement en échec, mise à jour disponible, tunnel
    Cloudflare déconnecté, sous-tension ou processeur bridé par la chaleur) ; un clic ouvre la page concernée, la
    **croix** d'une notification l'efface et **Tout effacer** les efface toutes. Une notification effacée ne revient
    que si la situation se reproduit (nouveau plantage, nouvelle version, nouvelle sous-tension…). Quand une
    notification arrive, la cloche sonne et la notification s'affiche **environ 5 secondes sous la cloche** (la souris
    posée dessus la garde affichée ; un clic ouvre la page concernée) ;
  - le bouton **soleil / lune** (thème clair ou sombre), la date et l'heure, et votre **photo** : menu du compte
    (**Mon compte**, thème **Automatique / Clair / Sombre**, aide, **Se déconnecter**) ;
- chaque page s'ouvre en **plein écran** dans une fenêtre posée sur le fond d'écran : la page elle-même ne défile
  jamais, seul le contenu de la fenêtre défile quand il est long (la console, elle, remplit exactement la fenêtre) ;
- en laissant la souris **une demi-seconde** sur une application (panneau latéral ou tuile du tableau de bord), un
  **aperçu** s'affiche : son état et ses courbes de **processeur** et de **mémoire** de la dernière heure ;
- le **clic droit** ouvre le menu du panel : sur une application (panneau latéral ou bureau) pour l'ouvrir, aller
  à sa console, ses fichiers, ses paramètres, ses statistiques, la démarrer, l'arrêter ou la redémarrer (selon vos
  droits sur elle), et, si elle a un domaine,
  **Ouvrir <domaine>** (un site, dans un nouvel onglet) ou **Copier l'IP** (un serveur de jeux : copie son adresse
  de connexion) ; ailleurs pour rechercher,
  créer une application, actualiser, changer de thème ou masquer le panneau latéral. Dans les champs de saisie, et
  avec **Maj + clic droit**, c'est le menu habituel du navigateur ;
- le panel a un **thème sombre et un thème clair**, qui se remplacent en **fondu** : par défaut (et pour tout
  nouveau compte) il est en **automatique** et suit le réglage de votre appareil. Le fond d'écran est **uni** (sans
  couleur) ; **Mon compte → Apparence** (menu du compte, en haut à droite) permet de choisir la couleur du panel et
  d'activer un **fond animé** : les vagues de l'écran de connexion, derrière le panel (voir l'étape 14).

Le **tableau de bord** (adresse `/home`) est le bureau lui-même, sans fenêtre : ses widgets sont posés sur le fond
d'écran :

- en haut, l'**horloge** et la **date**, en grand ;
- quatre **jauges** en direct : processeur, mémoire, stockage (le **total de tous les disques** de la machine, et
  leur nombre ; la place libre au survol) et température (avec la vitesse du ventilateur quand la machine la fournit). Sous chacune, une **mini-courbe** montre les 30 dernières minutes (une barre pour le
  stockage). Chaque mesure garde sa couleur, quelle que soit celle du panel (processeur en bleu, mémoire en violet,
  stockage en rose, température en vert) ; une jauge passe à l'orange puis au rouge quand la valeur devient élevée. Une sous-tension (alimentation
  insuffisante) ou un processeur bridé par la chaleur sont signalés par une notification (cloche de la barre du haut) ;
- le bloc **Applications** : une carte par application, avec son état (en ligne, arrêtée, plantée…), son domaine ou
  son port, et sa charge **processeur** et **mémoire** en direct ; un clic l'ouvre. La carte **Nouvelle
  application** en crée une ;
- le bloc **Machine** : son nom, son système, depuis quand elle est allumée, son adresse IP et les versions de Node.js
  et d'AstraPanel ;
- l'**historique** est dans la page **Statistiques** (panneau latéral, sous **Tableau de bord**, adresse `/stats`) :
  valeurs actuelles et moyennes, puis les **graphiques** du processeur, de la température, de la mémoire et du
  **trafic réseau** (reçu et envoyé, en octets par seconde, sur les interfaces physiques et Wi-Fi de la machine), avec
  le choix de la période : **1 h, 12 h, 24 h, 3 j ou 7 j**. Survolez une courbe pour lire la valeur à un instant
  donné. L'historique se remplit au fil du temps (il est conservé 7 jours) ;
- un clic sur la jauge **Stockage** (administrateurs) ouvre l'onglet **Stockage** (en haut, une barre pour se
  déplacer : **Précédent**, **Suivant**, **Remonter** d'un niveau, **Tous les disques**, et l'emplacement affiché ;
  au clavier : Alt + ← / →, et Retour arrière pour remonter) : **tous les disques** de la
  machine (carte SD, SSD, disque dur, disque USB…), avec leur taille, leur occupation et leurs badges : **Système**,
  **À formater**, et le **type des applications** qu'il contient (**Bots**, **Sites**, **Serveurs**, avec leur nombre). **Double-cliquez** sur un disque (un simple appui
  sur téléphone) pour voir ses **partitions** : système de fichiers, point de montage, place utilisée, applications
  qui y sont. Double-cliquez sur une partition montée (ou **Contenu**) pour voir ses dossiers et fichiers **triés du
  plus lourd au plus léger** et trouver ce qui prend de la place (les `node_modules`, les journaux, une vieille
  archive…). Voir aussi [Disques de données](#disques-de-données--formater-monter-y-mettre-des-applications).

Vos applications sont aussi listées dans le **panneau latéral**, sous **Tableau de bord** et **Paramètres**, rangées
dans un **dossier par utilisateur** (celui qui a créé l'application : le vôtre, marqué « vous », d'abord, puis les
autres comptes par ordre alphabétique), puis par catégorie avec leur nombre : **Bots**, **Sites** (Node.js et
statiques), **Serveurs** (Minecraft, FiveM), **Bases de données** et **NAS**. Par exemple :

```
Pseudo1
  Bots 1
    Nom de l'application
Pseudo2
  Bots 2
    Nom de l'application
    Nom de l'application
```

Cliquez sur le nom d'un utilisateur pour fermer ou rouvrir son dossier (retenu dans ce navigateur). Un administrateur,
qui voit toutes les applications, retrouve ainsi celles de chaque compte ; un utilisateur voit son dossier et ceux des
comptes qui lui ont donné accès à une application. Sur le tableau de bord, les tuiles sont aussi regroupées par
utilisateur dès que plusieurs comptes sont représentés, et la recherche (**Ctrl + K**) trouve une application par le
pseudo de son créateur. Pour changer l'ordre, **glissez** une
application à la place voulue dans sa catégorie (sur téléphone : **appui long**, puis glissez ; au clavier : **Alt + ↑ / ↓**
sur l'application sélectionnée ; **Échap** pendant le glissement annule). Les tuiles du tableau de bord suivent le même
ordre et se déplacent de la même façon. L'ordre est enregistré avec votre compte : chacun range ses applications comme il
veut, sur tous ses appareils. Le petit
**+** à côté du mot **Applications** en crée une nouvelle (comme la tuile **Ajouter** du tableau de bord). Chaque application a
ses onglets, dans cet ordre : **Console, Fichiers, Variables, Déploiement, Paramètres, Utilisateurs, Statistiques** (un
serveur de jeu a aussi **Ports** ; un NAS n'a que Fichiers, Paramètres, Utilisateurs et Statistiques ; un onglet dont
vous n'avez pas le droit est masqué). Quand vous passez d'une application à l'autre, le panel garde l'onglet ouvert
(par exemple **Fichiers**) au lieu de revenir à la console.

L'onglet **Statistiques** d'une application montre sa charge **processeur** et sa **mémoire vive** : valeurs actuelles,
pics de la période, durée depuis le démarrage, puis deux **graphiques** sur **1 h, 12 h, 24 h, 3 j ou 7 j** (survolez une
courbe pour lire une valeur). Les mesures (tous les processus de
l'application, toutes les 10 secondes) sont enregistrées pendant qu'elle tourne et gardées 7 jours ; un arrêt laisse un
vide dans les courbes. 100 % correspond à un cœur de processeur entièrement occupé.

![Statistiques d'une application](images/statistiques.png)

![Tableau de bord](images/tableau-de-bord.png)

![Tableau de bord en thème clair](images/tableau-de-bord-clair.png)

### Disques de données : formater, monter, y mettre des applications

Un disque branché en plus (SSD ou disque USB, second disque dur) sert à AstraPanel une fois au format Linux et
monté. Dans **Stockage**, ouvrez le disque :

- **Formater** (une partition) ou **Formater le disque** (en entier) : pour un disque vide, ou au format Windows
  (NTFS, exFAT, FAT). **Tout ce qu'il contient est effacé.** Donnez-lui un nom, tapez le nom affiché (par exemple
  `sda1`) pour confirmer, puis suivez l'avancement en haut de la page. Le panel crée une partition **ext4**, la monte
  dans `/mnt/astrapanel/<nom>` à chaque démarrage (même si le disque est débranché, la machine démarre) et y prépare
  un dossier `astrapanel` pour les applications ;
- **Monter** : pour une partition déjà au format Linux (ext4, xfs, btrfs) ; rien n'est effacé ;
- **Préparer pour AstraPanel** : pour une partition déjà montée par le système sous `/mnt` ou `/media`.

Le disque du système (celui de `/`, `/boot`, `/home`…) n'est **jamais** proposé au formatage, ni une partition qui
contient des applications. Ces opérations passent par un petit service root installé avec le panel
(`astrapanel-disk`) : après une mise à jour depuis une ancienne version, il est installé par `sudo astrapanel-update`.

**Un disque n'apparaît pas ?** **Stockage** (et la ligne **Disques** de **Paramètres → Hardware**) montre tous les
disques branchés, même ceux que Linux ne peut pas utiliser :

- **« Un SSD NVMe est caché par le BIOS »** : le contrôleur de stockage de la machine est en mode **RAID / Intel RST**
  (réglage courant sur les PC prévus pour Windows, avec un **Intel Optane**). Linux ne voit alors pas le SSD NVMe,
  même après une réinitialisation de l'Optane. Le guide affiché dit quoi faire : dans le BIOS, passer **SATA Mode** à
  **AHCI** (et désactiver l'option Intel Optane / « Remapped » si elle existe). Le disque apparaît ensuite, prêt à
  être formaté.
- **« Sans espace de stockage »** : le SSD NVMe répond mais n'a plus d'espace de stockage (« namespace »), par exemple
  après une réinitialisation ; la bulle « i » donne les commandes pour le recréer dans **Paramètres → Shell**.
- **« Capacité nulle »** : le disque annonce 0 octet (disque verrouillé par un mot de passe du BIOS, ou défaillant).
- **« Contrôleur de stockage sans pilote »** : Linux ne gère pas ce contrôleur (par exemple Intel VMD : à désactiver
  dans le BIOS).

**Disque débranché.** Si le disque d'une application n'est plus là (disque USB débranché, câble qui bouge…), le panel
le voit en quelques secondes : l'application est **arrêtée et mise en pause** (« En pause · disque absent », une
notification et un bandeau sur sa page). Rien ne peut alors écrire à la place du disque : ni démarrage, ni
déploiement, ni fichiers, ni SFTP. Dès que le disque est rebranché, le panel le **remonte au même endroit** (sans rien
effacer) et l'application **reprend toute seule** (elle redémarre si elle tournait). Si le disque a été monté
ailleurs entre-temps, le panel y retrouve le dossier de l'application et la rattache.

Ensuite, **Paramètres → Général → Emplacement des applications** choisit, **pour chaque type** (bots, sites, serveurs
de jeux), le disque où sont créés les dossiers des nouvelles applications. En changeant, le panel propose de
**déplacer** aussi les applications existantes : chacune est arrêtée pendant la copie, puis relancée ; l'avancement
s'affiche dans sa console.

## 7. Héberger un bot Discord

### 7.1 Créer le bot sur Discord

1. Allez sur le [portail développeur Discord](https://discord.com/developers/applications) et cliquez sur
   **New Application**. Donnez-lui un nom.
2. Dans l'onglet **Bot**, cliquez sur **Reset Token** et copiez le token affiché.
   **Ce token est un mot de passe** : ne le publiez jamais (ni sur GitHub, ni sur Discord).
3. Si votre bot lit le contenu des messages, activez **Message Content Intent** dans ce même onglet (un bot qui
   n'utilise que des commandes slash n'a besoin d'aucun *intent* privilégié).
4. Invitez le bot sur votre serveur : onglet **OAuth2** → **URL Generator**, cochez les scopes **bot** et
   **applications.commands**, puis les permissions utiles (au minimum *View Channels* et *Send Messages*). Ouvrez l'URL générée et
   choisissez votre serveur.

### 7.2 Créer l'application

1. Dans AstraPanel, cliquez sur le **+** à côté de **Applications** dans le panneau latéral (ou sur la tuile **Ajouter**
   du tableau de bord) : la page **Nouvelle application** s'ouvre.
2. Tout en haut, donnez-lui un **nom**, puis choisissez **Bot Discord** dans le menu **Type d'application**.
3. **Langage** : **Node.js** (discord.js, dépendances dans `package.json`) ou **Python** (discord.py, nextcord…,
   dépendances dans `requirements.txt`). Les commandes proposées changent avec le langage.
4. **Commande de démarrage** : la commande que vous tapez d'habitude, par exemple `node index.js` ou `npm start`
   (`node index.js` consomme un peu moins de mémoire) ; en Python, `python3 main.py` (ou `python3 bot.py` si votre
   fichier principal s'appelle ainsi).
5. Cliquez sur **Créer l'application**. Un écran d'attente s'affiche un court instant, puis l'application s'ouvre sur
   son onglet **Fichiers** : son dossier est vide, prêt à recevoir votre code.

Le langage se change plus tard dans l'onglet **Paramètres** (menu **Langage**) : les commandes par défaut sont alors
remplacées par celles du nouveau langage, sauf si vous les aviez modifiées.

### 7.3 Ajouter le code du bot

- **Depuis GitHub** : onglet **Déploiement** → **Dépôt Git**, collez l'URL du dépôt (et la branche si ce n'est pas
  celle par défaut), **Enregistrer**, puis **Déployer maintenant** : le panel clone le dépôt et installe les
  dépendances.
- **Depuis votre ordinateur** : compressez le dossier du projet en `.zip` **sans le dossier `node_modules`**, puis
  onglet **Déploiement** → **Importer une archive** (laissez « Déployer ensuite » sur **ON**). Pour quelques fichiers,
  vous pouvez aussi les glisser-déposer directement dans l'onglet **Fichiers**, puis cliquer sur **Installer les
  dépendances** dans l'onglet **Déploiement**.

Le panel lance `npm install` à chaque déploiement : les dépendances sont toujours à jour.

**Bot en Python.** Chaque bot Python a son propre **environnement virtuel**, le dossier `.venv` dans son dossier :
à chaque déploiement (ou avec **Installer les dépendances**), le panel le crée s'il manque, puis lance
`pip install -r requirements.txt` dedans. Dans ce bot, `python3` et `pip` sont ceux du `.venv` (dans la console comme
dans ses commandes), les `print()` s'affichent tout de suite dans la console, et deux bots ne se gênent jamais avec
leurs versions de paquets. Mettez donc vos dépendances dans un fichier `requirements.txt` à la racine, par exemple :

```
discord.py
python-dotenv
```

Sans `requirements.txt`, l'installation est ignorée (le bot utilise le Python de la machine). Si le fichier existe
mais que les dépendances n'ont jamais été installées, la console le rappelle au démarrage. Python 3, `venv` et `pip`
sont installés par l'installeur (et à chaque mise à jour du panel) ; sur une machine où ils manqueraient :

```bash
sudo apt install -y python3 python3-venv python3-pip
```

### 7.4 Ajouter le token et démarrer

1. Onglet **Variables** : ajoutez la variable `DISCORD_TOKEN` et collez votre token comme valeur, puis
   **Enregistrer**. Dans votre code, lisez-la avec `process.env.DISCORD_TOKEN` (en Python :
   `os.environ["DISCORD_TOKEN"]`). Si votre projet utilise un fichier
   `.env` avec le paquet `dotenv`, collez son contenu en **Mode texte (.env)** : les variables définies dans le panel
   sont prioritaires.
2. Cliquez sur **Démarrer** : la **Console** affiche les messages de votre bot, qui se connecte à Discord. 🎉

Dans l'onglet **Paramètres** de chaque application, deux interrupteurs règlent son lancement (ils sont aussi proposés
à la création) :

- **Redémarrage automatique en cas de plantage** : relance l'application si elle s'arrête de façon inattendue ;
- **Démarrer avec la machine** : lance l'application à chaque démarrage de la machine. Sur **OFF**, elle reste arrêtée
  jusqu'à ce que vous cliquiez sur **Démarrer** (un simple redémarrage du panel, lors d'une mise à jour par exemple,
  remet toujours chaque application dans l'état où elle était).

Pour modifier le bot, ouvrez l'onglet **Fichiers**, double-cliquez sur `index.js`, éditez puis **Enregistrer** (ou
Ctrl+S), et cliquez sur **Redémarrer** (voir l'étape 11 pour tout ce que permet le gestionnaire de fichiers).

**Bot musical / vocal** : installez ffmpeg sur la machine, puis redéployez le bot :

```bash
sudo apt install -y ffmpeg
```

## 8. Héberger un site web

AstraPanel attribue un **port** à chaque site (4000, 4001…) et le transmet dans la variable d'environnement `PORT`.
Sur votre réseau local, le site est accessible à l'adresse `http://<ip-de-la-machine>:<port>` : le bouton **Ouvrir**
de la fiche de l'application vous y emmène.

### 8.1 Site Node.js (Express, Fastify, Next.js…)

Votre serveur **doit écouter sur le port fourni par le panel** :

```js
import express from 'express';

const app = express();
app.get('/', (req, res) => res.send('Bonjour depuis ma machine !'));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Site en ligne sur le port ${port}`));
```

Créez l'application avec le type **Site Node.js**, puis ajoutez son code comme pour un bot (onglet **Fichiers**, ou
onglet **Déploiement** : dépôt Git ou archive ZIP, voir l'étape 7.3). Exemples de réglages :

| Projet | Commande de démarrage | Commande de build |
| --- | --- | --- |
| Express / Fastify | `node server.js` (ou `npm start`) | — |
| Next.js | `npm start` | `npm run build` |
| Nuxt | `node .output/server/index.mjs` | `npm run build` |

### 8.2 Site statique (HTML, React, Vue, Vite…)

Choisissez le type **Site statique** :

- **HTML / CSS / JS simple** : laissez « Dossier à servir » sur `.` (la racine du projet).
- **Projet avec build** (Vite, React, Vue, Astro…) : commande de build `npm run build`, dossier à servir `dist`
  (ou `build` selon l'outil). Cochez **Application monopage (SPA)** si votre site utilise un routeur côté client.

Une page `404.html` à la racine du dossier servi est utilisée pour les pages introuvables. Les fichiers et dossiers
cachés (`.git`, `.env`…) ne sont jamais servis.

**Nom(s) de domaine** d'un site (à la création ou dans son onglet **Paramètres**) : tapez le sous-domaine (`www`),
choisissez le domaine, puis créez (ou enregistrez) : le domaine tapé est pris en compte tout seul. Pour en mettre
plusieurs (`www`, `api`, `blog`…), cliquez sur **+** après chacun (il se fait remarquer dès que le champ contient du
texte) : chaque domaine devient une bulle, retirée par sa petite croix. La mise en ligne en HTTPS passe par le tunnel
Cloudflare (étape 12).

## 9. Héberger un serveur de jeu (Minecraft, FiveM)

AstraPanel héberge des **serveurs de jeu** : **Minecraft Java Edition** (Paper, Forge pour les mods, ou Vanilla) et
**FiveM** (GTA V multijoueur). Il télécharge le serveur (et, pour Minecraft, la version de Java qu'il demande), puis
le lance. À la création, choisissez **Serveur de jeu** dans **Type d'application**, puis le **jeu** : les options
du serveur changent selon le jeu.

### 9.1 Créer le serveur

1. Cliquez sur le **+** à côté de **Applications** : la page **Nouvelle application** s'ouvre.
2. Donnez un **nom** au serveur, choisissez **Serveur de jeu** dans le menu **Type d'application**, puis
   **Minecraft** dans **Jeu** (pour FiveM, voir [9.5](#95-serveur-fivem)).
3. **Serveur** : **Paper** (recommandé : plus rapide, et compatible avec les plugins Bukkit / Spigot), **Forge**
   (moddé : les mods Forge) ou **Vanilla** (le serveur officiel de Mojang, sans modification).
4. **Version** : **Dernière version** (la plus récente à chaque mise à jour du serveur) ou une version précise.
5. **Mémoire minimale** et **maximale**, en Go : comptez 2 à 4 Go au maximum pour quelques joueurs, davantage avec
   beaucoup de joueurs ou de plugins. Gardez de la mémoire pour le système et vos autres applications.
6. **Cœurs alloués** : **Tous**, ou le nombre de cœurs du processeur que le serveur a le droit d'utiliser.
7. **Port** : 25565 par défaut, le port habituel de Minecraft (le suivant libre s'il est déjà pris).
8. Activez **J'accepte le CLUF de Minecraft** (le contrat de licence de Mojang, obligatoire), puis **Créer le
   serveur**.

La console s'ouvre : le panel télécharge Java (Eclipse Temurin, la version que demande Minecraft : Java 25 pour les
versions 26.x, Java 21 pour les versions 1.20.5 à 1.21.x…), puis le serveur, en vérifiant chaque fichier, et le
démarre. **Forge** : le panel télécharge l'installateur officiel de Forge (la version conseillée pour la version de
Minecraft choisie) et le lance une fois ; il prépare Minecraft et les bibliothèques de Forge (quelques minutes, suivi
dans la console). Déposez ensuite les **mods** (`.jar`, les mêmes que ceux des joueurs) dans le dossier `mods`
(onglet **Fichiers**), puis redémarrez. Au premier démarrage, le serveur prépare le monde (une à deux minutes). Il est prêt quand la console affiche
`Done (…)! For help, type "help"`.

### 9.2 Se connecter au serveur

- Dans Minecraft : **Multijoueur → Ajouter un serveur**, adresse : l'**adresse IP de la machine**, suivie de
  `:port` si ce n'est pas 25565 (ou son nom de domaine, voir plus bas). Le bouton avec l'adresse, en haut de la page
  du serveur, la copie.
- **Depuis Internet** : le port TCP du serveur (25565) doit être ouvert dans votre box, vers la machine. Le panel
  peut le faire pour vous : voir [9.4](#94-ouvrir-les-ports-de-la-box-gestion-de-port). Sinon, créez la redirection
  dans l'interface de votre box (rubrique NAT / redirection de ports).
- **Avec un nom de domaine** (par exemple `mc.mondomaine.fr`) : dans **Nom de domaine** (à la création ou dans
  l'onglet **Paramètres** du serveur), tapez le **sous-domaine** (`mc`) et choisissez le domaine dans le menu s'il y
  en a plusieurs : à la création (ou en cliquant sur **Enregistrer**), le domaine tapé est ajouté tout seul. Le **+**,
  mis en avant dès que le champ contient du texte, sert surtout à en mettre plusieurs : chaque domaine ajouté devient
  une bulle (sa petite croix le retire). Pendant la saisie, le panel vérifie
  le nom : **Disponible**, **Déjà utilisé** par une autre application, le panel ou le SFTP (l'ajout est alors refusé),
  absent de votre compte Cloudflare, ou déjà présent dans le DNS de Cloudflare (il faudra le remplacer). Le tunnel Cloudflare ne transporte que le web, pas
  Minecraft : le panel crée donc chez Cloudflare un enregistrement `A` **« DNS uniquement »** (nuage gris) vers
  l'adresse IP publique de votre box, plus un enregistrement `SRV` si le port n'est pas 25565 (les joueurs tapent
  alors seulement `mc.mondomaine.fr`, sans le port). Si votre box change d'adresse IP publique, le panel met
  l'enregistrement à jour tout seul (vérification toutes les 5 minutes). Cela demande le mode « Géré depuis le
  panel » du tunnel Cloudflare ; sinon, l'onglet **Paramètres** du serveur indique les enregistrements à créer
  vous-même. Dans tous les cas, le **port doit être ouvert** dans la box (automatiquement avec la
  [Gestion de PORT](#94-ouvrir-les-ports-de-la-box-gestion-de-port), sinon à la main) : le guide affiché sous le
  domaine indique où en est le port et l'adresse de la machine.
- Si le pare-feu `ufw` est actif sur la machine : `sudo ufw allow 25565/tcp`.
- La **console** accepte les commandes du serveur : `op Pseudo`, `whitelist add Pseudo`, `say Bonjour`, `list`…

### 9.3 Gérer le serveur

- **Arrêter** : le panel envoie la commande `stop` (le serveur sauvegarde les mondes et les joueurs), puis attend
  jusqu'à une minute avant de l'arrêter de force.
- **Paramètres** : type de serveur, version, mémoire, cœurs et port, puis **Enregistrer et redémarrer**. Changer de
  version ou de type télécharge le nouveau serveur ; vos mondes sont gardés.
- **Déploiement → Mettre à jour le serveur** : télécharge la dernière build de la version choisie, puis redémarre le
  serveur s'il tournait.
- **Fichiers** : `server.properties` (nom affiché `motd`, mode de jeu, difficulté, `max-players`, liste blanche…),
  le dossier `plugins` (Paper : déposez-y les fichiers `.jar` des plugins puis redémarrez) et les mondes (`world`…) :
  pour les sauvegarder, clic droit → **Compresser en ZIP**, puis **Télécharger**.
- **Statistiques** : processeur et mémoire du serveur sur 1 h à 7 jours.

### 9.4 Ouvrir les ports de la box (Gestion de PORT)

Pour qu'on rejoigne un serveur de jeux depuis Internet, son port doit être **redirigé** par la box vers la machine.
**Paramètres → Gestion de PORT** (administrateurs) s'en charge :

1. **Détecter** : le panel reconnaît votre box et votre opérateur (Free, Orange, SFR, Bouygues Telecom…) et choisit
   la méthode, affichée dans **Méthode → Automatique** :
   - **API Freebox** (Freebox Ultra, Pop, Delta, Revolution…) : le panel crée lui-même les redirections dans la
     Freebox ;
   - **UPnP** (Livebox, Bbox, box SFR et la plupart des autres) : la box accepte les demandes d'ouverture des machines
     du réseau, si l'option **UPnP** est activée dans son interface ;
   - **Manuel** : le panel affiche les redirections à créer vous-même dans la box (adresse de son interface, menu,
     protocole, ports et adresse de la machine).

   Vous pouvez aussi choisir la méthode vous-même dans la liste.
2. Activez **Ouvrir les ports automatiquement**.
3. **Freebox uniquement**, une seule fois : **Connecter le panel**, puis acceptez la demande **AstraPanel** sur
   l'écran de la Freebox Server. Ensuite, dans Freebox OS (`https://mafreebox.freebox.fr`) : **Paramètres de la
   Freebox → Gestion des accès → Applications → AstraPanel**, cochez **Modification des réglages de la Freebox**,
   puis **Vérifier** dans le panel.

Le tableau **Ports ouverts** liste les serveurs de jeux (ils y apparaissent tout seuls ; l'interrupteur de la ligne
**ferme de force** un port : il est marqué **Fermé de force**, et l'utilisateur ne peut plus le rouvrir depuis l'onglet
**Ports** du serveur tant qu'un administrateur ne l'a pas rouvert avec ce même interrupteur) et les ports ajoutés avec **Ajouter** (un nom, TCP, UDP ou les deux, le port public et,
si besoin, le port de la machine). Chaque ligne indique son état : **Ouvert**, **Conflit** (le port est déjà
redirigé vers autre chose : **Remplacer** le reprend), **Erreur** (avec l'explication) ou **À créer dans la box**
(méthode Manuel).

Bon à savoir :

- les redirections créées par le panel portent le commentaire « AstraPanel · … » ; celles que vous avez faites
  vous-même ne sont jamais modifiées (sauf **Remplacer**). Désactiver l'ouverture automatique, ou changer de méthode,
  retire celles du panel ;
- elles sont vérifiées toutes les 5 minutes : si l'adresse de la machine change, le panel les corrige. Donnez quand
  même une adresse fixe à la machine dans la box (bail DHCP statique, voir l'[étape 4](#4-donner-une-adresse-ip-fixe-à-la-machine)) ;
- **Free, IPv4 partagée** : la Freebox n'ouvre qu'une plage de ports (par exemple **49152 à 65535**), affichée dans
  le panel une fois la Freebox connectée. Le panel n'utilise alors que ces ports : un nouveau serveur de jeux reçoit
  un port de la plage, le champ **Port** et le bouton **Ajouter** refusent les autres, et un serveur créé avant avec
  un port hors plage affiche **Port disponible**, qui lui en donne un libre (et le redémarre s'il tournait). Pour
  tous les ports, demandez une **IPv4 full-stack** (gratuite) dans votre espace abonné Free ;
- le panel garde **une seule session** ouverte sur la Freebox pour toutes ses demandes ; **Vérifier** en ouvre une
  nouvelle (nécessaire après avoir accordé le droit dans Freebox OS) ;
- les **sites** n'ont pas besoin d'ouvrir de port : ils passent par le tunnel Cloudflare. N'ouvrez jamais le port du
  panel (8080).

### 9.5 Serveur FiveM

FiveM fait tourner **FXServer**, le serveur officiel de Cfx.re. Il n'existe que pour les processeurs **x86-64**
(PC) : pas de FiveM sur un Raspberry Pi ou une autre machine ARM (le choix est alors grisé).

1. **Nouvelle application** → **Serveur de jeu** → **FiveM**.
2. **Gestion** :
   - **txAdmin** (recommandé) : l'interface web fournie avec FiveM installe le serveur (recettes ESX, QBCore…),
     gère les joueurs, les sauvegardes et les redémarrages. Au premier démarrage, la console du panel affiche un
     **code à 4 chiffres** : cliquez sur **txAdmin** en haut de la page du serveur, entrez le code et liez votre
     compte Cfx.re, puis suivez l'assistant. Le panel impose à txAdmin le **port du jeu** et son **port web** (le
     premier des ports attitrés). Dès que le serveur a un nom de domaine (par exemple `rp.mondomaine.fr`),
     l'interface de txAdmin est publiée en **HTTPS par le tunnel Cloudflare** sur `txadmin-rp.mondomaine.fr`, sans
     port ouvert ni affiché : c'est l'adresse du bouton **txAdmin** (jamais une adresse locale). Le nom suit le
     domaine du serveur, et se change dans l'onglet **Ports** (colonne **Sous-domaine web**) ;
   - **server.cfg** : FXServer seul. Le panel prépare `server-data` (ressources de base de Cfx.re) et
     `server-data/server.cfg` ; il tient lui-même les lignes du port, de la clé, du nom et du nombre de joueurs, le
     reste du fichier est à vous (onglet **Fichiers**).
3. **Version de FXServer** : **Recommandée** (stable) ou **Dernière**.
4. **Clé de licence** (`cfxk_…`, gratuite, sur [portal.cfx.re](https://portal.cfx.re/servers/registration-keys)) :
   obligatoire en mode server.cfg ; avec txAdmin, elle pré-remplit son assistant.
5. **Joueurs maximum**, **port** (30120 par défaut, en **TCP et UDP**) et **nom de domaine** (comme pour Minecraft :
   enregistrement « DNS uniquement » vers la box ; les joueurs tapent `connect rp.mondomaine.fr` dans la console F8,
   avec `:port` si ce n'est pas 30120).

Le panel télécharge FXServer puis le démarre (suivi dans la console). **Déploiement → Mettre à jour le serveur**
télécharge la version choisie ; vos ressources, `server.cfg` et les données de txAdmin (`txData`) sont gardés.

### 9.6 Ports attitrés d'un serveur

Chaque serveur de jeu reçoit **15 ports attitrés**, réservés pour lui (plugins, chat vocal, RCON, carte web,
txAdmin…) : de préférence juste après son port (25566 à 25580 pour un serveur sur 25565), dans la plage de la box
avec une IPv4 partagée. Aucune autre application ne peut les prendre.

- L'onglet **Ports** du serveur les liste avec le port du jeu : donnez à chacun une **description** et son
  **protocole** (TCP, UDP ou les deux), puis **Enregistrer**. Le serveur reçoit leur liste dans la variable
  `ASTRA_EXTRA_PORTS`.
- **Ouvert** : l'interrupteur de chaque port l'ouvre ou le ferme dans la box, sans passer par un administrateur
  (membres qui ont le droit « Modifier les paramètres »). Les ports attitrés sont fermés au départ. La colonne
  **Box** montre leur état. Un port **fermé par un admin** (cadenas) ne peut pas être rouvert tant qu'un
  administrateur ne l'a pas rouvert dans **Paramètres → Gestion de PORT** (ligne du serveur, **15 ports attitrés**
  déplie la liste).
- **Sous-domaine web** : pour une page web servie par le serveur (txAdmin, carte du monde, panneau d'un plugin…),
  écrivez un nom complet, par exemple `carte-mc.mondomaine.fr` : le panel le publie en **HTTPS** par le tunnel
  Cloudflare vers ce port, sans l'ouvrir dans la box ni afficher de numéro de port. Préférez un **tiret** à un point
  (`carte-mc` plutôt que `carte.mc`) : le certificat gratuit de Cloudflare ne couvre qu'**un niveau** de
  sous-domaine (`*.mondomaine.fr`), et un nom à deux niveaux comme `txadmin.rp.mondomaine.fr` serait refusé en HTTPS
  (sauf avec l'option payante *Advanced Certificate Manager*). Le panel le signale en vérifiant le nom.

## 10. Héberger une base de données (MongoDB, MySQL, MariaDB)

AstraPanel crée aussi des **bases de données** pour vos applications : **MongoDB**, surtout pour les sites et les bots
Node.js (avec mongoose, par exemple), et **MySQL** ou **MariaDB**, celles qu'attendent les serveurs FiveM (oxmysql,
ESX, QBCore, recettes txAdmin). MariaDB est compatible MySQL : mêmes ressources FiveM, mêmes outils, mêmes chaînes de
connexion. Le panel télécharge le serveur officiel (MongoDB Community, MySQL Community, MariaDB Community Server), le
règle, crée le compte `admin` et le démarre : rien à installer avec `apt`.

### 10.1 Créer la base

1. **Nouvelle application** → **Type d'application** : **Base de données**.
2. **Moteur** : **MongoDB** (sites et bots), **MySQL** ou **MariaDB** (serveurs FiveM).
3. **Version** : laissez **Dernière**, ou choisissez une version précise (MySQL et MariaDB : versions LTS, à support
   long). Elle est fixée à la création ; **Déploiement → Mettre à jour le serveur** installe ensuite ses correctifs.
4. **Accès** : **Cette machine** (conseillé : seules les applications du panel s'y connectent) ou **Réseau local**
   (aussi vos autres appareils, pour un logiciel comme MongoDB Compass, HeidiSQL ou DBeaver). La base n'est
   **jamais** ouverte sur Internet : son port n'est pas ouvert dans la box et elle ne peut pas avoir de nom de domaine.
5. **Mémoire cache** : mémoire gardée pour les données les plus lues (256 Mo suffisent pour commencer).
6. **Port** : laissez vide (27017 pour MongoDB, 3306 pour MySQL et MariaDB, ou le suivant s'il est déjà pris).
7. **Créer la base** : la console montre le téléchargement puis le démarrage. Le premier lancement de MySQL ou de
   MariaDB prend quelques secondes de plus (création des fichiers de la base).

Le programme est téléchargé une seule fois par version : deux bases de la même version le partagent. Sur Ubuntu 24.04,
MySQL a besoin de la bibliothèque `libaio`, que le panel récupère tout seul ; s'il en manque une autre, la console
donne la commande à lancer dans le **Shell** (`sudo apt install …`).

MongoDB 5 et plus demande un processeur récent : **AVX** sur PC, **ARMv8.2** sur carte ARM (Raspberry Pi 5 oui,
Raspberry Pi 4 non). Sans lui, aucune version n'est proposée.

MariaDB ne publie ses archives Linux que pour les **PC (x86-64)** : sur un Raspberry Pi, choisissez MySQL. Son
programme est plus gros (environ 450 Mo à télécharger, 900 Mo sur le disque, partagés entre vos bases MariaDB).

### 10.2 Se connecter à la base

L'onglet **Connexion** (le premier onglet de la base) donne tout ce qu'il faut :

- **Hôte** `127.0.0.1` et **Port** : pour les applications du panel (même machine) ;
- **Réseau local** (accès « Réseau local ») : l'adresse à utiliser depuis un autre appareil ;
- **Utilisateur** `admin` et **Mot de passe** (l'œil l'affiche, l'icône de copie le copie) ;
- **Chaîne de connexion** prête à coller.

Exemples :

- **Bot ou site Node.js avec MongoDB** : dans l'onglet **Variables** de votre application, ajoutez
  `MONGODB_URI=mongodb://admin:<mot de passe>@127.0.0.1:27017/monbot?authSource=admin`, puis dans le code
  `await mongoose.connect(process.env.MONGODB_URI)`. Remplacez `monbot` par le nom de votre base : MongoDB la crée à
  la première écriture.
- **Serveur FiveM avec MySQL ou MariaDB** : dans **Connexion → Bases**, créez la base `fivem` (**Créer la base**),
  puis copiez la ligne **FiveM (server.cfg)** dans le `server.cfg` du serveur FiveM (onglet **Fichiers** du serveur) :
  `set mysql_connection_string "mysql://admin:<mot de passe>@127.0.0.1:3306/fivem?charset=utf8mb4"`. Avec txAdmin, la
  recette (ESX, QBCore…) demande les mêmes informations à l'installation : hôte `127.0.0.1`, port, utilisateur
  `admin`, mot de passe et base `fivem` (txAdmin peut aussi créer la base lui-même).

Le compte `admin` a tous les droits sur vos bases (création de bases, tables, vues, procédures), mais pas sur les
bases système du serveur. Le panel garde son propre compte interne, jamais affiché.

**Nouveau mot de passe** (droit « Modifier les paramètres ») : l'ancien cesse de fonctionner tout de suite (MySQL et
MariaDB redémarrent pour l'appliquer) ; mettez-le à jour dans vos applications.

### 10.3 Gérer la base

- **Console** : journaux du serveur (démarrage, avertissements, erreurs). Une base ne lit pas de commandes : utilisez
  vos outils habituels (mongosh, client mysql, Compass, HeidiSQL…).
- **Paramètres** : port, accès, mémoire cache (la base redémarre pour les appliquer), redémarrage automatique,
  démarrage avec la machine. MySQL et MariaDB : le fichier `my.cnf` du dossier de la base (onglet **Fichiers**)
  accepte d'autres réglages, lus au démarrage.
- **Arrêter** : la base écrit ses données sur le disque avant de s'arrêter (jusqu'à une minute pour une grosse base) ;
  évitez **Forcer l'arrêt**.
- **Sauvegarde** : les données sont dans le dossier `data` de la base. Arrêtez la base avant de copier ce dossier, ou
  utilisez `mongodump` / `mysqldump` / `mariadb-dump`. Une archive ne s'importe pas dans une base (ses fichiers sont écrits par son
  serveur seulement).
- **Supprimer** la base efface toutes ses données.
- **Utilisateurs** : le droit « Voir les identifiants (Connexion) » donne l'onglet Connexion à un membre.

## 11. Gérer les fichiers d'une application

L'onglet **Fichiers** de chaque application est un gestionnaire de fichiers complet :

- **Ouvrir** : comme sur un ordinateur, un **clic sélectionne** et un **double-clic ouvre** (un dossier, un fichier, ou
  « .. » pour remonter) ; sur téléphone, touchez deux fois. **Entrée** ouvre aussi l'élément sélectionné. Le fil
  d'Ariane en haut ramène en un clic à un dossier parent ; le champ « Filtrer » cherche dans le dossier affiché ;
  cliquez sur un titre de colonne pour trier par nom, taille ou date.
- **Sélectionner** : Ctrl+clic (ou le rond à gauche) ajoute ou retire un élément, Maj+clic sélectionne une plage,
  Ctrl+A tout le dossier ; un clic dans le vide désélectionne.
- **Clic droit** sur un élément (ou sur la sélection) : **Ouvrir**, Ouvrir dans un nouvel onglet (images, vidéos,
  sons, PDF), **Renommer**, Copier vers…, Déplacer vers…, **Compresser en ZIP** (plusieurs éléments sélectionnés vont
  dans **la même archive**), Extraire ici (archives), Télécharger, Copier le chemin, **Supprimer** et **Propriétés**
  (type, emplacement, taille — pour un dossier, la taille totale et le nombre de fichiers et de dossiers —, dates de
  modification et de création, permissions, chemin complet ; Alt+Entrée). Clic droit dans le vide : nouveau fichier,
  nouveau dossier, téléverser, tout sélectionner, actualiser, propriétés du dossier.
- **Créer** : « Nouveau fichier », « Nouveau dossier ».
- **Téléverser** : bouton « Téléverser » (plusieurs fichiers), « Envoyer un dossier », ou glisser-déposer des
  fichiers et des dossiers directement dans la liste.
- **Avec une sélection** : renommer (F2), **déplacer**, **copier**, **compresser en ZIP**, **extraire** une archive
  (.zip, .tar.gz…), **télécharger** (un dossier ou plusieurs éléments sont téléchargés dans un ZIP) et supprimer
  (touche Suppr).
- **Ouvrir un fichier** : les fichiers texte et le code s'ouvrent dans l'**éditeur** (numéros de ligne, Ctrl+S pour
  enregistrer, retour à la ligne activable) ; les **images, vidéos et sons** s'ouvrent dans une visionneuse plein
  écran (flèches ← → pour passer au suivant, Échap pour fermer) ; les **PDF** s'ouvrent dans la même visionneuse, avec la
  lecture intégrée du navigateur (pages, zoom, recherche, impression), sans ouvrir de nouvel onglet.

**Accès SFTP.** Le bouton **SFTP** de l'onglet **Fichiers** ouvre une fenêtre avec les informations de connexion de
l'application, chacune suivie d'un bouton **copier** :

- **adresse** complète, par exemple `sftp://admin.mon-bot-1a2b@sftp.monsite.fr:52022` ;
- **hôte**, avec `sftp://` devant (`sftp://sftp.monsite.fr`) : FileZilla et WinSCP l'acceptent tel quel ;
- **port** ;
- **identifiant** : votre pseudo, un point, puis l'identifiant de l'application (`admin.mon-bot-1a2b`) ;
- **mot de passe** : celui de votre compte AstraPanel (il n'est jamais affiché) ;
- **empreinte** de la clé du serveur : à la première connexion, comparez-la à celle affichée par votre logiciel.

L'adresse donnée est celle du **nom de domaine SFTP** s'il est réglé (voir plus bas), sinon l'adresse de la machine
sur le réseau local. Vous ne voyez que le dossier de cette application, et seulement si votre compte y a accès
(onglet **Utilisateurs**).

**Connexion directe.** Ce bouton ouvre l'adresse dans le logiciel SFTP de votre ordinateur : il ne reste plus qu'à
taper votre mot de passe. Il faut un logiciel associé aux adresses `sftp://` : **WinSCP** sous Windows (cochez
l'association des adresses pendant son installation), **Cyberduck** sous macOS, le **gestionnaire de fichiers** sous
Linux (Fichiers, Dolphin…). Le navigateur peut d'abord demander l'autorisation d'ouvrir le logiciel. Si rien ne
s'ouvre, copiez les informations dans FileZilla : **Fichier → Gestionnaire de Sites → Nouveau site**, collez l'hôte,
puis le port, l'identifiant et votre mot de passe.

**Paramètres → Général → SFTP** (administrateurs) l'active ou le désactive, change le **port** et l'**adresse sur le
réseau local** (vide : l'adresse IP de la machine).

**SFTP depuis Internet** (quand on n'est pas sur le réseau de la machine) : dans **Nom de domaine (Internet)**, tapez
un sous-domaine (`sftp`), choisissez le domaine, puis **Enregistrer**. Le tunnel Cloudflare ne transporte pas le SFTP : comme
pour un serveur de jeux, le domaine pointe directement sur l'adresse IP publique de votre box (enregistrement `A`
« DNS uniquement », créé et tenu à jour par le panel si le tunnel est **géré depuis le panel** ; sinon, la carte
indique l'enregistrement à créer), et le port SFTP est ouvert dans la box par **Gestion de PORT** (ligne « SFTP du
panel »). La carte affiche où en sont le DNS et la box.

**Port SFTP et box.** Comme pour les serveurs, le port SFTP doit être un port que la box sait ouvrir. Avec une IPv4
partagée (Free : ports 49152 à 65535), le panel le place tout seul dans cette plage dès qu'il la connaît
(**52022** au lieu de 2022 si ce port est libre), l'inscrit dans le journal et ouvre le nouveau port dans la box ;
un port hors de la plage est refusé. Pensez à mettre à jour le port dans les logiciels déjà configurés.

**NAS.** Un administrateur peut créer un **NAS** (**Nouvelle application** → **NAS**) : un dossier de stockage, sans
programme à lancer, accessible par l'onglet **Fichiers**, le **SFTP** et le **lecteur réseau** (ci-dessous). À la
création, indiquez sa **taille maximale** en Go (au plus la place libre du disque, affichée à côté) : elle est **fixée
une fois pour toutes**. Au-delà, les envois sont refusés (« Espace du NAS plein »), que ce soit par l'onglet Fichiers
(envoi, copie, compression, extraction d'une archive), le SFTP ou le lecteur réseau. **Supprimer le NAS supprime
toutes ses données.** Il n'a que les onglets **Fichiers, Paramètres, Utilisateurs et Statistiques** ; ses statistiques
montrent la place occupée, la taille maximale, le remplissage et le nombre de fichiers **en direct** : tant que
l'onglet est ouvert, une nouvelle mesure arrive toutes les quelques secondes (un fichier envoyé apparaît aussitôt), et
la courbe se choisit sur 1 h, 24 h, 7 j ou 30 j (un point par heure le reste du temps, gardé 30 jours). Sur un très
gros NAS, les mesures s'espacent d'elles-mêmes pour ne pas occuper le processeur. Son disque se choisit
dans **Paramètres → Général → Emplacement des applications → NAS**, et l'onglet **Utilisateurs** dit qui y a accès.

**Lecteur réseau (le dossier comme un disque, sans rien installer).** Le bouton **Lecteur réseau** de l'onglet
**Fichiers** donne les adresses du dossier de l'application, à connecter comme un disque. Windows n'accepte un lecteur
réseau web qu'en **HTTPS** : il faut donc un domaine.

- **Accès direct** (conseillé), une fois réglé par un administrateur (voir plus bas), deux adresses :
  - **Chez vous**, par exemple `https://local.disque.monsite.fr:58443/dav/photos-1a2b/` : directement vers la
    machine, rapide et **sans limite de taille** ;
  - **Internet**, par exemple `https://disque.monsite.fr:58443/dav/photos-1a2b/` : de partout, par votre box,
    **sans limite de taille** non plus.
- **Sans accès direct** : une seule adresse **Internet**, par exemple `https://panel.monsite.fr/dav/photos-1a2b/`, par
  le tunnel Cloudflare, mais **100 Mo au plus par fichier** (limite fixe de l'offre gratuite de Cloudflare). Pour de
  gros fichiers, utilisez alors le **SFTP**.

1. **Une seule fois par ordinateur** : bouton **Réglage Windows** de la fenêtre, ouvrez le fichier, acceptez, puis
   redémarrez l'ordinateur. Il permet les fichiers jusqu'à 4 Go (au lieu de 50 Mo) et laisse une heure pour envoyer
   un fichier (au lieu de 60 secondes : c'est ce qui faisait « décrocher » les gros envois).
2. **Windows** : dans l'Explorateur de fichiers, clic droit sur **Ce PC** → **Connecter un lecteur réseau**.
3. Choisissez une lettre (par exemple `Z:`), collez l'adresse dans **Dossier** (celle de « Chez vous » si
   l'ordinateur reste chez vous, celle d'« Internet » s'il sort), cochez **Se reconnecter lors de la connexion**, puis
   **Terminer**.
4. Tapez votre **pseudo** et le **mot de passe** de votre compte AstraPanel, cochez **Mémoriser mes informations
   d'identification**.

Bon à savoir : Windows copie d'abord le fichier sur l'ordinateur, puis l'envoie quand la copie semble terminée ; la
barre de progression peut donc arriver au bout avant l'envoi réel.

Le dossier apparaît dans **Ce PC** comme un disque, avec l'espace libre du disque de la machine : ouvrez, modifiez,
copiez et supprimez ses fichiers avec n'importe quel logiciel. Sur **Mac** : Finder → **Aller** → **Se connecter au
serveur**, même adresse. Sous **Linux** : la même adresse avec `davs://` au lieu de `https://` dans le gestionnaire de
fichiers. L'adresse sans application (par exemple `https://disque.monsite.fr:58443/dav/`) donne un seul lecteur avec
toutes vos applications.

**Régler l'accès direct (administrateurs).** Il faut le tunnel Cloudflare en mode **« Géré depuis le panel »**
(chapitre 12) : le panel s'en sert pour créer les noms chez Cloudflare et pour prouver à Let's Encrypt que le domaine
est à vous.

1. **Paramètres → Général → Lecteur réseau → Accès direct** : choisissez un domaine, par exemple
   `disque.monsite.fr`, gardez le port proposé (il est pris dans la plage que votre box sait ouvrir), puis
   **Enregistrer**.
2. Le panel crée tout seul :
   - `disque.monsite.fr` vers l'adresse IP publique de votre box, comme pour le SFTP ;
   - `local.disque.monsite.fr` vers l'adresse de la machine sur votre réseau (chez vous, sans passer par la box) ;
   - l'ouverture du port dans la box (**Gestion de PORT**, si elle est gérée par le panel) ;
   - un **certificat HTTPS gratuit Let's Encrypt** pour ces deux noms (une à deux minutes), renouvelé tout seul
     avant son expiration.
3. Les lignes **DNS**, **Box**, **Chez vous**, **Certificat** et **Serveur** passent au vert : les adresses
   apparaissent dans la fenêtre **Lecteur réseau** de chaque application. En cas d'erreur, le message s'affiche à
   côté, et **Redemander le certificat** relance la demande.

> Si l'adresse « Chez vous » ne répond pas alors que tout est vert, votre box (ou votre routeur) bloque peut-être les
> noms qui pointent vers une adresse locale (protection « DNS rebinding ») : utilisez l'adresse « Internet », ou
> autorisez le domaine dans les réglages DNS de la box. Si le pare-feu `ufw` est actif sur la machine, autorisez
> aussi le port : `sudo ufw allow 58443/tcp` (avec votre port).

À savoir :

- Mêmes droits que le gestionnaire de fichiers : chacun ne voit que les applications auxquelles son compte a accès, et
  rien tant que le disque d'une application est débranché. Les connexions et les échecs sont notés dans le
  **Journal**.
- Sans le **Réglage Windows**, Windows refuse les fichiers de plus de 50 Mo et abandonne un envoi qui dure plus de
  60 secondes. L'ancienne adresse du réseau local en `http://` n'existe plus : le réglage remet aussi Windows dans son
  état par défaut (mot de passe envoyé seulement en HTTPS).
- Mot de passe du panel changé : Windows redemande l'identifiant ; sinon, mettez-le à jour dans le **Gestionnaire
  d'identification** de Windows (Informations d'identification Windows).
- **Paramètres → Général → Lecteur réseau** (administrateurs) l'active ou le désactive.

## 12. Mettre vos sites en ligne sur Internet

AstraPanel publie vos sites sur Internet grâce au **tunnel Cloudflare** intégré : la machine ouvre elle-même une
connexion sortante vers Cloudflare, qui lui transmet les visites. **Aucun port à ouvrir sur votre box**, votre adresse
IP reste privée, ça marche même sans IPv4 publique, et le HTTPS est automatique. Il vous faut seulement un nom de
domaine géré par Cloudflare (offre gratuite).

👉 **Toutes les étapes, en détail, sont dans le [tutoriel Cloudflare](CLOUDFLARE.md)** : création du compte, ajout du
domaine et changement des serveurs DNS, jeton d'API, création du tunnel, mise en ligne d'un site, vérifications et
dépannage. Ce tutoriel est aussi lisible directement dans le panel (bouton **Tutoriel** de l'onglet
**Paramètres → Tunnel Cloudflare**), et cet onglet affiche un pas-à-pas en français pour chaque étape.

En résumé, avec le mode recommandé (« Géré depuis le panel ») :

1. ajoutez votre domaine à Cloudflare et attendez qu'il soit **Active** ;
2. créez un jeton d'API avec les permissions **Account · Cloudflare Tunnel · Edit**, **Zone · DNS · Edit** et
   **Zone · Zone · Read** ;
3. dans **Paramètres → Tunnel Cloudflare** : **Installer cloudflared**, collez le jeton, **Connecter**, puis
   **Créer le tunnel** ;
4. dans les **Paramètres** d'une application, indiquez son domaine (`monsite.fr`) et enregistrez : le site est en ligne
   en HTTPS en moins d'une minute.

Le tunnel démarre automatiquement en même temps que le panel, à chaque démarrage de la machine.

## 13. Déploiement automatique depuis GitHub

Pour qu'un `git push` mette automatiquement le site ou le bot à jour :

1. L'application doit avoir un **dépôt Git** configuré (onglet **Déploiement**).
2. Le panel doit être joignable depuis Internet (domaine du panel via le tunnel Cloudflare, voir l'étape 12).
3. Dans l'onglet **Déploiement**, copiez l'**adresse du webhook**.
4. Sur GitHub : dépôt → **Settings** → **Webhooks** → **Add webhook**
   - *Payload URL* : l'adresse copiée
   - *Content type* : `application/json`
   - *Which events* : **Just the push event**

À chaque push sur la branche suivie (celle indiquée dans **Dépôt Git**, ou à défaut la branche par défaut du dépôt),
AstraPanel récupère le code, réinstalle les dépendances, lance le build et redémarre l'application. Vous suivez le
tout dans la console. Le bouton **Déployer maintenant** fait la même chose à la demande.

**Vérifier que ça marche.** Dès la création du webhook, GitHub envoie un appel de test : dans l'onglet
**Déploiement**, la liste **Derniers appels reçus** doit afficher « Adresse testée ». Ensuite, chaque push y ajoute
une ligne :

- **Déployé** : le code a été récupéré et l'application redémarrée ;
- **Ignoré**, avec la raison : push sur une autre branche que celle suivie, tag, événement autre qu'un push… ;
- **En attente** : un déploiement était déjà en cours, celui-ci suit automatiquement (plusieurs push rapprochés
  sont regroupés en un seul déploiement) ;
- **Échec du déploiement**, avec la cause : par exemple un dépôt privé sans jeton dans l'URL (voir plus bas).
  Le détail complet est dans la console.

**Rien n'apparaît dans la liste après un push ?** L'appel de GitHub n'atteint pas le panel. Sur GitHub, ouvrez
**Settings → Webhooks →** votre webhook **→ Recent Deliveries**, cliquez sur le dernier envoi et lisez l'onglet
**Response** :

| Réponse | Cause et solution |
| --- | --- |
| `200` | L'appel est arrivé : la liste de l'onglet Déploiement indique ce que le panel en a fait. |
| `404` « Webhook inconnu » | L'adresse n'est pas la bonne (copie incomplète, ou adresse régénérée depuis) : recopiez celle de l'onglet **Déploiement**. Le panel affiche aussi « Appel refusé » dans cet onglet. |
| `403` avec une page Cloudflare (« Just a moment… ») | Cloudflare prend GitHub pour un robot et le bloque : dans le tableau de bord Cloudflare, **Security → Bots**, désactivez **Bot Fight Mode**. |
| `502`, `530`, ou « We couldn't deliver this payload » | Le panel n'est pas joignable à ce domaine : vérifiez que le **domaine du panel** est publié (**Paramètres → Tunnel Cloudflare**) et que le panel tourne. |

Le bouton **Redeliver** de GitHub renvoie le même appel : pratique pour tester sans refaire de push.

**Dépôts privés**, deux possibilités :

- un *fine-grained personal access token* GitHub limité au dépôt, avec la permission **Contents : Read-only**,
  placé dans l'URL : `https://<token>@github.com/moi/mon-bot.git` ;
- ou une **clé de déploiement SSH**. Créez-la sur la machine :

  ```bash
  sudo -u astrapanel mkdir -p -m 700 /opt/astrapanel/data/.ssh
  ```

  ```bash
  sudo -u astrapanel ssh-keygen -t ed25519 -N "" -f /opt/astrapanel/data/.ssh/id_ed25519
  ```

  ```bash
  sudo cat /opt/astrapanel/data/.ssh/id_ed25519.pub
  ```

  Ajoutez la clé affichée dans GitHub (dépôt → Settings → **Deploy keys**) et utilisez l'URL SSH du dépôt :
  `git@github.com:moi/mon-bot.git`.

## 14. Utilisateurs et grades

AstraPanel a deux grades :

| | Administrateur | Utilisateur |
| --- | :---: | :---: |
| Voir le tableau de bord et les graphiques | ✔ | ✔ |
| Créer une application | ✔ | selon ses permissions (types, nombre) |
| Créer un NAS | ✔ | |
| Voir une application, la démarrer / l'arrêter, console, fichiers, variables, déploiement | toutes | les siennes (voir ci-dessous) |
| Donner ou retirer l'accès à une application (onglet **Utilisateurs**) | toutes | celles qu'il a créées |
| Supprimer une application | ✔ | les siennes, si ses permissions le permettent |
| Page Statistiques (machine) | ✔ | si ses permissions le permettent |
| Explorateur de stockage | ✔ | |
| Paramètres : général, utilisateurs, mises à jour, tunnel Cloudflare, gestion de PORT, shell, hardware, journal | ✔ | |
| Gérer son compte : pseudo, photo de profil, mot de passe, autres appareils, apparence | ✔ | ✔ |

**Mon compte.** Chaque compte gère son profil dans **Mon compte** : cliquez sur sa photo, en haut à droite de
l'écran, puis **Mon compte** (adresse `/settings/compte`). En haut, une carte présente votre **photo**, votre **pseudo**, votre grade, votre date
d'arrivée et le nombre de vos applications :

- **Photo de profil** : cliquez sur la photo (ou sur l'initiale). Sans photo, choisissez une image (PNG, JPEG, WebP ou
  GIF) ; avec une photo, un menu propose **Changer la photo** ou **Retirer la photo**. Cadrez l'image dans la fenêtre
  qui s'ouvre : faites-la glisser et zoomez avec le curseur ou la molette. Elle s'affiche dans la barre du haut et
  dans les listes d'utilisateurs ;
- **Pseudo** : le crayon à côté du pseudo ouvre une fenêtre : le nouveau pseudo, puis votre mot de passe pour
  confirmer. C'est aussi le nom de connexion : vous restez connecté, et vous vous connecterez ensuite avec le nouveau ;
- **Sécurité** :
  - **Mot de passe → Modifier** : l'ancien, puis le nouveau (une jauge indique s'il est faible, correct ou solide ;
    l'œil affiche ce que vous tapez). Les autres appareils sont déconnectés, pas celui-ci ;
  - **Dernière connexion** (date et adresse IP) et **Déconnecter les autres appareils**, qui ferme toutes vos autres
    sessions (un ordinateur prêté, un téléphone perdu…) ;
  - **Tentatives de connexion échouées** avec votre pseudo ;
- **Activité récente** : vos dernières actions dans le panel (les actions identiques qui se suivent sont regroupées,
  par exemple « Connexion ×12 »), et les tentatives de connexion échouées en rouge. **Tout afficher** déplie la liste ;
- **Apparence** : le thème (**Automatique**, qui suit le réglage clair ou sombre de l'appareil, **Clair** ou
  **Sombre**) et la couleur du panel (**Solaire**, orange et rose, par défaut ; **Océan**, **Aurore**, **Nébuleuse**,
  **Framboise**, **Crépuscule**, **Lagon**, **Forêt**, **Lave**, **Glacier** ou **Graphite**), ou un dégradé
  **Personnalisé** : choisissez ses deux couleurs (toujours visibles sous les pastilles ; en choisir une passe en
  **Personnalisé**), l'aperçu s'applique en direct ; et **Fond animé** : des vagues qui ondulent derrière le panel,
  comme sur l'écran de connexion, aux couleurs choisies (désactivé : un fond uni ; immobiles si l'appareil demande de
  réduire les animations). Les jauges et courbes du processeur, de la mémoire et du stockage gardent toujours leurs
  propres couleurs. Le changement est immédiat et suit votre compte sur tous vos appareils. Les consoles et l'éditeur de
  fichiers restent sombres dans les deux thèmes, pour la lisibilité du code.

Les administrateurs gèrent les comptes dans **Paramètres → Utilisateurs** : **Ajouter un utilisateur** (avec son
grade), changer le grade d'un compte avec la liste déroulante, ses **permissions** (icône bouclier), changer son
pseudo (icône @), définir un nouveau mot de passe (icône clé) ou supprimer un compte. Il reste toujours au moins un
administrateur.

**Le compte Master** (couronne) est celui créé à l'installation du panel. C'est un administrateur qui ne peut pas être
supprimé et dont le grade ne peut pas être changé ; seul son propriétaire peut modifier son pseudo et son mot de
passe. Sur un panel installé avant la version 1.6.4, le plus ancien administrateur devient le compte Master.

**Permissions d'un compte** (icône bouclier, comptes « Utilisateur ») :

- **Peut créer** : les types d'applications qu'il peut créer (Bot Discord, Site Node.js, Site statique, Serveur
  Minecraft, Serveur FiveM) ; un NAS ne se crée que par un administrateur ;
- **Applications au maximum** et **Serveurs de jeu au maximum** (0 : sans limite), parmi celles qu'il a créées ;
- **Mémoire par serveur** : la mémoire maximale qu'il peut donner à un serveur Minecraft (0 : sans limite) ;
- **Cœurs par serveur** : le nombre de cœurs du processeur qu'il peut donner à un serveur Minecraft (0 : sans
  limite). « Tous » ne lui est plus proposé, et ses serveurs déjà créés sont ramenés à cette limite à leur prochain
  démarrage (la console l'indique) ;
- **Accès SFTP et lecteur réseau**, **Statistiques de la machine** (la page Statistiques), **Supprimer ses
  applications** et **Domaine obligatoire** : ses sites et serveurs de jeu doivent avoir un nom de domaine (création
  refusée sans, et impossible de retirer le dernier).

Par défaut, un compte peut tout créer, sans limite, comme avant les permissions.

**Qui voit quelle application ?** Chaque application a un onglet **Utilisateurs** : la liste des comptes qui peuvent la
voir. Le bouton **Droits** d'un membre (administrateurs seulement) règle ce qu'il peut faire, droit par droit :
**Voir la console**, **Démarrer et arrêter**, **Gérer les fichiers** (aussi par SFTP et lecteur réseau), **Gérer les
variables**, **Déployer**, **Modifier les paramètres** et **Voir les statistiques**. Un nouveau membre les a tous ;
chaque changement est enregistré aussitôt, et les onglets qu'il n'a pas le droit d'utiliser lui sont masqués.

- Celui qui **crée** l'application est inscrit en tête de liste, avec un cadenas : il ne peut pas en être retiré, et il
  a tous les droits sur elle.
- Seuls les **administrateurs** ajoutent d'autres comptes avec **Donner l'accès**, et les retirent avec **Retirer** :
  le créateur et les membres voient la liste sans pouvoir la modifier (un utilisateur ne peut pas partager son
  application lui-même, il le demande à un administrateur).
- Les **administrateurs** voient toutes les applications : ils n'apparaissent donc pas dans les listes (sauf pour les
  applications qu'ils ont créées).
- Un utilisateur ne voit ni les applications des autres, ni leur nom, tant qu'on ne lui a pas donné accès.
- Les applications créées avant la version 1.2.4 ont pour créateur le premier administrateur.

> Les utilisateurs peuvent modifier le code des applications : ils peuvent donc exécuter du code sur la machine. Ne donnez
> un compte qu'à des personnes de confiance. La liste d'une application limite ce que chacun voit et fait **dans le
> panel**, mais toutes les applications tournent sous le même compte système : le code d'une application peut lire
> les fichiers des autres.

**Journal d'activité.** **Paramètres → Journal** (administrateurs) liste chaque action faite dans le panel, la plus
récente en haut : connexions (et échecs de connexion), création et réglages des applications, démarrages et arrêts,
déploiements, fichiers modifiés, accès donnés ou retirés, comptes, tunnel, mises à jour, redémarrages. Chaque ligne
indique la date, le compte, l'application concernée, le détail et l'adresse IP. Filtrez par compte, par application,
par type d'action, ou cherchez un nom de fichier, un domaine, une IP. L'icône horloge à côté d'un compte, dans
**Paramètres → Utilisateurs**, ouvre directement son activité.

Les mots de passe, les jetons et les valeurs des variables d'environnement ne sont jamais enregistrés (seulement les
noms des variables modifiées). Les 10 000 dernières actions sont conservées dans `/opt/astrapanel/data/audit.log`.

## 15. Sécuriser la machine

- **Panel** : mots de passe solides, et **jamais de redirection du port 8080** sur la box (sur un VPS : port 8080
  fermé au public, voir le pare-feu ci-dessous). Pour administrer à distance : domaine du panel en HTTPS via le
  tunnel Cloudflare, ou un VPN comme Tailscale ou WireGuard.
- **Code hébergé** : toutes les applications tournent sous le même utilisateur `astrapanel`. Une application peut donc
  lire les fichiers des autres, y compris leurs tokens. N'hébergez que du code en lequel vous avez confiance.
- **Pare-feu** : `ufw` n'autorise que le nécessaire. Le tunnel Cloudflare n'a besoin d'aucun port ouvert. Adaptez
  `192.168.1.0/24` à votre réseau local (sur un VPS, mettez l'adresse IP de votre connexion, ou n'ouvrez pas ces
  ports et passez par le tunnel Cloudflare) :

  ```bash
  sudo apt install -y ufw
  ```

  ```bash
  sudo ufw allow OpenSSH
  ```

  ```bash
  sudo ufw allow from 192.168.1.0/24 to any port 8080 proto tcp
  ```

  ```bash
  sudo ufw allow from 192.168.1.0/24 to any port 4000:4999 proto tcp
  ```

  ```bash
  sudo ufw allow from 192.168.1.0/24 to any port 2022 proto tcp
  ```

  ```bash
  sudo ufw enable
  ```

- **Mises à jour de sécurité automatiques** :

  ```bash
  sudo apt install -y unattended-upgrades
  ```

- **SSH** : préférez une connexion par clé (`ssh-copy-id admin@<ip-de-la-machine>` depuis un ordinateur Linux ou macOS), puis
  désactivez l'authentification par mot de passe dans `/etc/ssh/sshd_config` (`PasswordAuthentication no`).

## 16. Entretien : mises à jour, sauvegardes, journaux

**Mettre à jour AstraPanel depuis le panel.** En continu (toutes les **30 secondes**), le panel regarde la branche
`AstraPanel-Latest` sur GitHub et lit la version écrite dans son `package.json`. Si elle est plus récente que la
version installée, les administrateurs reçoivent une **notification** (cloche de la barre du haut) : « AstraPanel
X.Y.Z est disponible » ; un clic ouvre **Paramètres → Mises à jour** :

- vous voyez la **version installée**, la **dernière version publiée** et l'heure de la dernière vérification ;
- **Vérifier maintenant** (en haut à droite de la carte) : vérifie tout de suite ;
- **Mises à jour automatiques** (interrupteur, **OFF** par défaut) : sur **ON**, chaque nouvelle version est
  installée toute seule dès sa publication, sans clic. Une mise à jour qui échoue n'est retentée que 6 heures plus
  tard ;
- **Mettre à jour vers la X.Y.Z** : télécharge la nouvelle version et l'installe. Pendant la mise à jour, tout le
  panel est flouté et un écran de chargement indique où elle en est : demande envoyée, téléchargement, installation
  (avec le détail : paquets système, copie du panel…), redémarrage du panel, terminé. À la fin (une à trois minutes),
  la page **vide le cache du navigateur** et se recharge toute seule : pas de mélange entre l'ancienne et la nouvelle
  interface. Une page restée ouverte pendant une mise à jour faite ailleurs (autre onglet, SSH) fait de même. Cet
  écran s'affiche pour tous les comptes connectés, même quand la mise à jour a été lancée par un autre
  administrateur ou en SSH ; le journal complet reste dans **Paramètres → Mises à jour**.

> Si votre panel a été installé avant l'arrivée de cette fonction, faites une dernière mise à jour en SSH en
> réinstallant depuis la dernière version (étape 5, dans un nouveau dossier) : les suivantes se feront depuis le panel.

En SSH, la même mise à jour se lance avec :

```bash
sudo astrapanel-update
```

Pour revenir à une version précise (chaque version a sa branche `AstraPanel-V.X.Y.Z`), par exemple la 1.2.3 :

```bash
sudo astrapanel-update AstraPanel-V.1.2.3
```

Le panel proposera de nouveau la dernière version dans la minute. Ne revenez pas avant la 1.2.3 : les versions
plus anciennes ne savent pas suivre la branche `AstraPanel-Latest`.

**Journaux du panel** :

```bash
sudo journalctl -u astrapanel -f
```

Les journaux de chaque application sont dans la console du panel (bouton **Télécharger** pour le fichier complet) et
dans `/opt/astrapanel/data/logs/`. Le journal de la dernière mise à jour est dans `/var/log/astrapanel-update.log`.

La console affiche les **couleurs choisies par vos applications**, comme un terminal (chalk, picocolors, winston,
pino-pretty, les objets affichés par `console.log`…) : le panel leur donne la variable `FORCE_COLOR`, car sans
terminal la plupart des outils n'en mettent pas. Pour des journaux sans couleurs, ajoutez la variable `NO_COLOR`
(valeur `1`) dans l'onglet **Variables**. Le fichier téléchargé reste du texte brut, sans codes de couleur.

**Redémarrer ou éteindre la machine sans SSH.** **Paramètres → Hardware** (administrateurs) affiche la machine : nom,
modèle, processeur, mémoire, stockage, température (avec le ventilateur et l'alimentation quand la machine les
signale), système, adresse IP et durée depuis le dernier démarrage.
Les boutons **Éteindre** et **Redémarrer**, en haut à droite de la carte, demandent une validation :

- **Redémarrer** : la machine redémarre quelques secondes plus tard. Comme pendant une mise à jour, tout le panel est
  flouté avec un écran d'attente (demande envoyée, arrêt de la machine, redémarrage, panel de nouveau en ligne),
  affiché à tous les comptes connectés ; la page se recharge toute seule quand le panel est de nouveau en ligne (une à
  deux minutes). Le panel, le tunnel Cloudflare et les applications réglées sur **Démarrer avec la machine** repartent
  automatiquement ;
- **Éteindre** : la machine s'arrête proprement (applications, panel, système). L'écran d'attente indique **La machine
  est éteinte** ; tout reste hors ligne jusqu'à ce que vous la rallumiez à la main (bouton d'alimentation, ou en la
  débranchant puis la rebranchant pour un Raspberry Pi).

> Comme pour les mises à jour, le panel n'a pas lui-même le droit de redémarrer ou d'éteindre la machine : il dépose
> une demande que le petit service `astrapanel-reboot` (installé par `install.sh`) exécute en root. Une demande ne
> vaut que pour le démarrage en cours : un redémarrage en boucle est impossible.

**Shell de la machine.** **Paramètres → Shell** (administrateurs) est un vrai terminal sur la machine, comme une
connexion SSH, sans rien installer sur votre ordinateur. Il s'ouvre tout seul, avec le compte du panel (`astrapanel`),
dans le dossier des données du panel (`/opt/astrapanel/data`). `sudo` y fonctionne sans mot de passe : `sudo su` pour
passer en **root**, `sudo apt upgrade`, `sudo systemctl status astrapanel`… Après `exit`, le bouton **Reconnecter**
rouvre une session.

Le terminal gère les couleurs, les programmes plein écran (`nano`, `vim`, `htop`, `top`, `less`…), les flèches et
l'historique du shell, Tab, Ctrl+C, etc. Pour **copier**, sélectionnez le texte (puis Ctrl+C) ; pour **coller**,
Ctrl+V. Maj+Page haut / Page bas fait défiler les lignes précédentes. Chaque ouverture du Shell est notée dans le
**Journal** (catégorie Machine).

> Comme pour les mises à jour, le panel ne lance pas lui-même ce shell : il le demande au petit service
> `astrapanel-shell` (installé par `install.sh`), qui l'ouvre en dehors du panel ; c'est pour cela que `sudo` y
> fonctionne. Les applications, elles, ne peuvent pas utiliser `sudo`, et seul le panel peut demander un Shell.
>
> ⚠ **Un administrateur du panel a donc tous les droits sur la machine.** Les applications tournent avec le même
> compte que le panel : n'hébergez que du code de confiance (le vôtre, celui de personnes de confiance), car une
> application malveillante pourrait s'en prendre au panel puis, par lui, à la machine. Donnez le grade
> administrateur avec la même prudence qu'un accès root.

**Sauvegarder** applications, configuration, comptes et historique :

```bash
sudo tar czf ~/astrapanel-$(date +%F).tar.gz -C /opt/astrapanel data
```

Copiez ensuite l'archive ailleurs que sur la machine (`scp admin@<ip-de-la-machine>:astrapanel-*.tar.gz .` depuis
votre ordinateur). Pour **restaurer** sur une machine où AstraPanel est installé :

```bash
sudo systemctl stop astrapanel
```

```bash
sudo tar xzf astrapanel-AAAA-MM-JJ.tar.gz -C /opt/astrapanel
```

```bash
sudo chown -R astrapanel:astrapanel /opt/astrapanel/data && sudo systemctl start astrapanel
```

**Mot de passe oublié** :

```bash
sudo astrapanel-cli reset-password admin
```

**Désinstaller** (vos données restent dans `/opt/astrapanel/data`, ajoutez `--purge` pour tout supprimer) :

```bash
sudo ./uninstall.sh
```

## 17. Dépannage

**Le panel ne s'affiche pas.** Vérifiez qu'il tourne et lisez ses derniers messages :

```bash
sudo systemctl status astrapanel
```

```bash
sudo journalctl -u astrapanel -n 50
```

Vérifiez aussi l'adresse (`hostname -I` sur la machine donne son IP) et, si vous avez activé `ufw`, la règle du port 8080.

**Mon site affiche « 502 Bad Gateway ».** L'application est arrêtée, plantée, ou n'écoute pas sur le bon port.
Regardez la console : votre code doit utiliser `process.env.PORT`.

**`Error: listen EADDRINUSE`.** Le port est déjà utilisé par un autre programme : changez-le dans l'onglet
**Paramètres** de l'application, puis redémarrez-la.

**`npm install` échoue.** Lisez le message d'erreur dans la console. Une erreur `node-gyp` signifie qu'un module doit
être compilé : l'installateur a déjà ajouté les outils nécessaires, mais certains modules demandent des
bibliothèques supplémentaires (le nom est indiqué dans l'erreur, à installer avec `sudo apt install`).

**« main.py introuvable dans le dossier de l'application » (bot Python).** Le fichier lancé par la commande de
démarrage n'existe pas encore (code pas encore ajouté) ou porte un autre nom : ajoutez votre code, ou changez la
commande dans l'onglet **Paramètres** (par exemple `python3 bot.py`).

**`ModuleNotFoundError: No module named 'discord'` (bot Python).** Les dépendances ne sont pas installées :
vérifiez que `requirements.txt` les liste, puis cliquez sur **Installer les dépendances** (onglet **Déploiement**).
Si la création de l'environnement virtuel échoue (« ensurepip is not available »), installez `python3-venv` :
`sudo apt install -y python3-venv`.

**Le bot affiche « Token invalide ».** Régénérez le token dans le portail développeur Discord (onglet Bot →
Reset Token) et mettez-le à jour dans l'onglet **Variables**, puis **Enregistrer et redémarrer**.

**Le bot affiche « Used disallowed intents ».** Votre code demande un *intent* privilégié (contenu des messages,
membres, présences) : activez-le dans l'onglet **Bot** du portail développeur.

**Les commandes slash n'apparaissent pas.** Vérifiez que le bot a été invité avec le scope
`applications.commands`, puis redémarrez Discord.

**« Trop de plantages d'affilée ».** Après 10 plantages rapprochés, le panel arrête de relancer l'application pour ne
pas surcharger la machine. Corrigez l'erreur visible dans la console puis cliquez sur **Démarrer**.

**« Pas de package.json dans le dossier de l'application ».** La commande de démarrage passe par npm (`npm start`)
alors que le dossier de l'application ne contient pas encore de `package.json` (dossier vide, code pas encore
ajouté). npm irait alors chercher le `package.json` d'un dossier parent… celui du panel : le panel refuse donc de
lancer l'application. Ajoutez votre code (onglet **Fichiers**, ou dépôt Git / archive dans l'onglet **Déploiement**),
ou changez la commande de démarrage dans l'onglet **Paramètres** (par exemple `node index.js`).

**« La commande de démarrage de cette application lance AstraPanel lui-même ».** Le panel ne peut jamais être lancé
par une de ses applications (ni tourner deux fois sur la machine) : il refuse de démarrer, et l'application est
arrêtée sans être relancée. Corrigez sa commande de démarrage (onglet **Paramètres**).

**Tunnel Cloudflare : « Cloudflare : … » lors de la connexion.** Le jeton d'API n'a pas les bonnes permissions
(revoyez l'[étape 5.1 du tutoriel Cloudflare](CLOUDFLARE.md#51-créer-un-jeton-dapi-cloudflare)) ou a expiré. Si le tunnel reste sur « Connexion… », lisez son journal en bas de la page
**Paramètres → Tunnel Cloudflare**.

**Tunnel Cloudflare : « Conflit DNS ».** Un enregistrement existe déjà pour ce domaine chez Cloudflare. Cliquez sur
**Remplacer** (ou supprimez-le vous-même dans le tableau de bord Cloudflare puis **Synchroniser**).

**« La branche AstraPanel-version… n'existe pas sur le dépôt ».** Votre panel est antérieur à la version 1.2.3 et
cherche encore les anciennes branches. Réinstallez-le une fois en SSH depuis `AstraPanel-Latest` (vos applications et
comptes sont conservés) :

```bash
rm -rf ~/AstraPanel && git clone -b AstraPanel-Latest https://github.com/rizaky-myapps/AstraPanel.git ~/AstraPanel
```

```bash
cd ~/AstraPanel && sudo ./install.sh
```

Les mises à jour suivantes se feront depuis le panel.

**Une application apparaît « plantée » alors qu'elle tournait encore en arrière-plan.** Plus possible : quand le panel
affiche une application arrêtée ou plantée, il arrête aussi les programmes qu'elle aurait laissés en arrière-plan
(lancés depuis son dossier avec `&`, `nohup`, `pm2`, ou restés d'une ancienne instance), et le note dans la console.
Lancez votre serveur directement (par exemple `node server.js`) pour que le panel puisse le surveiller. Le panel
refuse aussi de lancer une application qui contient AstraPanel lui-même (un panel dans le panel).

**« Le port X est déjà utilisé par … » (ou `EADDRINUSE` dans la console).** Avant de démarrer un site, le panel
vérifie que son port est libre et indique dans la console qui l'occupe :

- **un ancien processus de la même application** resté en marche (après une coupure, par exemple) : le panel l'arrête
  tout seul puis démarre l'application ;
- **une autre application** du panel, ou **un autre programme** (avec son numéro de processus) : choisissez un autre
  port dans l'onglet **Paramètres** de l'application, ou arrêtez ce programme ;
- si la console indique « Votre code écoute sur le port X, alors que le panel lui a attribué le port Y » : votre code
  utilise un port écrit en dur. Remplacez-le par `process.env.PORT`.

**La mise à jour depuis le panel échoue.** Le journal de la mise à jour s'affiche dans **Paramètres → Mises à jour**.
Si le dépôt GitHub est privé, il doit avoir été cloné avec un jeton dans l'URL pour que la machine puisse le télécharger.
Les messages du service sont aussi visibles avec :

```bash
sudo journalctl -u astrapanel-update -n 50
```

**Un `git push` ne redéploie pas l'application.** Ouvrez l'onglet **Déploiement** : la liste **Derniers appels
reçus** indique si GitHub a appelé le panel et ce qui s'est passé (voir l'[étape 13](#13-déploiement-automatique-depuis-github)).
L'erreur « git fetch a échoué : dépôt privé » signifie que le panel n'a pas le droit de lire le dépôt : ajoutez un
jeton dans l'URL ou une clé de déploiement SSH.

**Le site ne s'ouvre pas depuis Internet.** Consultez la partie dépannage du [tutoriel Cloudflare](CLOUDFLARE.md#9-dépannage).

**« Sous-tension détectée » ou machine qui redémarre toute seule.** L'alimentation est insuffisante ou défaillante :
utilisez celle recommandée par le fabricant et un câble de qualité. Vérifiez aussi la température dans
**Paramètres → Hardware** : une machine qui surchauffe peut s'éteindre d'elle-même.

**Où sont les fichiers ?**

| Chemin | Contenu |
| --- | --- |
| `/opt/astrapanel` | Code du panel (mis à jour par `install.sh` ou depuis le panel) |
| `/opt/astrapanel/data/apps/<id>/` | Fichiers de chaque application |
| `/opt/astrapanel/data/logs/` | Journaux des applications et du tunnel |
| `/opt/astrapanel/data/db.json` | Configuration des applications, comptes, paramètres |
| `/opt/astrapanel/data/metrics.json` | Historique des graphiques de la machine (jusqu'à 7 jours) |
| `/opt/astrapanel/data/app-metrics.json` | Historique des statistiques de chaque application (jusqu'à 7 jours) |
| `/opt/astrapanel/data/bin/cloudflared` | Programme du tunnel Cloudflare, téléchargé par le panel |
| `/var/lib/astrapanel/source` | Copie du dépôt GitHub utilisée par les mises à jour |
| `/etc/systemd/system/astrapanel.service` | Service systemd du panel |
| `/etc/systemd/system/astrapanel-update.*` | Service de mise à jour (lancé quand le panel le demande) |
