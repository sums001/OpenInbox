# Backing up and restoring OpenInbox

Everything an OpenInbox instance knows lives in your own Cloudflare account. Nobody else keeps a copy, so backups are up to you. This guide covers what to keep, how to copy it, and how to bring it back.

The commands use [Wrangler](https://developers.cloudflare.com/workers/wrangler/). Run them from a clone of your copy of the repository, after `npx wrangler login`. `openinbox` is the default database name; if you changed it on the Deploy form, use yours. You can see it under **Storage & databases → D1** in the Cloudflare dashboard.

## What to back up

| What | Where | Holds |
| --- | --- | --- |
| **The D1 database** | Your Cloudflare account | All mail (text-only mode keeps everything here), users, mailboxes, settings, and stored credentials, encrypted |
| **The R2 bucket** | Your Cloudflare account, only if you turned on attachment storage | `raw/` (received `.eml` files), `sent/` (sent `.eml` files), `uploads/` (attachments being composed) |
| **`ENCRYPTION_KEY`** | A secret on the Worker, and the recovery key setup showed you once | The key that decrypts stored credentials. It is not in D1 or R2 |

### The encryption key

Keep the recovery key somewhere separate from your backups, such as a password manager. Don't keep it in the same place as the database copies.

- It decrypts the Cloudflare API token, your sending providers' API keys and SMTP passwords, and the R2 keys stored in D1.
- It also protects the secrets used for two-factor authentication (TOTP). If you restore without the original key, the app may be unable to verify authenticator codes. In the current sign-in flow, recovery codes don't help if the stored TOTP secret can't be decrypted, because the app decrypts it before it checks them.
- Claiming the instance and recovering the owner account need it.
- Apart from these secrets, mail, users and settings are **not** encrypted with it. If you lose the key you keep your mail, but you'll have to enter every credential again.

A backup of the database contains all your mail in plain text. Encrypt backup files before they leave your computer, and store them somewhere independent of your Cloudflare account.

## Backing up the database

### Time Travel: point-in-time restore, always on

D1 keeps a history of every database: 7 days on the Workers Free plan, 30 days on Workers Paid. It needs no setup and is the quickest way back from a mistake.

```sh
npx wrangler d1 time-travel info openinbox                                  # the current bookmark
npx wrangler d1 time-travel info openinbox --timestamp=2026-12-20T09:00:00Z # the bookmark at a time
```

Time Travel lives inside the database. If the database itself is deleted, or you need a copy older than the window, you need an export.

### Exports: a copy you keep

`wrangler d1 export` can't export the whole database in one go, because the search index (`messages_fts`) is a virtual table:

```
D1 Export error: cannot export databases with Virtual Tables (fts5)
```

Export the regular tables instead. The search index is rebuilt from them when you restore. List the tables:

```sh
npx wrangler d1 execute openinbox --remote --command "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'messages_fts%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations' ORDER BY name"
```

Then export their contents, passing every name from the list with `--table`:

```sh
npx wrangler d1 export openinbox --remote --no-schema --output=openinbox-data.sql \
  --table=addresses --table=api_keys --table=attachments ...
```

Also write down which OpenInbox version the backup comes from. The admin overview shows it. You restore into that version, as described below.

> [!WARNING]
> Don't drop `messages_fts` to make a full export work. Triggers on `message_bodies` write to it, so on a live instance every incoming message fails to store until it's back.

Some notes:

- An export reads every row, which counts toward the free plan's daily reads (5 million). Run it once a day at most for a large mailbox.
- The tables are read one after another, not as one snapshot. Mail that arrives during the export can be in some tables and not others. Run it at a quiet time; the restore below copes with a few such rows.

## Backing up R2

If attachment storage is on, copy the bucket with any S3-compatible tool. For example, with [rclone](https://rclone.org/s3/#cloudflare-r2) and an R2 API token that can read the bucket:

```sh
rclone sync r2:openinbox-mail ./openinbox-r2
```

D1 and R2 have no joint snapshot, so a database copy and a bucket copy taken at different times can disagree. To check a bucket copy against the database, list every object the database refers to:

```sh
npx wrangler d1 execute openinbox --remote --command "SELECT raw_key FROM messages WHERE raw_store = 'r2' AND raw_key IS NOT NULL UNION ALL SELECT upload_key FROM attachments WHERE upload_key GLOB 'uploads/*' UNION ALL SELECT storage_key FROM uploads"
```

This includes pending uploads that haven't been attached to a message yet. If a key is missing from the copy, check the source bucket and the timing of both backups before assuming data was lost. If the original `.eml` of a message is gone, the text and HTML saved in D1 stay readable, but attachments that were read from that file are lost. Messages that couldn't be parsed yet, or whose body was clipped to fit in the database, need the file for their full content.

## Restoring

### From Time Travel

This restores the database in place. Everything written after that moment is lost, including mail that arrived since:

```sh
npx wrangler d1 time-travel restore openinbox --timestamp=2026-12-20T09:00:00Z
```

Wrangler prints the bookmark from before the restore. Keep it: `--bookmark=<that bookmark>` undoes the restore.

### From an export, into a new database

1. **Deploy the same version the backup came from.** Then the schema matches the data exactly. Update afterwards in the usual way; the Worker applies newer migrations itself. Restoring a backup into an older version than the one it came from doesn't work.
2. **Create the database and its schema** from that version's migrations:
   ```sh
   npx wrangler d1 create openinbox-restored
   npx wrangler d1 migrations apply openinbox-restored --remote
   ```
   This also creates the search index and the triggers that fill it.
3. **Import the data:**
   ```sh
   npx wrangler d1 execute openinbox-restored --remote --file=openinbox-data.sql
   ```
   The search index fills itself as `message_bodies` is imported. If search ever misses messages, rebuild the index:
   ```sh
   npx wrangler d1 execute openinbox-restored --remote --command "INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')"
   ```
4. **Point the Worker at it.** In your copy of the repository, set `database_name` and `database_id` in `wrangler.jsonc` to the new database (`wrangler d1 create` printed its id) and push. Cloudflare redeploys. Updates keep these two values.
5. **Use the same `ENCRYPTION_KEY`.** If it's still set on the Worker, there's nothing to do. Otherwise set your recovery key again with `npx wrangler secret put ENCRYPTION_KEY`. It has to be the key the backup was made with: with any other key, the stored credentials can't be decrypted.
6. **R2:** if you also lost the bucket, copy your backup into a bucket, then enter its R2 keys again in **Admin → Integrations**.

### Testing a restore

Test your backups now and then. Don't test with the live instance. A second copy of an instance with working credentials could send queued mail or run its cron jobs.

- Import the export into a local database instead: `npx wrangler d1 migrations apply openinbox --local`, then `npx wrangler d1 execute openinbox --local --file=openinbox-data.sql`. Check a few tables with `--command`.
- Or restore into a separate Cloudflare account that has no domains and no sending providers.

The export, local import and search steps above were tested against a local database built from this repository's migrations. The `--remote` commands and the rclone step weren't run against a live instance. If one behaves differently for you, please open an issue.
