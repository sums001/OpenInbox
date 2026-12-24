// The message sequence for polling (see migration 0005): statements that give a message the next
// number. Run them in the batch that makes the message visible, so numbers follow commit order.
//
// The number is the time in milliseconds, or one more than the last number when that isn't larger.
// It always grows, and `since` needs no lookup: a time is already a place in the sequence.
export function nextSeqStmts(db: D1Database, messageId: number): D1PreparedStatement[] {
  return [
    db
      .prepare("INSERT INTO sequences (name, value) VALUES ('messages', ?) ON CONFLICT (name) DO UPDATE SET value = MAX(value + 1, excluded.value)")
      .bind(Date.now()),
    db.prepare("UPDATE messages SET seq = (SELECT value FROM sequences WHERE name = 'messages') WHERE id = ?").bind(messageId),
  ];
}

// The cursor to start polling from for messages that became visible at `since` or later. A time in
// the future starts from now.
export async function cursorSince(db: D1Database, since: number): Promise<number> {
  const last = (await db.prepare("SELECT value FROM sequences WHERE name = 'messages'").first<{ value: number }>())?.value ?? 0;
  return Math.max(0, Math.min(Math.ceil(since) - 1, last));
}
