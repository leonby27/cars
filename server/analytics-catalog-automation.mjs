// Проверяем всю серию за минские сутки независимо от периода отчёта, времени
// прочтения и фильтра действий. Границы — SQL-параметры из analyticsTrafficSource.
export function catalogAutomationIds(from, to) {
  return `WITH candidates AS (
    SELECT e.id, e.path, e.properties->>'country' AS country,
      (e.created_at AT TIME ZONE 'Europe/Minsk')::date AS day
    FROM analytics_events e
    WHERE e.created_at >= (date_trunc('day', (${from}) AT TIME ZONE 'Europe/Minsk') AT TIME ZONE 'Europe/Minsk')
      AND e.created_at < ((date_trunc('day', ((${to}) - interval '1 microsecond') AT TIME ZONE 'Europe/Minsk')
        + interval '1 day') AT TIME ZONE 'Europe/Minsk')
      AND e.event_name = 'page_view'
      AND e.path LIKE '/catalog%?body=%&body=%'
      AND e.path ~ '^/catalog(/[a-z0-9-]+)?[?]body=[^&#]+&body=[^&#]+(&(body|fuel|page|type)=[^&#]+)+$'
      AND split_part(split_part(e.path, '?', 2), '&', 1) <> split_part(e.path, '&', 2)
      AND e.properties @> '{"entrySource":"direct","device":"desktop","platform":"windows"}'
      AND coalesce(e.properties->>'acquisition', 'organic') = 'organic'
      AND e.properties->>'country' ~ '^[A-Z]{2}$'
      AND NOT EXISTS (
        SELECT 1 FROM analytics_events other
        WHERE other.visitor_id = e.visitor_id AND other.id <> e.id
      )
  ), unique_links AS (
    -- Ссылку, которую открыли несколько посетителей, могли просто переслать.
    SELECT day, path, min(id) AS id, min(country) AS country
    FROM candidates GROUP BY day, path HAVING count(*) = 1
  )
  SELECT unnest(array_agg(id)) AS id FROM unique_links
  GROUP BY day
  HAVING count(*) >= 10 AND count(DISTINCT country) >= 3
    AND count(DISTINCT split_part(path, '?', 1)) >= 3`;
}
