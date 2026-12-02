package ru.kpo.eventplanner.visits;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.temporal.ChronoUnit;
import java.util.Map;
import java.util.UUID;
import java.util.stream.StreamSupport;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class PersonalScheduleIT {
    private static final String PASSWORD = "schedule-test-password";
    private static final String VISITS = "/api/visits";

    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;
    @LocalServerPort int port;

    private final String fixture = "schedule-it-" + UUID.randomUUID();
    private final Instant start = Instant.now().truncatedTo(ChronoUnit.MINUTES).plus(7, ChronoUnit.DAYS);
    private final Instant end = start.plus(1, ChronoUnit.HOURS);
    private long category;

    @BeforeEach
    void createCategory() {
        category = db.queryForObject("""
                INSERT INTO categories(slug, name) VALUES (?, 'Тест расписания') RETURNING id
                """, Long.class, fixture);
    }

    @AfterEach
    void removeFixtures() {
        db.update("DELETE FROM users WHERE email LIKE ?", fixture + "-%@example.test");
        db.update("DELETE FROM events WHERE source='schedule-it' AND external_id LIKE ?", fixture + "-%");
        db.update("DELETE FROM categories WHERE slug=?", fixture);
    }

    @Test
    void keepsTheChosenSessionInTheScheduleAcrossLoginsAndSupportsEditingAndRemovingIt() throws Exception {
        long event = event("concert");
        Instant evening = start.plus(3, ChronoUnit.HOURS);
        Instant eveningEnd = evening.plus(90, ChronoUnit.MINUTES);
        session(event, evening, eveningEnd);

        var user = new Session("visitor");
        user.get(VISITS, 401);
        user.registerAndLogIn();
        JsonNode catalogue = user.get("/api/events?city=helsinki&category=" + fixture, 200);
        assertThat(catalogue.path("totalItems").asInt()).isEqualTo(1);
        assertThat(catalogue.path("items").get(0).path("id").asLong()).isEqualTo(event);

        JsonNode card = user.get("/api/events/" + event, 200);
        assertThat(card.path("sessions").size()).isEqualTo(2);
        JsonNode selected = card.path("sessions").get(1);
        var zone = ZoneId.of(card.path("timezone").asText());
        String startsAt = Instant.parse(selected.path("startAt").asText()).atZone(zone).toOffsetDateTime().toString();
        String endsAt = Instant.parse(selected.path("endAt").asText()).atZone(zone).toOffsetDateTime().toString();
        JsonNode saved = user.json("POST", VISITS, Map.of(
                "eventId", event, "status", "PLANNED", "startAt", startsAt, "endAt", endsAt), 201);
        String id = saved.path("id").asText();
        assertThat(id).isNotBlank();

        user.change("POST", "/api/auth/logout", null, null, 204);
        user.get(VISITS, 401);
        user.logIn();
        JsonNode schedule = user.get(VISITS, 200);
        assertThat(schedule.size()).isEqualTo(1);
        JsonNode visit = schedule.get(0);
        assertThat(visit.path("id").asText()).isEqualTo(id);
        assertThat(visit.path("event").path("id").asLong()).isEqualTo(event);
        assertThat(visit.path("status").asText()).isEqualTo("PLANNED");
        assertThat(Instant.parse(visit.path("startAt").asText())).isEqualTo(evening);
        assertThat(Instant.parse(visit.path("endAt").asText())).isEqualTo(eveningEnd);

        user.json("PATCH", VISITS + "/" + id, Map.of("status", "VISITED"), 200);
        JsonNode changed = user.get(VISITS, 200).get(0);
        assertThat(changed.path("status").asText()).isEqualTo("VISITED");
        assertThat(changed.path("startAt")).isEqualTo(visit.path("startAt"));
        assertThat(changed.path("endAt")).isEqualTo(visit.path("endAt"));
        user.change("DELETE", VISITS + "/" + id, null, null, 204);
        assertThat(user.get(VISITS, 200).size()).isZero();
    }

    @Test
    void acceptsAdjacentVisitsAndRequiresConfirmationForRealOverlaps() throws Exception {
        long firstEvent = event("first");
        long secondEvent = event("second");
        long overlappingEvent = event("overlapping");
        var user = new Session("visitor");
        user.registerAndLogIn();
        JsonNode first = user.json("POST", VISITS, planned(firstEvent, start, end, false), 201);
        JsonNode adjacent = user.json("POST", VISITS,
                planned(secondEvent, end, end.plus(1, ChronoUnit.HOURS), false), 201);
        assertThat(adjacent.path("hasConflict").asBoolean()).isFalse();

        Instant overlappingStart = start.plus(30, ChronoUnit.MINUTES);
        Instant overlappingEnd = end.plus(30, ChronoUnit.MINUTES);
        JsonNode rejected = user.json("POST", VISITS,
                planned(overlappingEvent, overlappingStart, overlappingEnd, false), 409);
        assertThat(rejected.path("code").asText()).isEqualTo("TIME_CONFLICT");
        var ids = StreamSupport.stream(rejected.path("conflicts").spliterator(), false)
                .map(conflict -> conflict.path("id").asText()).toList();
        assertThat(ids).containsExactlyInAnyOrder(first.path("id").asText(), adjacent.path("id").asText());
        assertThat(user.get(VISITS, 200).size()).isEqualTo(2);

        JsonNode confirmed = user.json("POST", VISITS,
                planned(overlappingEvent, overlappingStart, overlappingEnd, true), 201);
        assertThat(confirmed.path("hasConflict").asBoolean()).isTrue();
        assertThat(confirmed.path("conflictAccepted").asBoolean()).isTrue();
        user.json("POST", VISITS, planned(overlappingEvent, overlappingStart, overlappingEnd, true), 409);
        assertThat(user.get(VISITS, 200).size()).isEqualTo(3);
    }

    @Test
    void keepsTheSchedulesOfTwoSignedInUsersIndependent() throws Exception {
        long event = event("concert");
        var owner = new Session("owner");
        var other = new Session("other");
        owner.registerAndLogIn();
        other.registerAndLogIn();

        var wish = Map.of("eventId", event, "status", "WANT_TO_VISIT");
        String ownerVisit = owner.json("POST", VISITS, wish, 201).path("id").asText();
        assertThat(other.get(VISITS, 200).size()).isZero();
        other.json("PATCH", VISITS + "/" + ownerVisit, Map.of("status", "VISITED"), 404);
        other.change("DELETE", VISITS + "/" + ownerVisit, null, null, 404);

        String otherVisit = other.json("POST", VISITS, wish, 201).path("id").asText();
        assertThat(otherVisit).isNotBlank().isNotEqualTo(ownerVisit);
        JsonNode schedule = owner.get(VISITS, 200);
        assertThat(schedule.size()).isEqualTo(1);
        assertThat(schedule.get(0).path("id").asText()).isEqualTo(ownerVisit);
        assertThat(schedule.get(0).path("status").asText()).isEqualTo("WANT_TO_VISIT");
    }

    private long event(String suffix) {
        long id = db.queryForObject("""
                INSERT INTO events(source, external_id, city_id, title, site_url, is_active)
                SELECT 'schedule-it', ?, id, ?, 'https://example.test/event', true
                FROM cities WHERE slug='helsinki'
                RETURNING id
                """, Long.class, fixture + "-" + suffix, "Тестовое мероприятие " + suffix);
        db.update("INSERT INTO event_categories(event_id, category_id) VALUES (?, ?)", id, category);
        session(id, start, end);
        return id;
    }

    private void session(long event, Instant start, Instant end) {
        db.update("INSERT INTO event_sessions(event_id, start_at, end_at) VALUES (?, ?, ?)",
                event, Timestamp.from(start), Timestamp.from(end));
    }

    private static Map<String, Object> planned(long event, Instant start, Instant end, boolean confirmed) {
        return Map.of("eventId", event, "status", "PLANNED", "startAt", start.toString(),
                "endAt", end.toString(), "acceptConflict", confirmed);
    }

    private class Session {
        private final String email;
        private final HttpClient http = HttpClient.newBuilder()
                .cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ORIGINAL_SERVER))
                .connectTimeout(Duration.ofSeconds(5))
                .build();

        Session(String name) {
            email = fixture + "-" + name + "@example.test";
        }

        void registerAndLogIn() throws Exception {
            json("POST", "/api/auth/register", Map.of("email", email, "password", PASSWORD), 201);
            logIn();
        }

        void logIn() throws Exception {
            String body = "email=" + URLEncoder.encode(email, UTF_8)
                    + "&password=" + URLEncoder.encode(PASSWORD, UTF_8);
            JsonNode account = change("POST", "/api/auth/login", body, "application/x-www-form-urlencoded", 200);
            assertThat(account.path("email").asText()).isEqualTo(email);
        }

        JsonNode get(String path, int expected) throws Exception {
            return change("GET", path, null, null, expected);
        }

        JsonNode json(String method, String path, Map<String, ?> body, int expected) throws Exception {
            return change(method, path, json.writeValueAsString(body), "application/json", expected);
        }

        JsonNode change(String method, String path, String body, String contentType, int expected) throws Exception {
            var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                    .timeout(Duration.ofSeconds(10));
            if (!method.equals("GET")) {
                JsonNode csrf = get("/api/auth/csrf", 200);
                request.header(csrf.path("headerName").asText(), csrf.path("token").asText());
            }
            if (contentType != null) request.header("Content-Type", contentType);
            var publisher = body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body);
            var response = http.send(request.method(method, publisher).build(), HttpResponse.BodyHandlers.ofString(UTF_8));
            assertThat(response.statusCode()).as("%s %s", method, path).isEqualTo(expected);
            return response.body().isBlank() ? json.nullNode() : json.readTree(response.body());
        }
    }
}
