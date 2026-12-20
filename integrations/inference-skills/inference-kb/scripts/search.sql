WITH exact_hits AS (
    SELECT case_id,
           count(DISTINCT tag_value) AS exact_hits,
           max(tag_type = 'id') AS id_hit,
           max(tag_type IN ('term', 'error', 'symbol')
               AND tag_value IN (SELECT value FROM json_each(:phrases))) AS direct_phrase_hit,
           count(DISTINCT CASE WHEN tag_type = 'term' THEN tag_value END) AS case_term_hits,
           count(DISTINCT CASE WHEN tag_type IN ('error', 'symbol') THEN tag_value END) AS identifier_hits
    FROM case_tags
    WHERE tag_value IN (SELECT value FROM json_each(:exact_terms))
       OR (tag_type IN ('term', 'error', 'symbol') AND EXISTS (
            SELECT 1 FROM json_each(:phrases) AS q WHERE contains_term(q.value, tag_value)
       ))
    GROUP BY case_id
), fulltext_hits AS MATERIALIZED (
    SELECT rowid, -bm25(cases_fts, 10.0, 8.0, 6.0, 4.0, 3.0) AS lexical
    FROM cases_fts WHERE cases_fts MATCH :fts_query
), tag_hits AS (
    SELECT case_id, count(*) AS tag_hits
    FROM case_tags
    WHERE tag_type IN ('subsystem', 'metric', 'model_arch')
      AND tag_value IN (SELECT value FROM json_each(:tags))
    GROUP BY case_id
), matches AS (
    SELECT c.*, coalesce(e.id_hit, 0) AS id_hit, coalesce(e.exact_hits, 0) AS exact_hits,
           coalesce(e.direct_phrase_hit, 0) AS direct_phrase_hit,
           coalesce(e.case_term_hits, 0) AS case_term_hits,
           coalesce(e.identifier_hits, 0) AS identifier_hits, coalesce(f.lexical, 0) AS lexical,
           coalesce(t.tag_hits, 0) AS tag_hits,
           (SELECT count(*) FROM json_each(:environment) AS q
            WHERE json_extract(c.environment_json, '$.' || q.key) = q.value) AS environment_matches,
           (SELECT count(*) FROM json_each(:environment) AS q
            WHERE json_extract(c.environment_json, '$.' || q.key) <> q.value) AS environment_conflicts,
           (SELECT count(*) FROM json_each(:environment) AS q
            WHERE json_extract(c.environment_json, '$.' || q.key) IS NULL) AS environment_unknown,
           EXISTS (SELECT 1 FROM case_relations WHERE supersedes_id = c.id) AS replaced
    FROM cases AS c
    LEFT JOIN exact_hits AS e ON e.case_id = c.id
    LEFT JOIN fulltext_hits AS f ON f.rowid = c.rowid
    LEFT JOIN tag_hits AS t ON t.case_id = c.id
    WHERE e.case_id IS NOT NULL OR f.rowid IS NOT NULL OR t.case_id IS NOT NULL OR :environment_only
), scored AS (
SELECT *,
       coalesce(12.0 * lexical / nullif((SELECT max(lexical) FROM fulltext_hits), 0), 0)
       + 6 * exact_hits + 8 * case_term_hits + 20 * identifier_hits + 6 * tag_hits
       + 15 * (hardware <> '' AND hardware = coalesce(json_extract(:environment, '$.hardware'), ''))
       + 12 * (framework <> '' AND framework = coalesce(json_extract(:environment, '$.framework'), ''))
       + 4 * environment_matches - 12 * environment_conflicts
       - 20 * (status <> 'active' OR replaced) AS score
FROM matches
WHERE (id_hit OR :include_history OR (status = 'active' AND NOT replaced))
  AND (NOT :id_only OR id_hit)
  AND (NOT :environment_only OR (environment_matches > 0 AND environment_conflicts = 0))
), ranked AS (
    SELECT *,
           row_number() OVER (ORDER BY id_hit DESC, direct_phrase_hit DESC, score DESC, id) AS relevance_rank,
           row_number() OVER (ORDER BY
               (environment_matches > 0 AND environment_conflicts = 0 AND environment_unknown = 0) DESC,
               id_hit DESC, direct_phrase_hit DESC, score DESC, id) AS environment_rank
    FROM scored
), selected AS (
    -- Reserve one slot for the best fully matching indexed environment before truncation.
    SELECT * FROM ranked
    ORDER BY id_hit DESC,
             (environment_rank = 1 AND environment_matches > 0
              AND environment_conflicts = 0 AND environment_unknown = 0) DESC,
             relevance_rank
    LIMIT :limit
)
SELECT * FROM selected ORDER BY relevance_rank;
