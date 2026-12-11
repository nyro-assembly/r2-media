# r2-media

Ranger un fichier média (audio, vidéo, image) dans Cloudflare R2 et ne garder que son lien.

Le fichier part dans le bucket R2. Le dépôt ou la page ne garde qu'une adresse, par exemple
`https://media.exemple.org/sugi/7737a5b44377899e/prise-jamai-1.m4a`. Le dépôt reste léger et le
média ne dépend plus d'une machine.

Version 0.1.1, par Nyro (équipe A4), pour la G.Music Assembly. Aucune dépendance : Node 18 ou plus suffit.

## Ce que ça fait

| commande | effet |
|---|---|
| `r2-media put prise.m4a` | envoie le fichier, affiche son lien |
| `r2-media put prise.m4a --record` | pareil, et note le lien dans `r2-media.jsonl` à la racine du dépôt |
| `r2-media put prise.m4a --dry-run` | montre la clé et le lien sans rien envoyer (pas besoin de clés) |
| `r2-media list` | liste les fichiers de ce dépôt dans le bucket |
| `r2-media verify <lien>` | vérifie que le fichier est toujours là et intact |
| `r2-media verify --all --public` | vérifie chaque lien noté dans `r2-media.jsonl`, et que le lien public répond |
| `r2-media rm <clé> --yes` | supprime un fichier (sans `--yes`, refuse) |
| `r2-media doctor` | montre la configuration trouvée, clés cachées, sans appel réseau |

Le lien sort seul sur la sortie standard, donc dans un script :

```bash
LIEN=$(r2-media put prise.m4a)
```

## L'ajouter à un dépôt

Depuis npm :

```bash
npm install --save-dev r2-media
npx r2-media put mon-fichier.m4a
```

Depuis un dépôt Python ou un script shell, on appelle la commande :

```python
lien = subprocess.run(["r2-media", "put", chemin], capture_output=True, text=True, check=True).stdout.strip()
```

Dans du code Node :

```js
import { loadConfig, createMediaStore } from 'r2-media';
const store = createMediaStore({ config: loadConfig().config });
const { url } = await store.put('prise.m4a');
```

## Configurer

Cinq valeurs, données par des variables d'environnement ou par un fichier. Aucune n'est écrite
dans le code.

| variable | ce que c'est |
|---|---|
| `R2_ACCOUNT_ID` | l'identifiant du compte Cloudflare (ou `R2_ENDPOINT` pour l'adresse complète) |
| `R2_ACCESS_KEY_ID` | la clé d'accès du jeton R2 |
| `R2_SECRET_ACCESS_KEY` | le secret du jeton R2 |
| `R2_BUCKET` | le nom du bucket |
| `R2_PUBLIC_URL` | l'adresse publique du bucket |
| `R2_MEDIA_NAMESPACE` | facultatif : le début de chaque clé. Par défaut, le nom du dépôt git |

Le fichier est cherché dans cet ordre : `$R2_MEDIA_ENV_FILE`, puis `~/.config/r2-media/r2.env`, puis
`~/.config/gbravo/r2.env` (celui que gmtermux utilise déjà sur eury, avec ses noms `R2_ACCESS_KEY`
et `R2_SECRET_KEY`, acceptés tels quels). Modèle : `r2.env.example`.

```bash
mkdir -p ~/.config/r2-media
cp r2.env.example ~/.config/r2-media/r2.env
chmod 600 ~/.config/r2-media/r2.env     # r2-media avertit si d'autres peuvent le lire
r2-media doctor
```

Le jeton à créer dans Cloudflare : R2 → Manage API tokens → « Object Read & Write », limité à ce
seul bucket. Un tel jeton ne peut rien faire d'autre sur le compte.

## Comment les clés sont nommées

```
<namespace>/<16 premiers caractères du sha256 du fichier>/<nom du fichier nettoyé>
sugi/7737a5b44377899e/prise-jamai-1.m4a
```

L'empreinte du contenu est dans la clé. Conséquences :

- une clé ne désigne jamais deux fichiers différents. Un lien écrit dans un dépôt désigne pour
  toujours les octets qu'il désignait ce jour-là ;
- renvoyer le même fichier ne crée pas de doublon : même clé, même lien, rien n'est réenvoyé ;
- si un autre objet occupe déjà la clé, r2-media refuse et n'écrase rien ;
- le nom lisible reste à la fin, pour que le lien se comprenne et que le téléchargement garde un
  bon nom.

Chaque objet porte aussi son sha256 complet (métadonnée), ce qui permet à `verify` de contrôler le
fichier sans le télécharger.

## Le type des fichiers

Le type envoyé à R2 (`Content-Type`) vient de l'extension : audio, vidéo, image, texte, et depuis
0.1.1 les fichiers web (`.html`, `.htm`, `.css`, `.js`, `.mjs`, `.json`, `.xml`, `.ico`). Une page
`.html` est donc affichée par le navigateur au lieu d'être téléchargée. Une extension inconnue part
en `application/octet-stream`.

## Le lien public

`R2_PUBLIC_URL` est soit l'adresse `https://pub-….r2.dev` que Cloudflare donne au bucket, soit un
domaine à soi (par exemple `media.gmusicassembly.com`). Cloudflare réserve l'adresse r2.dev aux
essais : elle est limitée en débit et peut répondre 429. Pour des liens qui durent, un domaine à
soi est la voie prévue.

Un lien public est lisible par quiconque l'a. Ne pas y mettre une voix ou un document privé.

## Tests

```bash
npm test
```

Les tests ne touchent pas Cloudflare. Ils lancent un faux serveur R2 sur 127.0.0.1 qui vérifie
chaque signature et l'empreinte de chaque envoi, comme R2 le fait. Dans les tests qui font
des requêtes, toute requête https est bloquée avant de partir. La signature est vérifiée sur quatre exemples publiés par AWS et comparée à
celle de botocore (la bibliothèque de la commande `aws`) sur les requêtes exactes que r2-media
envoie à R2.

## Ce qui n'est pas fait

- fichiers de plus de 5 Gio moins 5 Mio, la limite d'un envoi unique chez R2 (il faudrait l'envoi en plusieurs parties) ;
- liens privés temporaires (URL signées) pour un bucket non public ;
- reprise d'un envoi interrompu.

## DeepDiver : comprendre le plug

Un DeepDiver (NotebookLM) explique le paquet et comment le brancher partout où
on veut stocker quelque chose : vidéo explicative de 6 min 09, infographie du
pipeline et rapport interactif.

- Cahier DeepDiver : https://notebook.google.com/notebook/b2388781-211f-420f-a16c-255e5cfd1969
- Guide, copie hébergée par r2-media lui-même : https://media.gmusicassembly.com/r2-media/5e9b58761fdb680f/deepdiver-r2-media-guide.html
- Guide, texte Markdown : https://media.gmusicassembly.com/r2-media/0dacab196a53e117/deepdiver-r2-media-guide.md
- Page d'accueil du domaine, qui présente le paquet et le DeepDiver : https://media.gmusicassembly.com/index.html

La page d'accueil vient de `site/index.html` et se publie avec `node scripts/web.js home` (clé
`index.html`, cache de 5 minutes, car la page change). Le guide HTML avait été envoyé avec 0.1.0, en
`application/octet-stream` : `node scripts/web.js retype` l'a renvoyé sous la même clé, mêmes
octets, en `text/html`, donc le lien n'a pas changé. Ces deux écritures ne sont pas dans le paquet
npm, et `r2-media put` refuse toujours d'écraser une clé.
