// Opt-in pagination. Without ?page/?limit this returns the plain array
// (so existing web clients are unaffected). With them, it returns a paginated
// envelope that native apps can use for infinite scroll / pages.
export function paginate(rows, query = {}) {
  if (query.page === undefined && query.limit === undefined) return rows;
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
  const total = rows.length;
  const start = (page - 1) * limit;
  return {
    data: rows.slice(start, start + limit),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}
