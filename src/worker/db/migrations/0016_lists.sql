-- Mailing lists: an address (like all@) that fans each message out to its members. Members are
-- OpenInbox mailboxes (a copy lands in each inbox) or outside addresses (forwarded through Email
-- Routing once Cloudflare has verified them, see forward_destinations).

CREATE TABLE lists (
  id INTEGER PRIMARY KEY,
  domain_id INTEGER NOT NULL REFERENCES domains (id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  -- Who may post: 'members' (the list's own members), 'domain' (any address on a connected
  -- domain) or 'anyone'. Except for 'anyone', the sender must pass SPF/DMARC.
  post_policy TEXT NOT NULL DEFAULT 'members',
  created_at INTEGER NOT NULL
);

CREATE TABLE list_members (
  id INTEGER PRIMARY KEY,
  list_id INTEGER NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  mailbox_id INTEGER REFERENCES mailboxes (id) ON DELETE CASCADE,
  address TEXT COLLATE NOCASE,   -- an outside address, when mailbox_id is NULL
  created_at INTEGER NOT NULL,
  CHECK ((mailbox_id IS NULL) != (address IS NULL))
);
CREATE UNIQUE INDEX list_members_list_mailbox ON list_members (list_id, mailbox_id) WHERE mailbox_id IS NOT NULL;
CREATE UNIQUE INDEX list_members_list_address ON list_members (list_id, address) WHERE address IS NOT NULL;
CREATE INDEX list_members_mailbox ON list_members (mailbox_id);

-- Inbox copies of a list post share one raw message; deleting a copy looks for the others here.
CREATE INDEX messages_shared_raw ON messages (raw_key) WHERE raw_key >= 'raw/list/' AND raw_key < 'raw/list0';
