# Trakt to Letterboxd sync

A self-hosted service that adds the films you watch and rate on Trakt to your Letterboxd diary, without duplicating what is already there.

## Start

Download [`compose.yaml`](compose.yaml) and run:

```bash
docker compose up -d
```

Open <http://localhost:8080>, then:

1. **Connect Trakt.** Press Connect and enter the code it shows you on Trakt.
2. **Connect Letterboxd.** A browser opens inside the page. Sign in and tick **Remember me**. The service keeps the session cookie, not your password.
3. **Add past watches** if you want. Pick a period and you get a list of what is new and what Letterboxd already has. Nothing is added until you confirm. You can repeat this for any period, at any time.

After that, new Trakt watches and ratings sync every hour. You can change the interval in Settings.

### On a NAS or home server

Use [`compose.nas.yaml`](compose.nas.yaml) instead. Set `APP_PASSWORD` in it, then open `http://<address>:8080`. On Synology, paste it into a new project in Container Manager.

The image supports 64-bit Intel/AMD and ARM. To update, run `docker compose pull && docker compose up -d`.

Run only one copy per Letterboxd account.

## How duplicates are avoided

- Before every import, the service reads your Letterboxd diary for the dates involved and matches films by their exact Letterboxd page, found through the TMDB or IMDb ID.
- The same film logged one day apart counts as the same watch, which covers late nights and time zones. You can change this to 0–3 days in Settings.
- One diary entry only accounts for one watch, so real rewatches on neighbouring days are kept.
- Several Trakt watches of one film on one day become one diary entry.
- If the diary cannot be read with certainty, nothing is added.
- If you delete a synced entry from Letterboxd, automatic sync does not bring it back. A period check lists it, unticked.

Films only: TV, reviews and deletions are not synced.

## Ratings

- A Trakt rating goes to the watch it belongs to: the last one on or before the day you rated.
- Rate a film on Trakt later, and its existing Letterboxd entry gets the rating at the next sync. If you then change it on Trakt, it changes in Letterboxd too.
- A rating you gave in Letterboxd yourself is never replaced, unless you turn that on in Settings.
- Ratings from before you connected come over with a period check, where you can review them first.

## Watchlist

Once a watch is in your Letterboxd diary, the film is taken off your Letterboxd watchlist. Only films the sync handles are touched. You can turn this off in Settings.

## Good to know

- **Letterboxd has no public API for this**, so the service uses a real browser and Letterboxd's own CSV importer. Letterboxd's terms restrict automated tools that access or copy data from the site. Use this for your own account and at your own judgement.
- **Human checks and sign-outs.** The service does not bypass Letterboxd's human check. If one appears, or your session ends, it retries later with growing pauses and shows a notice on the page. Set `NOTIFY_URL` to be told elsewhere.
- **Access from other machines.** By default only this machine can open the page. To change that, set `APP_PASSWORD` in `.env` and change the port line in `compose.yaml`. The page controls a browser signed in to your Letterboxd account, so use a strong password, and HTTPS if it leaves your network.
- **Data** lives in the `data` volume: Trakt tokens, sync history and the browser profile. Treat backups of it as secret.
- Chromium runs without its own sandbox because Docker's default profile blocks it. The container is the boundary, and the service only opens Letterboxd in it.

| `.env` setting | Purpose |
| --- | --- |
| `APP_PASSWORD` | Password for the page. Required to open it from another machine. |
| `TRAKT_CLIENT_ID`, `TRAKT_CLIENT_SECRET` | Use your own [Trakt app](https://developer.trakt.tv/apps/new) instead of the built-in one. The secret is only needed if Trakt asks for it. While the built-in app is a Development app, Trakt limits it to its owner and 16 invited people. |
| `NOTIFY_URL` | URL that receives a plain-text POST when the sync needs you, such as an ntfy topic. |

## Development

```bash
npm ci
npm test           # matching logic
npm run test:e2e   # whole service in Docker, against stand-in Trakt and Letterboxd sites
docker build -t ghcr.io/nyakaspeter/trakt-letterboxd-sync .   # then docker compose up -d
```

`server/` is the service, `web/` the page, and `bridge/` a small extension that lets the service control the container's browser. If Letterboxd changes its pages, `bridge/page.js` is the file to update.

Every push to `main` runs the tests and publishes the image to GitHub's container registry.

This project is not affiliated with Trakt or Letterboxd.
