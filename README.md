# Sync Jellyfin watched status

This service finds TubeArchivist inventory records that are queued for a Jellyfin watched-status reset, matches them to Jellyfin video filenames using the YouTube ID, and marks the matching items unwatched. It records progress in MongoDB so incomplete work can be retried. A completed Jellyfin reset also queues the TubeArchivist reset in the inventory record.

## Requirements

- Node.js 20 or newer
- A MongoDB database containing the TubeArchivist `video_inventory` collection
- A Jellyfin server and an API key with access to the selected users' libraries and permission to update playback state

## Configure

Copy `.env.sample` to `.env`, then fill in the settings:

| Variable | Required | Description |
| --- | --- | --- |
| `MONGODB_URI` | Yes | MongoDB connection URI |
| `MONGODB_DATABASE` | No | Database name; defaults to `tubearchivist` |
| `JELLYFIN_URL` | Yes | Jellyfin base URL, such as `http://jellyfin:8096` |
| `JELLYFIN_API_KEY` | Yes | Jellyfin API key, kept in the environment and sent only as `Authorization: MediaBrowser Token="…"` |
| `JELLYFIN_SYNC_USERS` | No | Comma-separated Jellyfin user names to process. Empty means all users returned by Jellyfin. |
| `JELLYFIN_RESET_IDS` | No | Comma-separated 11-character YouTube IDs to manually queue for reset |
| `JELLYFIN_DRY_RUN` | No | Defaults to dry run. Set to `false` to perform resets and update MongoDB. |

Keep `.env` private and never commit or print the API key. The API key is not added to request URLs or logged by the application.

The inventory query selects records where `tubeArchivist.present` is `true` and the Jellyfin reset status is `pending` or `partial`, or the watched reset status is `pending`. Matching Jellyfin video filenames must contain the 11-character YouTube ID as the filename stem (for example, `AbCdEfGhI12.mp4`).

## Run locally

```sh
npm install
npm start
```

The default is a dry run, which reports what would be reset without making Jellyfin or MongoDB changes. To run live, set `JELLYFIN_DRY_RUN=false` in `.env` and start the service again.

## Run with Docker Compose

Set the same variables in the environment or a local `.env` file, then run:

```sh
docker compose up --build
```

The Compose service passes `JELLYFIN_API_KEY` from the environment into the container. Keep that value in a private environment file or secret manager.

## Logs

Application log timestamps use India Standard Time (IST, `Asia/Kolkata`) in `YYYY-MM-DD HH:mm:ss IST` format. MongoDB attempt timestamps are stored as UTC dates.
