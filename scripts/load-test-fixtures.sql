\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
    IF current_database() <> 'event_planner_test' THEN
        RAISE EXCEPTION 'Load fixtures must be installed in event_planner_test.';
    END IF;
    IF NOT EXISTS (SELECT FROM cities WHERE slug = 'helsinki' AND enabled) THEN
        RAISE EXCEPTION 'Start the application once to apply the Flyway migrations.';
    END IF;
END;
$$;

INSERT INTO categories(slug, name)
VALUES ('load-test', 'Нагрузочный тест')
ON CONFLICT (slug) DO NOTHING;

INSERT INTO places(source, external_id, city_id, title, address)
SELECT 'load-test', 'venue-' || n, city.id, 'Тестовая площадка ' || n, 'Тестовая улица, ' || n
FROM cities city CROSS JOIN generate_series(1, 50) AS venue(n)
WHERE city.slug = 'helsinki'
ON CONFLICT (source, external_id) DO NOTHING;

INSERT INTO events(source, external_id, city_id, place_id, title, description, site_url,
                   is_active, is_free, publication_date)
SELECT 'load-test', 'event-' || n, city.id, place.id, 'Тестовое мероприятие ' || n,
       'Данные для проверки производительности каталога и личного расписания.',
       'https://example.test/events/' || n, true, n % 2 = 0, current_timestamp
FROM cities city
CROSS JOIN generate_series(1, 5000) AS event(n)
JOIN places place ON place.source = 'load-test' AND place.external_id = 'venue-' || ((n - 1) % 50 + 1)
WHERE city.slug = 'helsinki'
ON CONFLICT (source, external_id) DO UPDATE SET is_active = EXCLUDED.is_active;

DELETE FROM event_sessions
USING events
WHERE event_sessions.event_id = events.id AND events.source = 'load-test';

WITH times AS (
    SELECT id, current_timestamp + row_number() OVER (ORDER BY id) * INTERVAL '1 minute' AS starts_at
    FROM events WHERE source = 'load-test'
)
INSERT INTO event_sessions(event_id, start_at, end_at)
SELECT id, starts_at, starts_at + INTERVAL '1 hour' FROM times;

INSERT INTO event_categories(event_id, category_id)
SELECT event.id, category.id
FROM events event CROSS JOIN categories category
WHERE event.source = 'load-test' AND category.slug = 'load-test'
ON CONFLICT DO NOTHING;

ANALYZE events;
ANALYZE event_sessions;
ANALYZE event_categories;

COMMIT;
