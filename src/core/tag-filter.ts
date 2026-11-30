/** Build SQL clause and params for AND-logic tag filtering on a document alias. */
export function buildTagFilter(
  tags: string[] | undefined,
  docAlias: string,
): { clause: string; params: unknown[] } {
  if (!tags || tags.length === 0) return { clause: "", params: [] };
  const normalized = tags.map((t) => t.trim().toLowerCase());
  const placeholders = normalized.map(() => "?").join(", ");
  const clause = ` AND ${docAlias}.id IN (
    SELECT dt_f.document_id FROM document_tags dt_f
    JOIN tags t_f ON t_f.id = dt_f.tag_id
    WHERE t_f.name IN (${placeholders})
    GROUP BY dt_f.document_id
    HAVING COUNT(DISTINCT t_f.name) = ?
  )`;
  return { clause, params: [...normalized, normalized.length] };
}
