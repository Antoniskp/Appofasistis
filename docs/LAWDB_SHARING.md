# Share LawDB collections

## Download or help seed

1. Ask the publisher for `subscribe-lawdb.json`. It contains their public signing key and a signed copy of the catalogue. Get it from a source you trust.
2. In Appofasistis, open **Τοπικά δεδομένα → Κοινόχρηστες συλλογές LawDB**, open the file, and select a year or download all years. Revisions of years already downloaded can install automatically while the app is running.
3. To help share, install [aria2 for your operating system](https://github.com/aria2/aria2/releases/latest) and make `aria2c` available on `PATH`. On Windows you can also set `LAWDB_ARIA2` in `.env` to the full path of `aria2c.exe`. Enable BitTorrent in the app and save your preferred cache size and upload limit. Leave Appofasistis running to seed.

With BitTorrent enabled, Appofasistis tries peers first and uses the release server over HTTPS if they cannot finish. Peer connections share your IP address with the swarm. Without aria2, HTTPS still works. A torrent starts seeding once a participant has the verified package. The original publisher can then go offline while other seeders stay reachable.

Packages contain verified-source law text, provision and citation records, and links to original publications. Original PDFs are opened from their official sources. Personal notes, revisions, jobs, credentials, and saved PDF paths stay local. Updates merge by stable law identity. An edition can update source text it previously installed. If a user edits that source locally, future releases preserve the local version. Years remain available offline once imported, even if the package is evicted from the seeding cache.

## Publish from Appofasistis

Prepare reviewed laws in the local library using the normal importers. To invite friends to add missing laws, assign gaps from the Gazette index and use the [AI contribution guide](LAWDB_AI_CONTRIBUTIONS.md) for source-backed submissions. Review each submission before importing and publishing it.

Generate a signing key once. Keep the private key in a separate directory.

```powershell
npm run laws:release -- keygen data/lawdb-signing
```

With the local Neo4j database running, publish a year. Use the actual URL where you will place the catalogue.

```powershell
npm run laws:release -- publish --year=2026 --key=data/lawdb-signing/private.pem --out=output/lawdb-public --url=https://downloads.example.org/lawdb/manifest.json
```

Copy the contents of `output/lawdb-public` to static hosting at that URL. Serve package files as `application/octet-stream` or `application/gzip` with their bytes intact. Publish new packages before replacing `manifest.json` and the subscription file. Keep using the same output directory and key for later releases so catalogue sequences and yearly revisions advance. Keep at least one reachable seed or HTTPS mirror. BitTorrent uses distributed peer discovery by default. A publisher can supply an additional tracker with `--tracker=URL`.

Share the URL for `subscribe-lawdb.json` with friends. If you add anything to Appofasi, one link to that file is sufficient. Appofasistis handles access to the catalogue, signature and checksum verification, downloading, merging, and seeding. For an offline publisher test, give a fresh user the subscription file in advance, stop the original host, and keep a reachable peer seeding that exact edition.
