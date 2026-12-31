CREATE TABLE IF NOT EXISTS mailboxes (
  address TEXT PRIMARY KEY COLLATE NOCASE, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  folder TEXT NOT NULL CHECK(folder IN ('inbox','sent')),
  mailbox TEXT NOT NULL REFERENCES mailboxes(address),
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  snippet TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  unread INTEGER NOT NULL CHECK(unread IN (0,1)),
  attachments INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  trashed INTEGER NOT NULL DEFAULT 0 CHECK(trashed IN (0,1)),
  forward_status TEXT,
  provider_id TEXT,
  payload_hash TEXT
);
CREATE INDEX IF NOT EXISTS folders ON messages(trashed,folder,created_at DESC);
CREATE INDEX IF NOT EXISTS per_address ON messages(mailbox,trashed,folder,created_at DESC);
CREATE INDEX IF NOT EXISTS unread ON messages(mailbox) WHERE unread=1 AND trashed=0 AND folder='inbox';
CREATE INDEX IF NOT EXISTS messages_trash_page ON messages(trashed,created_at DESC,id DESC) WHERE trashed=1;

CREATE TABLE IF NOT EXISTS removed_mailboxes (
  address TEXT PRIMARY KEY COLLATE NOCASE REFERENCES mailboxes(address),
  removed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_routes (
  target TEXT PRIMARY KEY COLLATE NOCASE,
  routing TEXT NOT NULL CHECK(routing IN ('exact','catch_all','unknown')),
  checked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sender_keys (
  domain TEXT PRIMARY KEY COLLATE NOCASE,
  sealed_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS resend_releases (
  domain TEXT PRIMARY KEY COLLATE NOCASE,
  retired_hashes TEXT NOT NULL,
  released_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS setup_locks (
  domain TEXT PRIMARY KEY COLLATE NOCASE,
  holder TEXT NOT NULL,
  expires INTEGER NOT NULL
);
